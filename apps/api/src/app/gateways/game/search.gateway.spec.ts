import { AuditContextService } from '@bge/actor-context';
import { AuthService } from '@bge/auth';
import { GatewayCoordinatorClientService } from '@bge/coordinator';
import {
  Action,
  PlatformType,
  ResourceType,
  ContentType as StoredContentType,
  GameType as StoredGameType,
} from '@bge/database';
import { gameListScope, GameService } from '@bge/game';
import type {
  WsClientData,
  WsRateLimitedPayload,
  WsSearchErrorPayload,
  WsSearchResultPayload,
  WsSourceDonePayload,
  WsSourceUnfilterablePayload,
} from '@bge/game-search';
import { GameSearchService, SearchCancelDto, SearchEvents, SearchStartDto } from '@bge/game-search';
import type { I18nTranslations } from '@bge/i18n';
import {
  CodedHttpException,
  FALLBACK_LOCALE,
  I18N_CATALOG_DIR,
  isI18nMessage,
  LocaleResolutionService,
  SEARCH_LANGUAGE_INVALID,
  t,
} from '@bge/i18n';
import { AbilityContextNotPrimedError, AbilityService, PoliciesGuard, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createTestingModuleWithDb,
  makeGame,
  makeGameWithSource,
  MOCK_ACTING_USER_ID,
} from '@bge/testing';
import type { GameSearchData, SearchGameResult, SearchGamesRequest } from '@boardgamesempire/proto-gateway';
import {
  ContentType,
  GameType,
  PlatformType as ProtoPlatformType,
  ResultStatus,
} from '@boardgamesempire/proto-gateway';
import type { HttpException } from '@nestjs/common';
import { BadRequestException, ConflictException, ForbiddenException, Logger } from '@nestjs/common';
import { I18nModule, I18nService } from 'nestjs-i18n';
import * as crypto from 'node:crypto';
import type { Subscription } from 'rxjs';
import { NEVER, of, throwError } from 'rxjs';
import type { Server, Socket } from 'socket.io';
import { WsFrameScope, WsFrameScopeGuard } from '../base/ws-frame-scope';
import { WsSessionGuard } from '../base/ws-session';
import { WsThrottlerGuard } from '../base/ws-throttler.guard';
import { WsTranslator } from '../base/ws-translator';
import { GameSearchGateway } from './search.gateway';

// The actor the socket authenticated as at connection time (`client.data`).
const SOCKET_ID = 'socket-test-1';
const SOCKET_USER_ID = 'socket-user';

// What the frame's primed abilities let it read.
const FRAME_READ = { id: 'sentinel-frame-read-condition' };

describe('GameSearchGateway', () => {
  let gateway: GameSearchGateway;
  let db: MockDatabaseService;
  let coordinator: jest.Mocked<GatewayCoordinatorClientService>;
  let abilityService: MockAbilityService;
  let i18n: I18nService<I18nTranslations>;
  let storedLanguage: jest.Mock<Promise<string | null>, [string]>;
  let mockEmit: jest.Mock;
  let mockClusterEmit: jest.Mock;
  let mockTo: jest.Mock<{ emit: jest.Mock; local: { emit: jest.Mock } }, [string]>;

  beforeEach(async () => {
    coordinator = {
      searchGames: jest.fn(),
      fetchGame: jest.fn(),
      fetchExpansions: jest.fn(),
      ping: jest.fn(),
      connectGateway: jest.fn(),
      disconnectGateway: jest.fn(),
    } as unknown as jest.Mocked<GatewayCoordinatorClientService>;

    // No preferred language, unless a test stores one.
    storedLanguage = jest.fn<Promise<string | null>, [string]>().mockResolvedValue(null);

    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([FRAME_READ]);
    // The frame's actor may ask the DataGateways unless a test says otherwise (#1076).
    abilityService.getCurrentAbilities.mockReturnValue([
      {
        can: (action: Action, subject: unknown) => action === Action.read && subject === ResourceType.DataGatewaySearch,
      },
    ] as never);

    const { module, db: mockDb } = await createTestingModuleWithDb({
      overrideGuards: [WsThrottlerGuard, WsSessionGuard, WsFrameScopeGuard, PoliciesGuard],
      // The shipped catalog, so the copy the gateway sends itself is asserted
      // as a client reads it.
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
        }),
      ],
      providers: [
        GameSearchGateway,
        // Real GameSearchService: the gateway delegates its local query + proto
        // mapping to it (bug #16). It shares the mock DatabaseService provided by
        // createTestingModuleWithDb, so `db.game.findMany` assertions still hold.
        GameSearchService,
        // The REAL composer, over the mocked ability service, so the local
        // query's where clause is the merge the search actually runs.
        ScopeComposer,
        {
          provide: GatewayCoordinatorClientService,
          useValue: coordinator,
        },
        // Never asked: a WebSocket search lists no expansions (#1067).
        { provide: GameService, useValue: {} },
        {
          provide: AuthService,
          useValue: { verifyToken: jest.fn() },
        },
        { provide: AbilityService, useValue: abilityService },
        { provide: WsFrameScope, useValue: {} },
        WsTranslator,
        { provide: LocaleResolutionService, useValue: { resolve: jest.fn(), storedLanguage } },
        // The frame's actor for the search service, and the locale for the
        // gateway's WsErrorFilter, which Nest builds with the gateway.
        {
          provide: AuditContextService,
          useValue: { getActor: () => ({ kind: 'user', userId: SOCKET_USER_ID }), getLocale: () => null },
        },
      ],
    });

    db = mockDb;
    gateway = module.get(GameSearchGateway);
    i18n = module.get(I18nService);

    // Wire a mock server so gateway emissions can be asserted.
    // server.to(room).local is a fluent interface; mockTo captures the room
    // arg, mockEmit captures the (event, payload) args of a local emit, and
    // mockClusterEmit those of an emit sent through the cluster adapter.
    mockEmit = jest.fn();
    mockClusterEmit = jest.fn();
    mockTo = jest.fn().mockReturnValue({ emit: mockClusterEmit, local: { emit: mockEmit } });
    (gateway as unknown as { server: Server }).server = { to: mockTo } as unknown as Server;
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  /**
   * Asserts that `server.to(room).emit(event, payload)` was called with the
   * expected room and event, returning the matched payload for further
   * inspection when needed.
   */
  function assertEmitted<T>(room: string, event: string, partialPayload?: Partial<T>): T {
    expect(mockTo).toHaveBeenCalledWith(room);
    const call = mockEmit.mock.calls.find(([e]) => e === event);
    expect(call).toBeDefined();
    const payload = call![1] as T;
    if (partialPayload) {
      expect(payload).toMatchObject(partialPayload);
    }

    return payload;
  }

  function countEmissionsFor(event: string): number {
    return mockEmit.mock.calls.filter(([e]) => e === event).length;
  }

  describe('handleDisconnect()', () => {
    it('unsubscribes all active searches', () => {
      const client = makeSocket(gateway);
      const sub1 = seedActiveSearch(gateway, client, 'corr-1');
      const sub2 = seedActiveSearch(gateway, client, 'corr-2');

      gateway.handleDisconnect(client);

      expect(sub1.unsubscribe).toHaveBeenCalledTimes(1);
      expect(sub2.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('clears the activeSearches map', () => {
      const client = makeSocket(gateway);
      seedActiveSearch(gateway, client, 'corr-1');
      seedActiveSearch(gateway, client, 'corr-2');

      gateway.handleDisconnect(client);

      expect(clientData(gateway, client).activeSearches.size).toBe(0);
    });

    it('does not throw when there are no active searches', () => {
      const client = makeSocket(gateway);
      expect(() => gateway.handleDisconnect(client)).not.toThrow();
    });
  });

  describe('handleSearchStart()', () => {
    // Refusals are thrown rather than emitted: the gateway's filter answers the
    // socket directly, and the search room is not joined until a search starts.
    describe('guard conditions', () => {
      it('refuses a search that asks for no source, before joining a room', async () => {
        const client = makeSocket(gateway);

        const refusal = gateway.handleSearchStart(
          client,
          makeStartDto({ includeLocal: false, includeExternal: false }),
        );

        await expect(refusal).rejects.toBeInstanceOf(BadRequestException);
        await expect(markerOf(refusal)).resolves.toEqual({ key: 'errors.game_search.no_source_selected' });
        expect(client.join).not.toHaveBeenCalled();
        expect(mockEmit).not.toHaveBeenCalled();
        expect(coordinator.searchGames).not.toHaveBeenCalled();
      });

      it('refuses a correlationId that is already active, and leaves that search running', async () => {
        const client = makeSocket(gateway);
        const running = seedActiveSearch(gateway, client, 'corr-1');

        const refusal = gateway.handleSearchStart(client, makeStartDto());

        await expect(refusal).rejects.toBeInstanceOf(ConflictException);
        await expect(markerOf(refusal)).resolves.toEqual({
          key: 'errors.game_search.already_active',
          args: { correlationId: 'corr-1' },
        });
        expect(running.unsubscribe).not.toHaveBeenCalled();
        expect(clientData(gateway, client).activeSearches.get('corr-1')).toBe(running);
        expect(mockEmit).not.toHaveBeenCalled();
        expect(coordinator.searchGames).not.toHaveBeenCalled();
      });

      // #1076. Asking the DataGateways takes its own grant, which an anonymous
      // user lacks. Refused on the socket like the two above, with nothing
      // registered, rather than run as a search whose DataGateways failed.
      it('refuses a frame that asks the DataGateways for an actor who may not, before joining a room (#1076)', async () => {
        abilityService.getCurrentAbilities.mockReturnValue([{ can: () => false }] as never);
        const client = makeSocket(gateway);

        const refusal = gateway.handleSearchStart(client, makeStartDto({ includeLocal: true }));

        await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
        await expect(markerOf(refusal)).resolves.toEqual({ key: 'errors.game_search.data_gateways_forbidden' });
        expect(client.join).not.toHaveBeenCalled();
        expect(clientData(gateway, client).activeSearches.size).toBe(0);
        expect(coordinator.searchGames).not.toHaveBeenCalled();
        expect(db.game.findMany).not.toHaveBeenCalled();
      });

      it('searches the game catalog alone for that actor when the frame skips the DataGateways (#1076)', async () => {
        abilityService.getCurrentAbilities.mockReturnValue([{ can: () => false }] as never);
        db.game.findMany.mockResolvedValue([]);
        const client = makeSocket(gateway);

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

        expect(db.game.findMany).toHaveBeenCalledTimes(1);
        expect(coordinator.searchGames).not.toHaveBeenCalled();
      });

      it('refuses a search language that is no language tag, with its code and nothing registered (#39)', async () => {
        const client = makeSocket(gateway);

        const refusal = await gateway
          .handleSearchStart(client, makeStartDto({ searchLanguage: 'english' }))
          .catch((error: unknown) => error);

        expect(refusal).toBeInstanceOf(CodedHttpException);
        expect((refusal as CodedHttpException).code).toBe(SEARCH_LANGUAGE_INVALID);
        expect(client.join).not.toHaveBeenCalled();
        expect(clientData(gateway, client).activeSearches.size).toBe(0);
        expect(coordinator.searchGames).not.toHaveBeenCalled();
      });

      it('joins the correlationId room before beginning the search', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto());

        expect(client.join).toHaveBeenCalledWith(room('corr-1'));
      });

      // An Admin can follow the server's logs, and what someone searches for is theirs.
      it('logs the search by its correlationId, without its text (#876)', async () => {
        const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(makeSocket(gateway), makeStartDto({ query: 'sekret-text' }));

        const lines = log.mock.calls.map(([line]) => String(line));
        expect(lines).toContainEqual(expect.stringMatching(/^Search start: .*correlationId=corr-1/));
        expect(lines.join('\n')).not.toContain('sekret-text');
        log.mockRestore();
      });
    });

    describe('coordinator integration', () => {
      it('forwards the correct SearchGamesRequest to the coordinator', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone('corr-2', 'igdb-gw-1')));

        await gateway.handleSearchStart(
          client,
          makeStartDto({
            correlationId: 'corr-2',
            query: 'Pandemic',
            gatewayIds: ['igdb-gw-1'],
            limit: 10,
            offset: 5,
          }),
        );

        expect(coordinator.searchGames).toHaveBeenCalledWith(
          expect.objectContaining<Partial<SearchGamesRequest>>({
            correlationId: 'corr-2',
            query: 'Pandemic',
            gatewayIds: ['igdb-gw-1'],
            limit: 10,
            offset: 5,
          }),
        );
      });

      // A frame is JSON, so a client can send null for a language left alone.
      it.each([
        { sent: undefined, asked: 'de' },
        { sent: null, asked: 'de' },
        { sent: '', asked: 'de' },
        { sent: 'PT-br', asked: 'pt-BR' },
      ])('asks in $asked for a frame naming $sent and a user who prefers de (#39)', async ({ sent, asked }) => {
        const client = makeSocket(gateway);
        storedLanguage.mockResolvedValue('de');
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto({ searchLanguage: sent }));

        expect(coordinator.searchGames).toHaveBeenCalledTimes(1);
        expect(coordinator.searchGames.mock.calls[0][0].searchLanguage).toBe(asked);
      });

      it('forwards the frame’s filter to the coordinator in proto terms', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(
          client,
          makeStartDto({
            includeLocal: false,
            platformTypes: [PlatformType.Tabletop],
            contentTypes: [StoredContentType.Expansion, StoredContentType.BaseGame],
          }),
        );

        expect(coordinator.searchGames).toHaveBeenCalledWith(
          expect.objectContaining<Partial<SearchGamesRequest>>({
            filter: {
              platformTypes: [ProtoPlatformType.PLATFORM_TYPE_TABLETOP],
              contentTypes: [ContentType.CONTENT_TYPE_EXPANSION, ContentType.CONTENT_TYPE_BASE_GAME],
              gameTypes: [],
              excludedGameTypes: [],
            },
          }),
        );
      });

      it('leaves the default game types out, and says so when the search is done (#1570)', async () => {
        const client = makeSocket(gateway);
        db.game.findMany.mockResolvedValue([]);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, excludedGameTypes: undefined }));

        const excluded = [StoredGameType.TabletopRolePlayingGame, StoredGameType.TradingCardGame];
        expect(db.game.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { AND: expect.arrayContaining([{ OR: [{ gameType: null }, { gameType: { notIn: excluded } }] }]) },
          }),
        );

        expect(coordinator.searchGames.mock.calls[0][0].filter?.excludedGameTypes).toEqual([
          GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
          GameType.GAME_TYPE_TRADING_CARD_GAME,
        ]);
        expect(mockEmit).toHaveBeenCalledWith(SearchEvents.SearchDone, {
          correlationId: 'corr-1',
          filter: {
            gameTypes: [],
            excludedGameTypes: [StoredGameType.TabletopRolePlayingGame, StoredGameType.TradingCardGame],
          },
        });
      });

      it('searches both halves unfiltered when the frame’s lists are null', async () => {
        const client = makeSocket(gateway);
        db.game.findMany.mockResolvedValue([]);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(
          client,
          makeStartDto({
            includeLocal: true,
            platformTypes: null,
            contentTypes: null,
            gameTypes: null,
            excludedGameTypes: [],
          }),
        );

        expect(countEmissionsFor(SearchEvents.SearchError)).toBe(0);
        expect(coordinator.searchGames).toHaveBeenCalledTimes(1);
        expect(coordinator.searchGames.mock.calls[0][0].filter).toBeUndefined();
      });
    });

    describe('local DB path', () => {
      it('narrows the local half by the frame’s filter', async () => {
        const client = makeSocket(gateway);
        db.game.findMany.mockResolvedValue([]);

        await gateway.handleSearchStart(
          client,
          makeStartDto({ includeLocal: true, includeExternal: false, contentTypes: [StoredContentType.DLC] }),
        );

        expect(db.game.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { AND: expect.arrayContaining([{ contentType: { in: [StoredContentType.DLC] } }]) },
          }),
        );
      });

      it('does not query the DB when includeLocal is false', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: false }));

        expect(db.game.findMany).not.toHaveBeenCalled();
      });

      it('queries the DB when includeLocal is true', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));
        db.game.findMany.mockResolvedValue([]);

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true }));

        expect(db.game.findMany).toHaveBeenCalledTimes(1);
      });

      it('queries the DB when includeLocal is omitted (defaults to true)', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));
        db.game.findMany.mockResolvedValue([]);

        const dto = makeStartDto();
        delete dto.includeLocal;
        await gateway.handleSearchStart(client, dto);

        expect(db.game.findMany).toHaveBeenCalledTimes(1);
      });

      it('emits search:result for each local game with source="local"', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone('corr-1', 'local')));
        db.game.findMany.mockResolvedValue([
          makeGameWithSource(),
          makeGameWithSource({ id: 'game-2', title: 'Wingspan' }),
        ]);

        await gateway.handleSearchStart(
          client,
          makeStartDto({
            correlationId: crypto.randomUUID(),
            includeLocal: true,
            includeExternal: false,
          }),
        );

        const resultCalls = mockEmit.mock.calls.filter(
          ([event, payload]) =>
            event === SearchEvents.SearchResult && (payload as WsSearchResultPayload).source === 'local',
        );
        const gameCount = resultCalls.reduce((n, [, p]) => n + (p as WsSearchResultPayload).games.length, 0);
        expect(gameCount).toBe(2);
      });

      it("takes the DTO's page size, 20 when the frame names none", async () => {
        const client = makeSocket(gateway);
        db.game.findMany.mockResolvedValue([]);

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

        expect(db.game.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 20, skip: 0 }));
      });

      it('takes the limit and offset the frame sent', async () => {
        const client = makeSocket(gateway);
        db.game.findMany.mockResolvedValue([]);

        await gateway.handleSearchStart(
          client,
          makeStartDto({ includeLocal: true, includeExternal: false, limit: 10, offset: 5 }),
        );

        expect(db.game.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 10, skip: 5 }));
      });

      it('reads the frame actor’s game list scope, clipped by what that actor may read', async () => {
        // Every frame runs with its actor's abilities primed, as a request
        // does over HTTP (#498), so the scope is the one `GET /games` lists
        // (#513).
        const client = makeSocket(gateway);
        db.game.findMany.mockResolvedValue([]);

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

        expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.read);
        expect(db.game.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              AND: [
                { ...gameListScope(MOCK_ACTING_USER_ID), AND: [FRAME_READ] },
                { title: { contains: 'Gloomhaven', mode: 'insensitive' } },
              ],
            },
          }),
        );
      });

      // Refused as the frame's other refusals are, for WsErrorFilter to answer
      // on the socket. Sent as a failed local search instead, the client would
      // read an authorization failure as an outage.
      it.each([
        [
          'its abilities cannot be read',
          'getCurrentResourceConditions',
          () => new AbilityContextNotPrimedError(),
          AbilityContextNotPrimedError,
        ],
        [
          'its actor has no user behind it',
          'getActingUserId',
          () => new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin')),
          ForbiddenException,
        ],
      ] as const)(
        'refuses the frame when %s, with nothing registered, joined or queried',
        async (_, read, error, type) => {
          const client = makeSocket(gateway);
          abilityService[read].mockImplementation(() => {
            throw error();
          });

          const refusal = gateway.handleSearchStart(
            client,
            makeStartDto({ includeLocal: true, includeExternal: true }),
          );

          await expect(refusal).rejects.toBeInstanceOf(type);
          expect(clientData(gateway, client).activeSearches.has('corr-1')).toBe(false);
          expect(client.join).not.toHaveBeenCalled();
          expect(mockEmit).not.toHaveBeenCalled();
          expect(db.game.findMany).not.toHaveBeenCalled();
          expect(coordinator.searchGames).not.toHaveBeenCalled();
        },
      );

      // An external-only frame reads no game row, so it is not refused for
      // having no user behind it.
      it('builds no scope for a frame that skips the local half', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: false, includeExternal: true }));

        expect(abilityService.getActingUserId).not.toHaveBeenCalled();
        expect(abilityService.getCurrentResourceConditions).not.toHaveBeenCalled();
        expect(coordinator.searchGames).toHaveBeenCalled();
      });

      it('emits a local error, and still ends the local half, when the query fails', async () => {
        const client = makeSocket(gateway);
        db.game.findMany.mockRejectedValue(new Error('connection reset'));

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

        assertEmitted<WsSearchErrorPayload>(room('corr-1'), SearchEvents.SearchError, {
          correlationId: 'corr-1',
          source: 'local',
          message: 'Local search failed',
        });
        assertEmitted<WsSourceDonePayload>(room('corr-1'), SearchEvents.SearchSourceDone, { source: 'local' });
      });

      // A database error's message can quote its arguments, the search text among them.
      it("logs a failed local search by the error's name and code alone (#876)", async () => {
        const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        const client = makeSocket(gateway);
        db.game.findMany.mockRejectedValue(Object.assign(new Error('bad argument sekret-text'), { code: 'P2010' }));

        try {
          await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

          expect(logged).toHaveBeenCalledWith('Local search failed for correlationId=corr-1: Error, code P2010');
          expect(JSON.stringify(logged.mock.calls)).not.toContain('sekret-text');
        } finally {
          logged.mockRestore();
        }
      });

      it("renders the copy it sends itself in the locale its socket's connection resolved", async () => {
        const translate = jest.spyOn(i18n, 'translate');
        const client = makeSocket(gateway, SOCKET_ID, 'fr');
        db.game.findMany.mockRejectedValue(new Error('connection reset'));

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

        expect(translate).toHaveBeenCalledWith(
          'errors.game_search.local_failed',
          expect.objectContaining({ lang: 'fr' }),
        );
      });

      it('emits search:source_done with source="local" after local results', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone('corr-1', 'local')));
        db.game.findMany.mockResolvedValue([makeGame()]);

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

        assertEmitted<WsSourceDonePayload>(room('corr-1'), SearchEvents.SearchSourceDone, {
          correlationId: 'corr-1',
          source: 'local',
        });
      });
    });

    describe('coordinator stream → WS event mapping', () => {
      it('emits search:result for each RESULT_STATUS_RESULT frame', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of(
            makeResultFrame({
              game: {
                externalId: '1',
                title: 'A',
                contentType: ContentType.CONTENT_TYPE_BASE_GAME,
              } as GameSearchData,
            }),
            makeResultFrame({
              game: {
                externalId: '2',
                title: 'B',
                contentType: ContentType.CONTENT_TYPE_BASE_GAME,
              } as GameSearchData,
            }),
            makeSourceDone(),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        expect(countEmissionsFor(SearchEvents.SearchResult)).toBe(2);
      });

      it('includes the correct game payload in search:result', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of(
            makeResultFrame({
              game: {
                externalId: '174430',
                title: 'Gloomhaven',
                contentType: ContentType.CONTENT_TYPE_BASE_GAME,
              } as GameSearchData,
            }),
            makeSourceDone(),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        const payload = assertEmitted<WsSearchResultPayload>(room('corr-1'), SearchEvents.SearchResult);
        expect(payload.source).toBe('bgg-gw-1');
        expect(payload.games[0].externalId).toBe('174430');
        expect(payload.games[0].title).toBe('Gloomhaven');
      });

      it('says each search:result row is a game, from a DataGateway (#1574)', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeResultFrame(), makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto());

        const payload = assertEmitted<WsSearchResultPayload>(room('corr-1'), SearchEvents.SearchResult);
        expect(payload.games[0].entity).toBe('game');
      });

      it('carries the DataGateway result’s Markdown summary in search:result (#862)', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of(
            makeResultFrame({
              game: {
                externalId: '174430',
                title: 'Gloomhaven',
                contentType: ContentType.CONTENT_TYPE_BASE_GAME,
                summary: 'A *campaign* in a changing world',
              } as GameSearchData,
            }),
            makeSourceDone(),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        const payload = assertEmitted<WsSearchResultPayload>(room('corr-1'), SearchEvents.SearchResult);
        expect(payload.games[0].summary).toBe('A *campaign* in a changing world');
      });

      it('sets inSystem=true on search:result when coordinator marks the game as in-system', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of(makeResultFrame({ inSystem: true, gameId: 'db-game-uuid' }), makeSourceDone()),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        const payload = assertEmitted<WsSearchResultPayload>(room('corr-1'), SearchEvents.SearchResult);
        expect(payload.games[0].inSystem).toBe(true);
        expect(payload.games[0].gameId).toBe('db-game-uuid');
      });

      it('emits search:source_done with the gateway source for RESULT_STATUS_SOURCE_DONE', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone('corr-1', 'bgg-gw-1')));

        await gateway.handleSearchStart(client, makeStartDto());

        assertEmitted<WsSourceDonePayload>(room('corr-1'), SearchEvents.SearchSourceDone, {
          correlationId: 'corr-1',
          source: 'bgg-gw-1',
        });
      });

      // The DataGateway's wait arrives in milliseconds; the client is told
      // whole seconds, rounded up so it never asks again too soon (#925).
      it.each([
        [30_000, 30],
        [1_500, 2],
        [0, 60],
        [-5, 60],
      ])('emits search:rate_limited, a wait of %i ms telling the client %i seconds', async (retryAfterMs, seconds) => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of(
            {
              correlationId: 'corr-1',
              gatewayId: 'bgg-gw-1',
              status: ResultStatus.RESULT_STATUS_RATE_LIMITED,
              retryAfterMs,
              message: 'Too many requests',
            } satisfies SearchGameResult,
            makeSourceDone(),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        assertEmitted<WsRateLimitedPayload>(room('corr-1'), SearchEvents.SearchRateLimited, {
          correlationId: 'corr-1',
          source: 'bgg-gw-1',
          retryAfter: seconds,
        });
      });

      it('uses a default retryAfter of 60 when the frame omits it', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of(
            {
              correlationId: 'corr-1',
              gatewayId: 'bgg-gw-1',
              status: ResultStatus.RESULT_STATUS_RATE_LIMITED,
            } satisfies SearchGameResult,
            makeSourceDone(),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        const payload = assertEmitted<WsRateLimitedPayload>(room('corr-1'), SearchEvents.SearchRateLimited);
        expect(payload.retryAfter).toBe(60);
      });

      it("says why in its own words, in the socket's locale, when a rate-limited frame carries no message", async () => {
        const translate = jest.spyOn(i18n, 'translate');
        const client = makeSocket(gateway, SOCKET_ID, 'fr');
        coordinator.searchGames.mockReturnValue(
          of(
            {
              correlationId: 'corr-1',
              gatewayId: 'bgg-gw-1',
              status: ResultStatus.RESULT_STATUS_RATE_LIMITED,
            } satisfies SearchGameResult,
            makeSourceDone(),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        assertEmitted<WsRateLimitedPayload>(room('corr-1'), SearchEvents.SearchRateLimited, {
          message: 'Rate limited — please try again shortly',
        });
        expect(translate).toHaveBeenCalledWith(
          'errors.game_search.rate_limited',
          expect.objectContaining({ lang: 'fr' }),
        );
      });

      it('emits search:unavailable for RESULT_STATUS_UNAVAILABLE', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of(
            {
              correlationId: 'corr-1',
              gatewayId: 'bgg-gw-1',
              status: ResultStatus.RESULT_STATUS_UNAVAILABLE,
            } satisfies SearchGameResult,
            makeSourceDone(),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        assertEmitted(room('corr-1'), SearchEvents.SearchUnavailable, {
          correlationId: 'corr-1',
          source: 'bgg-gw-1',
        });
      });

      it('emits search:unfilterable for RESULT_STATUS_UNFILTERABLE (#869)', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of({
            correlationId: 'corr-1',
            gatewayId: 'bgg-gw-1',
            status: ResultStatus.RESULT_STATUS_UNFILTERABLE,
          } satisfies SearchGameResult),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        const payload = assertEmitted<WsSourceUnfilterablePayload>(room('corr-1'), SearchEvents.SearchUnfilterable, {
          correlationId: 'corr-1',
          source: 'bgg-gw-1',
        });
        expect(payload).toEqual({ correlationId: 'corr-1', source: 'bgg-gw-1' });
      });

      // The coordinator answers a skipped DataGateway with this one frame and
      // no SOURCE_DONE. The search ends when the stream does, so the frame is
      // that DataGateway's last word: nothing waits on a source_done that
      // never comes, and none is made up for it.
      it('still ends the search with search:done when UNFILTERABLE is a DataGateway’s only frame (#869)', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of(
            {
              correlationId: 'corr-1',
              gatewayId: 'bgg-gw-1',
              status: ResultStatus.RESULT_STATUS_UNFILTERABLE,
            } satisfies SearchGameResult,
            makeSourceDone('corr-1', 'igdb-gw-1'),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto({ gatewayIds: ['bgg-gw-1', 'igdb-gw-1'] }));

        expect(mockEmit.mock.calls).toEqual([
          [SearchEvents.SearchUnfilterable, { correlationId: 'corr-1', source: 'bgg-gw-1' }],
          [SearchEvents.SearchSourceDone, { correlationId: 'corr-1', source: 'igdb-gw-1' }],
          [SearchEvents.SearchDone, { correlationId: 'corr-1', filter: { gameTypes: [], excludedGameTypes: [] } }],
        ]);
        expect(clientData(gateway, client).activeSearches.has('corr-1')).toBe(false);
      });

      it('emits search:error for RESULT_STATUS_ERROR frames, including the message', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(
          of(
            {
              correlationId: 'corr-1',
              gatewayId: 'bgg-gw-1',
              status: ResultStatus.RESULT_STATUS_ERROR,
              message: 'Upstream BGG failure',
            } satisfies SearchGameResult,
            makeSourceDone(),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        assertEmitted<WsSearchErrorPayload>(room('corr-1'), SearchEvents.SearchError, {
          correlationId: 'corr-1',
          source: 'bgg-gw-1',
          message: 'Upstream BGG failure',
        });
      });

      it("says why in its own words, in the socket's locale, when an error frame carries no message", async () => {
        const translate = jest.spyOn(i18n, 'translate');
        const client = makeSocket(gateway, SOCKET_ID, 'fr');
        coordinator.searchGames.mockReturnValue(
          of(
            {
              correlationId: 'corr-1',
              gatewayId: 'bgg-gw-1',
              status: ResultStatus.RESULT_STATUS_ERROR,
            } satisfies SearchGameResult,
            makeSourceDone(),
          ),
        );

        await gateway.handleSearchStart(client, makeStartDto());

        assertEmitted<WsSearchErrorPayload>(room('corr-1'), SearchEvents.SearchError, {
          source: 'bgg-gw-1',
          message: 'Search error',
        });
        expect(translate).toHaveBeenCalledWith(
          'errors.game_search.source_error',
          expect.objectContaining({ lang: 'fr' }),
        );
      });
    });

    describe('stream completion', () => {
      it('emits search:done when the coordinator stream completes', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto());

        assertEmitted(room('corr-1'), SearchEvents.SearchDone, { correlationId: 'corr-1' });
      });

      it('sends search:done after the local results, however fast the coordinator stream completes', async () => {
        // `of(...)` completes the gateway half synchronously, while the local
        // half still has its query to wait on.
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));
        db.game.findMany.mockResolvedValue([makeGameWithSource()]);

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true }));

        const events = mockEmit.mock.calls.map(([event]) => event);
        expect(events.filter((event) => event === SearchEvents.SearchDone)).toHaveLength(1);
        expect(events.at(-1)).toBe(SearchEvents.SearchDone);
        expect(events).toContain(SearchEvents.SearchResult);
      });

      it('ends a local-only search with search:done', async () => {
        const client = makeSocket(gateway);
        db.game.findMany.mockResolvedValue([]);

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

        assertEmitted(room('corr-1'), SearchEvents.SearchDone, { correlationId: 'corr-1' });
      });

      it('removes the subscription from activeSearches after stream completion', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto());

        expect(clientData(gateway, client).activeSearches.has('corr-1')).toBe(false);
      });

      it('leaves the correlationId room after stream completion', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto());

        expect(client.leave).toHaveBeenCalledWith(room('corr-1'));
      });

      it('always emits to the correlationId room, not directly to the socket', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(of(makeSourceDone()));

        await gateway.handleSearchStart(client, makeStartDto());

        // Every emission should go via server.to(<socket>:<correlationId>)
        for (const [target] of mockTo.mock.calls) {
          expect(target).toBe(room('corr-1'));
        }
      });

      it('delivers every frame from this node, never through the cluster adapter', async () => {
        // The cluster adapter delivers a broadcast only after publishing it to
        // Redis, by which time the search has left its room: a local-only
        // search's frames would all be dropped.
        const client = makeSocket(gateway);
        db.game.findMany.mockResolvedValue([makeGameWithSource()]);

        await gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

        expect(mockEmit.mock.calls.map(([event]) => event)).toEqual([
          SearchEvents.SearchResult,
          SearchEvents.SearchSourceDone,
          SearchEvents.SearchDone,
        ]);
        expect(mockClusterEmit).not.toHaveBeenCalled();
      });
    });

    describe('stream error handling', () => {
      it('emits search:error with source="coordinator" when the gRPC stream errors', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(throwError(() => new Error('gRPC transport failure')));

        await gateway.handleSearchStart(client, makeStartDto());

        assertEmitted<WsSearchErrorPayload>(room('corr-1'), SearchEvents.SearchError, {
          correlationId: 'corr-1',
          source: 'coordinator',
        });
      });

      // The error's text is written for operators (#519), and can quote the
      // search, so neither the client nor the log is given it (#876).
      it("tells the client the external search failed, and logs the error's name and code alone", async () => {
        const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        const translate = jest.spyOn(i18n, 'translate');
        const client = makeSocket(gateway, SOCKET_ID, 'fr');
        const internal = '14 UNAVAILABLE: No connection established. Last error: connect ECONNREFUSED 10.0.3.7:50051';
        const failure = Object.assign(new Error(`${internal} searching sekret-text`), { code: 14 });
        coordinator.searchGames.mockReturnValue(throwError(() => failure));

        await gateway.handleSearchStart(client, makeStartDto());

        assertEmitted<WsSearchErrorPayload>(room('corr-1'), SearchEvents.SearchError, {
          source: 'coordinator',
          message: 'External search failed',
        });
        expect(JSON.stringify(mockEmit.mock.calls)).not.toContain('ECONNREFUSED');
        expect(logged).toHaveBeenCalledWith('Gateway search stream error: correlationId=corr-1: Error, code 14');
        expect(JSON.stringify(logged.mock.calls)).not.toContain('sekret-text');
        expect(JSON.stringify(logged.mock.calls)).not.toContain('ECONNREFUSED');
        expect(translate).toHaveBeenCalledWith(
          'errors.game_search.external_failed',
          expect.objectContaining({ lang: 'fr' }),
        );
      });

      it('resolves (does not throw) when the gRPC stream errors', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(throwError(() => new Error('connection reset')));

        await expect(gateway.handleSearchStart(client, makeStartDto())).resolves.toBeUndefined();
      });

      // TODO: we don't want to remove all searches on stream error - multiple DataGateways could
      // be active under the same correlationId, and one gateway error shouldn't cancel them all.
      it.skip('cleans up the subscription from activeSearches on stream error', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(throwError(() => new Error('gRPC error')));

        await gateway.handleSearchStart(client, makeStartDto());

        expect(clientData(gateway, client).activeSearches.has('corr-1')).toBe(false);
      });

      it('leaves the correlationId room on stream error', async () => {
        const client = makeSocket(gateway);
        coordinator.searchGames.mockReturnValue(throwError(() => new Error('gRPC error')));

        await gateway.handleSearchStart(client, makeStartDto());

        expect(client.leave).toHaveBeenCalledWith(room('corr-1'));
      });
    });

    describe('concurrent searches', () => {
      it('allows two searches with different correlationIds on the same socket', async () => {
        const client = makeSocket(gateway);

        coordinator.searchGames.mockReturnValueOnce(of(makeSourceDone('corr-1')));
        await gateway.handleSearchStart(client, makeStartDto({ correlationId: 'corr-1' }));

        coordinator.searchGames.mockReturnValueOnce(of(makeSourceDone('corr-2')));
        await gateway.handleSearchStart(client, makeStartDto({ correlationId: 'corr-2' }));

        expect(coordinator.searchGames).toHaveBeenCalledTimes(2);
        expect(client.join).toHaveBeenCalledWith(room('corr-1'));
        expect(client.join).toHaveBeenCalledWith(room('corr-2'));
      });

      it('refuses a second search with the same correlationId while a local-only one is still running', async () => {
        const client = makeSocket(gateway);
        const local = deferred<never[]>();
        db.game.findMany.mockReturnValueOnce(local.promise as never);

        const first = gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));
        const second = gateway.handleSearchStart(client, makeStartDto({ includeLocal: true, includeExternal: false }));

        await expect(second).rejects.toBeInstanceOf(ConflictException);

        local.resolve([]);
        await first;
        expect(db.game.findMany).toHaveBeenCalledTimes(1);
      });

      it('keeps two sockets that send the same correlationId in rooms of their own', async () => {
        // The id is the client's choice, and local results depend on who asked
        // (#472): a room shared by id would hand one user's private games to
        // every other socket that sent it.
        const mine = makeSocket(gateway);
        const theirs = makeSocket(gateway, 'socket-test-2');
        db.game.findMany.mockResolvedValue([makeGameWithSource()]);

        await gateway.handleSearchStart(mine, makeStartDto({ includeLocal: true, includeExternal: false }));
        await gateway.handleSearchStart(theirs, makeStartDto({ includeLocal: true, includeExternal: false }));

        expect(mine.join).toHaveBeenCalledWith(room('corr-1'));
        expect(theirs.join).toHaveBeenCalledWith('socket-test-2:corr-1');
        expect(mockTo).not.toHaveBeenCalledWith('corr-1');
      });
    });
  });

  describe('handleSearchCancel()', () => {
    it('does nothing when the correlationId has no active search', () => {
      const client = makeSocket(gateway);
      expect(() => gateway.handleSearchCancel(client, makeCancelDto('not-active'))).not.toThrow();
      expect(client.leave).not.toHaveBeenCalled();
    });

    it('unsubscribes from the active gRPC stream', () => {
      const client = makeSocket(gateway);
      const sub = seedActiveSearch(gateway, client);

      gateway.handleSearchCancel(client, makeCancelDto());

      expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('removes the correlationId from activeSearches', () => {
      const client = makeSocket(gateway);
      seedActiveSearch(gateway, client);

      gateway.handleSearchCancel(client, makeCancelDto());

      expect(clientData(gateway, client).activeSearches.has('corr-1')).toBe(false);
    });

    it('leaves the correlationId room', () => {
      const client = makeSocket(gateway);
      seedActiveSearch(gateway, client);

      gateway.handleSearchCancel(client, makeCancelDto());

      expect(client.leave).toHaveBeenCalledWith(room('corr-1'));
    });

    it('ends a running search without search:done, so its start handler settles', async () => {
      const client = makeSocket(gateway);
      coordinator.searchGames.mockReturnValue(NEVER);

      const started = gateway.handleSearchStart(client, makeStartDto());
      await flushMicrotasks();
      gateway.handleSearchCancel(client, makeCancelDto());

      await expect(started).resolves.toBeUndefined();
      expect(countEmissionsFor(SearchEvents.SearchDone)).toBe(0);
      expect(clientData(gateway, client).activeSearches.has('corr-1')).toBe(false);
    });

    it('sends nothing more for a cancelled search, even once its id belongs to a new one', async () => {
      // The cancel cannot stop a local query already in flight, and the new
      // search joins the same room.
      const client = makeSocket(gateway);
      const stale = deferred<unknown[]>();
      db.game.findMany.mockReturnValueOnce(stale.promise as never).mockResolvedValueOnce([]);
      const localOnly = { includeLocal: true, includeExternal: false };

      const cancelled = gateway.handleSearchStart(client, makeStartDto(localOnly));
      await flushMicrotasks();
      gateway.handleSearchCancel(client, makeCancelDto());
      await gateway.handleSearchStart(client, makeStartDto({ ...localOnly, query: 'Catan' }));
      mockEmit.mockClear();

      stale.resolve([makeGameWithSource()]);
      await cancelled;

      expect(mockEmit).not.toHaveBeenCalled();
    });

    it('asks no DataGateway when the search is cancelled while the language is read (#39)', async () => {
      const client = makeSocket(gateway);
      const language = deferred<string | undefined>();
      const languageToAskIn = jest
        .spyOn(gatewaySearchService(gateway), 'languageToAskIn')
        .mockReturnValue(language.promise);
      coordinator.searchGames.mockReturnValue(of(makeResultFrame(), makeSourceDone()));

      const started = gateway.handleSearchStart(client, makeStartDto());
      await flushMicrotasks();
      expect(languageToAskIn).toHaveBeenCalledTimes(1);

      gateway.handleSearchCancel(client, makeCancelDto());
      language.resolve('de');
      await started;
      await flushMicrotasks();

      expect(coordinator.searchGames).not.toHaveBeenCalled();
      expect(mockEmit).not.toHaveBeenCalled();
    });

    it('starts nothing for a search cancelled while its room is joined (#39)', async () => {
      const client = makeSocket(gateway);
      const joined = deferred<void>();
      (client.join as jest.Mock).mockReturnValue(joined.promise);
      const languageToAskIn = jest.spyOn(gatewaySearchService(gateway), 'languageToAskIn');
      coordinator.searchGames.mockReturnValue(of(makeResultFrame(), makeSourceDone()));

      const started = gateway.handleSearchStart(client, makeStartDto());
      await flushMicrotasks();
      expect(client.join).toHaveBeenCalledTimes(1);

      gateway.handleSearchCancel(client, makeCancelDto());
      joined.resolve();
      await started;
      await flushMicrotasks();

      expect(languageToAskIn).not.toHaveBeenCalled();
      expect(coordinator.searchGames).not.toHaveBeenCalled();
      expect(mockEmit).not.toHaveBeenCalled();
    });

    it('does not affect other concurrent searches on the same socket', () => {
      const client = makeSocket(gateway);
      seedActiveSearch(gateway, client, 'corr-1');
      const sub2 = seedActiveSearch(gateway, client, 'corr-2');

      gateway.handleSearchCancel(client, makeCancelDto('corr-1'));

      expect(sub2.unsubscribe).not.toHaveBeenCalled();
      expect(clientData(gateway, client).activeSearches.has('corr-2')).toBe(true);
    });
  });
});

function makeStartDto(overrides: Partial<SearchStartDto> = {}): SearchStartDto {
  return Object.assign(new SearchStartDto(), {
    correlationId: 'corr-1',
    query: 'Gloomhaven',
    gatewayIds: ['bgg-gw-1'],
    includeLocal: false, // opt-in per test so DB mocking stays explicit
    includeExternal: true,
    excludedGameTypes: [],
    ...overrides,
  });
}

/** The room {@link makeSocket}'s frames for `correlationId` are emitted to. */
function room(correlationId: string): string {
  return `${SOCKET_ID}:${correlationId}`;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));

  return { promise, resolve };
}

/** Lets the handler run up to the point it waits on the coordinator stream. */
function flushMicrotasks(): Promise<void> {
  return new Promise((settle) => setImmediate(settle));
}

function makeCancelDto(correlationId = 'corr-1'): SearchCancelDto {
  return Object.assign(new SearchCancelDto(), { correlationId });
}

/**
 * A RESULT frame from one of the configured gateways
 */
function makeResultFrame(overrides: Partial<SearchGameResult> = {}): SearchGameResult {
  return {
    correlationId: 'corr-1',
    gatewayId: 'bgg-gw-1',
    status: ResultStatus.RESULT_STATUS_RESULT,
    game: {
      externalId: '174430',
      title: 'Gloomhaven',
      contentType: ContentType.CONTENT_TYPE_BASE_GAME,
      gameType: GameType.GAME_TYPE_BOARD_GAME,
      availablePlatforms: [],
      availableReleases: [],
      baseGameExternalIds: [],
      crossReferences: [],
    } as GameSearchData,
    inSystem: false,
    ...overrides,
  };
}

/**
 * A SOURCE_DONE sentinel that terminates a gateway stream
 */
function makeSourceDone(correlationId = 'corr-1', gatewayId = 'bgg-gw-1'): SearchGameResult {
  return { correlationId, gatewayId, status: ResultStatus.RESULT_STATUS_SOURCE_DONE };
}

/**
 * Creates a minimal socket.io Socket double.
 * `as unknown as Socket` is intentional — we only need the subset of the
 * socket surface that GameSearchGateway actually touches.
 */
function makeSocket(gateway: GameSearchGateway, id = SOCKET_ID, locale = 'en'): Socket {
  const socket = {
    id,
    rooms: new Set<string>([id]),
    join: jest.fn().mockResolvedValue(undefined),
    leave: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn().mockReturnThis(),
  } as unknown as Socket;

  socket.data = Object.assign((gateway as any).userQueryMap.get(socket), {
    userId: SOCKET_USER_ID,
    actor: { kind: 'user', userId: SOCKET_USER_ID },
    correlationId: 'connection-correlation-id',
    locale,
  });
  return socket;
}

/** The search service the gateway asks, to hold a call of it open. */
function gatewaySearchService(gateway: GameSearchGateway): GameSearchService {
  return (gateway as unknown as { gameSearch: GameSearchService }).gameSearch;
}

/** The catalog key and args a refused frame's exception names. */
async function markerOf(refusal: Promise<unknown>): Promise<unknown> {
  const error = await refusal.then(
    () => {
      throw new Error('expected the frame to be refused');
    },
    (thrown: unknown) => thrown,
  );
  const body = (error as HttpException).getResponse();

  return isI18nMessage(body) ? { key: body.key, args: body.args } : body;
}

function clientData(gateway: GameSearchGateway, socket: Socket): WsClientData {
  return (gateway as any).userQueryMap.get(socket) as WsClientData;
}

/**
 * Injects a pre-built stub subscription into a socket as if a search had
 * already started. Returns the stub for assertion purposes.
 */
function seedActiveSearch(
  gateway: GameSearchGateway,
  socket: Socket,
  correlationId = 'corr-1',
): jest.Mocked<Pick<Subscription, 'unsubscribe'>> {
  const sub = { unsubscribe: jest.fn() } as unknown as jest.Mocked<Pick<Subscription, 'unsubscribe'>>;

  clientData(gateway, socket).activeSearches.set(correlationId, sub as unknown as Subscription);

  return sub;
}
