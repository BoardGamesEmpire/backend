import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { GatewayCoordinatorClientService } from '@bge/coordinator';
import { Action, ContentType, FamilyType, GameType, PlatformType, ResourceType } from '@bge/database';
import { gameListScope, GameService } from '@bge/game';
import { CodedHttpException, LocaleResolutionService, SEARCH_LANGUAGE_INVALID, t } from '@bge/i18n';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb, makeGame, MOCK_ACTING_USER_ID } from '@bge/testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { BadRequestException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import type { Observable } from 'rxjs';
import { concat, defer, EMPTY, finalize, firstValueFrom, from, NEVER, of, throwError, timer } from 'rxjs';
import { map, mergeMap } from 'rxjs/operators';
import { ExpansionsQueryDto } from './dto/expansions-query.dto';
import { FamiliesQueryDto } from './dto/families-query.dto';
import type { FamiliesResponseDto } from './dto/families-response.dto';
import { SearchQueryDto } from './dto/search-query.dto';
import { GameSearchService } from './game-search.service';

const READ = { id: 'sentinel-read-condition' };

/** The list scope of the acting user, clipped by their ceiling. */
const COMPOSED = { ...gameListScope(MOCK_ACTING_USER_ID), AND: [READ] };

const TITLE_BRASS = { title: { contains: 'brass', mode: 'insensitive' } };

/** What the global pipe hands the controller: an instance, so `pageSize` resolves. */
const localOnly = (overrides: Partial<SearchQueryDto> = {}): SearchQueryDto =>
  plainToInstance(SearchQueryDto, { query: 'brass', includeExternal: false, excludedGameTypes: [], ...overrides });

const userlessActor = () => {
  throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
};

/** One primed ability that answers whether its actor may ask the DataGateways (#1076). */
const abilityThatMayAskDataGateways = (may: boolean) => ({
  can: jest.fn(
    (action: Action, subject: unknown) => may && action === Action.read && subject === ResourceType.DataGatewaySearch,
  ),
});

describe('GameSearchService', () => {
  let service: GameSearchService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let compose: jest.SpyInstance;
  let coordinator: {
    fetchExpansions: jest.Mock;
    fetchFamilyGames: jest.Mock;
    fetchGame: jest.Mock;
    searchGames: jest.Mock;
  };
  let gameService: { readDataGatewayLinks: jest.Mock };
  let getActor: jest.Mock<Actor | null, []>;
  let storedLanguage: jest.Mock<Promise<string | null>, [string]>;

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([READ]);
    abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(true)] as never);
    coordinator = {
      searchGames: jest.fn(),
      fetchExpansions: jest.fn(),
      fetchGame: jest.fn(),
      fetchFamilyGames: jest.fn(),
    };
    gameService = { readDataGatewayLinks: jest.fn() };
    getActor = jest.fn((): Actor | null => ({ kind: 'user', userId: MOCK_ACTING_USER_ID }));
    // No preferred language, unless a test stores one.
    storedLanguage = jest.fn<Promise<string | null>, [string]>().mockResolvedValue(null);

    const ctx = await createTestingModuleWithDb({
      providers: [
        GameSearchService,
        // The REAL composer, over the mocked ability service, so the where
        // clauses asserted below are the merge the search actually runs.
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: GatewayCoordinatorClientService, useValue: coordinator },
        { provide: GameService, useValue: gameService },
        { provide: AuditContextService, useValue: { getActor } },
        { provide: LocaleResolutionService, useValue: { storedLanguage } },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(GameSearchService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');
    db.game.findMany.mockResolvedValue([]);
  });

  afterEach(() => jest.clearAllMocks());

  /**
   * #513. Both local searches used to take the caller's ceiling as their
   * answer set, so staff found every private game on the server. They now
   * declare the set `GET /games` lists, and the ceiling only clips it.
   */
  describe('localSearchScope', () => {
    it('asks the composer for the list scope of the acting user, as `GET /games` does', () => {
      service.localSearchScope();

      expect(compose).toHaveBeenCalledWith(ResourceType.Game, Action.read, gameListScope(MOCK_ACTING_USER_ID));
    });

    it('answers with the composed clause, the ceiling clipping its scope rather than supplying it', () => {
      expect(service.localSearchScope()).toEqual(COMPOSED);
      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Game, Action.read);
    });

    // PROVISIONAL (#395), as for `GET /games`: half the scope is the caller's
    // own games, which has no meaning for an actor with no user behind it.
    it('refuses an actor kind with no user behind it', () => {
      abilityService.getActingUserId.mockImplementation(userlessActor);

      let refusal: unknown;
      try {
        service.localSearchScope();
      } catch (error) {
        refusal = error;
      }

      // The read's own key, not the write-flavoured one `getActingUserId` throws.
      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect((refusal as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
    });
  });

  describe('queryLocalGames', () => {
    // A game two DataGateways brought has a link to each, and its first one's
    // is the page to show (#927).
    it("takes the source URL from the game's oldest DataGateway link", async () => {
      await service.queryLocalGames('brass', service.localSearchScope(), 10, 0, {});

      const [[query]] = db.game.findMany.mock.calls;
      expect(query?.select?.gameSources).toEqual({
        select: { sourceUrl: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 1,
      });
    });

    it('matches the title only within the scope it is given', async () => {
      // The title filter narrows the scope; it never widens it.
      await service.queryLocalGames('brass', service.localSearchScope(), 10, 5, { excludedGameTypes: [] });

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { AND: [COMPOSED, TITLE_BRASS] }, take: 10, skip: 5 }),
      );
    });

    it('narrows within the scope by the filter: content type, and the platform types of the game’s platforms', async () => {
      await service.queryLocalGames('brass', service.localSearchScope(), 10, 5, {
        platformTypes: [PlatformType.Tabletop, PlatformType.Portable],
        contentTypes: [ContentType.Expansion],
        excludedGameTypes: [],
      });

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              COMPOSED,
              TITLE_BRASS,
              { contentType: { in: [ContentType.Expansion] } },
              {
                platformGames: {
                  some: { platform: { platformType: { in: [PlatformType.Tabletop, PlatformType.Portable] } } },
                },
              },
            ],
          },
        }),
      );
    });

    it('leaves an axis whose list is empty unfiltered', async () => {
      await service.queryLocalGames('brass', service.localSearchScope(), 10, 5, {
        platformTypes: [],
        contentTypes: [],
        excludedGameTypes: [],
      });

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { AND: [COMPOSED, TITLE_BRASS] } }),
      );
    });

    // A search result carries play time as the game catalog stores it, in
    // minutes (#869), and leaves out a time the game doesn't have.
    it('carries each game’s play time in minutes', async () => {
      db.game.findMany.mockResolvedValue([
        makeGame({ minPlayTime: 60, maxPlayTime: 120 }),
        makeGame({ id: 'g2', minPlayTime: 45, maxPlayTime: null }),
      ]);

      const [both, minimumOnly] = await service.queryLocalGames('brass', service.localSearchScope(), 10, 0, {});

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ minPlayTime: true, maxPlayTime: true }) }),
      );
      expect(both).toMatchObject({ minPlayTime: 60, maxPlayTime: 120 });
      expect(minimumOnly).toMatchObject({ minPlayTime: 45 });
      expect(minimumOnly?.maxPlayTime).toBeUndefined();
    });

    it('carries each game’s game type, null when it has none (#1568)', async () => {
      db.game.findMany.mockResolvedValue([
        makeGame({ gameType: GameType.TradingCardGame }),
        makeGame({ id: 'g2', gameType: null }),
      ]);

      const results = await service.queryLocalGames('brass', service.localSearchScope(), 10, 0, {});

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ gameType: true }) }),
      );
      expect(results.map(({ gameType }) => gameType)).toEqual([GameType.TradingCardGame, null]);
    });

    // A client tells a game row from a product row by this alone (#1574).
    it('says every row from the game catalog is a game (#1574)', async () => {
      db.game.findMany.mockResolvedValue([makeGame(), makeGame({ id: 'g2' })]);

      const results = await service.queryLocalGames('brass', service.localSearchScope(), 10, 0, {});

      expect(results.map(({ entity }) => entity)).toEqual(['game', 'game']);
    });

    it('says every row from a DataGateway is a game (#1574)', () => {
      const row = service.mapProtoGame({
        correlationId: 'corr-1',
        gatewayId: 'bgg',
        status: proto.ResultStatus.RESULT_STATUS_RESULT,
        game: {
          externalId: '13',
          title: 'Catan',
          contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
          gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
          availablePlatforms: [],
          availableReleases: [],
          baseGameExternalIds: [],
          crossReferences: [],
        },
      });

      expect(row.entity).toBe('game');
    });

    it('takes only a scope that localSearchScope built', async () => {
      // A type test: `game-search:typecheck` enforces the directive (an unused
      // one is itself a compile error), and jest only confirms it runs. A
      // hand-built `where` reads outside the scope; `{}` reads every game,
      // private and deleted alike (#472).
      // @ts-expect-error -- a plain `where` is not a LocalSearchScope
      await service.queryLocalGames('brass', {}, 10, 5, {});
    });
  });

  /**
   * #1076. Asking the DataGateways sends the query upstream on the server's
   * credentials, so it takes `read:data_gateway:search`, which an
   * anonymous user does not hold. It is checked before either half starts:
   * a refusal is an authorization failure, never "no games found".
   */
  describe('queryLocalGames debug line', () => {
    it('leaves the search text out (#876)', async () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

      try {
        await service.queryLocalGames('sekret-search', service.localSearchScope(), 10, 5, {});

        expect(debug).toHaveBeenCalledWith('Performing local search with limit=10 and offset=5');
        expect(JSON.stringify(debug.mock.calls)).not.toContain('sekret-search');
      } finally {
        debug.mockRestore();
      }
    });
  });

  // An Admin can follow the log while the server runs, and both halves' errors
  // can quote the search: a database error its arguments, a stream error what a
  // DataGateway said.
  describe('search (REST): what a failed half logs (#876)', () => {
    const failureQuoting = (code: number | string) =>
      Object.assign(new Error('no results for sekret-search'), { code });

    it.each([
      [
        'local',
        'Local search failed: Error, code P2010',
        () => db.game.findMany.mockRejectedValue(failureQuoting('P2010')),
        { includeExternal: false },
      ],
      [
        'external',
        'External search failed: Error, code 14',
        () => coordinator.searchGames.mockReturnValue(throwError(() => failureQuoting(14))),
        { includeLocal: false },
      ],
    ])('names a failed %s half by its name and code alone', async (_half, line, fail, fields) => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      fail();

      try {
        await firstValueFrom(
          service.search(plainToInstance(SearchQueryDto, { query: 'sekret-search', excludedGameTypes: [], ...fields })),
        );

        expect(error).toHaveBeenCalledWith(line);
        expect(JSON.stringify(error.mock.calls)).not.toContain('sekret-search');
      } finally {
        error.mockRestore();
      }
    });
  });

  // Left out of the answer, a failed half would read as one that found nothing.
  describe('search (REST): what a failed half answers', () => {
    const LOCAL_FAILED = { local: { message: t('errors.game_search.local_failed') } };
    const EXTERNAL_FAILED = { coordinator: { message: t('errors.game_search.external_failed') } };

    const search = (fields: Record<string, unknown> = {}) =>
      firstValueFrom(service.search(plainToInstance(SearchQueryDto, { query: 'brass', ...fields })));

    const rowFrom = (gatewayId: string): proto.SearchGameResult => ({
      correlationId: 'c1',
      gatewayId,
      status: proto.ResultStatus.RESULT_STATUS_RESULT,
      game: {
        externalId: '1',
        title: 'Brass',
        contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
        gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
        availablePlatforms: [],
        availableReleases: [],
        baseGameExternalIds: [],
        crossReferences: [],
      },
    });

    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      coordinator.searchGames.mockReturnValue(of());
    });
    afterEach(() => jest.restoreAllMocks());

    it('lists no error when both halves answer', async () => {
      await expect(search()).resolves.not.toHaveProperty('errors');
    });

    it('lists local as failed when the game catalog can’t be read, and keeps the DataGateways’ rows', async () => {
      db.game.findMany.mockRejectedValue(new Error('timeout'));
      coordinator.searchGames.mockReturnValue(of(rowFrom('bgg')));

      const response = await search();

      expect(response.errors).toEqual(LOCAL_FAILED);
      expect(response.resultsBySource).toEqual({ bgg: [expect.objectContaining({ externalId: '1' })] });
    });

    it('lists the coordinator as failed when the call fails, keeping what it sent and never its text', async () => {
      coordinator.searchGames.mockReturnValue(
        concat(
          of(rowFrom('bgg')),
          throwError(() => new Error('connect ECONNREFUSED 10.0.3.7:1')),
        ),
      );

      const response = await search();

      expect(response.errors).toEqual(EXTERNAL_FAILED);
      expect(response.resultsBySource).toHaveProperty('bgg');
    });

    // The rows alone would read as every DataGateway's answer.
    it('lists the coordinator as failed when the search is cut short after some answered', async () => {
      jest.useFakeTimers();

      try {
        coordinator.searchGames.mockReturnValue(concat(of(rowFrom('bgg')), NEVER));

        const response$ = search();
        await jest.advanceTimersByTimeAsync(15_000);
        const response = await response$;

        expect(response.errors).toEqual(EXTERNAL_FAILED);
        expect(response.resultsBySource).toHaveProperty('bgg');
      } finally {
        jest.useRealTimers();
      }
    });

    it('lists the coordinator as failed for a search it refused', async () => {
      coordinator.searchGames.mockReturnValue(
        of({
          correlationId: 'c1',
          gatewayId: '',
          status: proto.ResultStatus.RESULT_STATUS_ERROR,
          message: 'gatewayIds may name at most 50',
        }),
      );

      expect((await search()).errors).toEqual(EXTERNAL_FAILED);
    });
  });

  describe('search (REST): asking the DataGateways', () => {
    const withDataGateways = () => plainToInstance(SearchQueryDto, { query: 'brass' });

    it('refuses an actor who may not ask the DataGateways, before either half starts', () => {
      abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(false)] as never);

      expect(() => service.search(withDataGateways())).toThrow(ForbiddenException);
      expect(coordinator.searchGames).not.toHaveBeenCalled();
      expect(compose).not.toHaveBeenCalled();
    });

    it('refuses with a message of its own, not the generic refusal', () => {
      abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(false)] as never);

      const refusal = (() => {
        try {
          service.search(withDataGateways());
        } catch (error: unknown) {
          return error;
        }

        return undefined;
      })();

      expect((refusal as ForbiddenException).getResponse()).toEqual(t('errors.game_search.data_gateways_forbidden'));
    });

    it('refuses when any primed ability refuses, as an API key and its owner are checked together', () => {
      abilityService.getCurrentAbilities.mockReturnValue([
        abilityThatMayAskDataGateways(true),
        abilityThatMayAskDataGateways(false),
      ] as never);

      expect(() => service.search(withDataGateways())).toThrow(ForbiddenException);
    });

    it('asks the DataGateways for an actor who may', async () => {
      coordinator.searchGames.mockReturnValue(EMPTY);

      await firstValueFrom(service.search(withDataGateways()));

      expect(coordinator.searchGames).toHaveBeenCalledTimes(1);
    });

    it('still searches the game catalog alone for an actor who may not ask the DataGateways', async () => {
      abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(false)] as never);

      await firstValueFrom(service.search(localOnly()));

      expect(db.game.findMany).toHaveBeenCalledTimes(1);
      expect(coordinator.searchGames).not.toHaveBeenCalled();
    });
  });

  describe('search (REST)', () => {
    it('reads within the composed scope', async () => {
      await firstValueFrom(service.search(localOnly()));

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { AND: [COMPOSED, TITLE_BRASS] } }),
      );
    });

    it('surfaces a failure to build the scope rather than answering with no games', async () => {
      // The local half swallows a failed query to `[]`. A missing ability
      // context is a different failure, and an empty result would hide it.
      const unprimed = new Error('ability context not primed');
      abilityService.getCurrentResourceConditions.mockImplementation(() => {
        throw unprimed;
      });

      expect(() => service.search(localOnly())).toThrow(unprimed);
      expect(db.game.findMany).not.toHaveBeenCalled();
    });

    it('refuses an actor kind with no user behind it rather than answering with no games', () => {
      abilityService.getActingUserId.mockImplementation(userlessActor);

      expect(() => service.search(localOnly())).toThrow(ForbiddenException);
      expect(db.game.findMany).not.toHaveBeenCalled();
    });

    it("takes the DTO's page size, 20 when the caller names none", async () => {
      await firstValueFrom(service.search(localOnly()));

      expect(db.game.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 20, skip: 0 }));
    });

    it('takes the limit and offset the caller sent', async () => {
      await firstValueFrom(service.search(localOnly({ limit: 5, offset: 10 })));

      expect(db.game.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 5, skip: 10 }));
    });

    // An external-only search reads no game row, so it is not refused for
    // having no user behind it.
    it('builds no scope when the local half is skipped', () => {
      service.search(localOnly({ includeLocal: false }));

      expect(compose).not.toHaveBeenCalled();
      expect(abilityService.getActingUserId).not.toHaveBeenCalled();
    });

    it('narrows the local half by the filter the caller sent', async () => {
      await firstValueFrom(service.search(localOnly({ contentTypes: [ContentType.BaseGame] })));

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [COMPOSED, TITLE_BRASS, { contentType: { in: [ContentType.BaseGame] } }] },
        }),
      );
    });

    it('leaves tabletop RPGs and trading card games out of both halves when the caller named no game type (#1570)', async () => {
      coordinator.searchGames.mockReturnValue(EMPTY);

      const { filter } = await firstValueFrom(service.search(plainToInstance(SearchQueryDto, { query: 'brass' })));

      const excludedGameTypes = [GameType.TabletopRolePlayingGame, GameType.TradingCardGame];
      expect(filter).toEqual({ gameTypes: [], excludedGameTypes });
      expect(coordinator.searchGames.mock.calls[0][0].filter?.excludedGameTypes).toEqual([
        proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
        proto.GameType.GAME_TYPE_TRADING_CARD_GAME,
      ]);
      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [COMPOSED, TITLE_BRASS, { OR: [{ gameType: null }, { gameType: { notIn: excludedGameTypes } }] }],
          },
        }),
      );
    });

    it('sends the coordinator the filter in proto terms, and none when the search narrows nothing', async () => {
      coordinator.searchGames.mockReturnValue(EMPTY);
      const external = (overrides: Partial<SearchQueryDto>) =>
        plainToInstance(SearchQueryDto, { query: 'brass', includeLocal: false, excludedGameTypes: [], ...overrides });

      await firstValueFrom(
        service.search(external({ platformTypes: [PlatformType.Portable], contentTypes: [ContentType.DLC] })),
      );
      await firstValueFrom(service.search(external({})));

      expect(coordinator.searchGames).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          filter: {
            platformTypes: [proto.PlatformType.PLATFORM_TYPE_PORTABLE],
            contentTypes: [proto.ContentType.CONTENT_TYPE_DLC],
            gameTypes: [],
            excludedGameTypes: [],
          },
        }),
      );
      expect(coordinator.searchGames).toHaveBeenNthCalledWith(2, expect.objectContaining({ filter: undefined }));
    });

    // #869: both ranges reach the coordinator as the caller sent them, and
    // narrow the search in the game catalog by the same rules.
    it('sends the coordinator the player-count and play-time ranges, and narrows the search in the game catalog by them', async () => {
      coordinator.searchGames.mockReturnValue(EMPTY);

      await firstValueFrom(
        service.search(
          plainToInstance(SearchQueryDto, {
            query: 'brass',
            playerCountMin: 5,
            playTimeMax: 90,
            playTimeIncludeUnknown: true,
            excludedGameTypes: [],
          }),
        ),
      );

      expect(coordinator.searchGames).toHaveBeenCalledWith(
        expect.objectContaining({
          filter: {
            platformTypes: [],
            contentTypes: [],
            gameTypes: [],
            excludedGameTypes: [],
            playerCount: { min: 5 },
            playTime: { max: 90, includeUnknown: true },
          },
        }),
      );
      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              COMPOSED,
              TITLE_BRASS,
              { minPlayers: { lte: 5 }, maxPlayers: { gte: 5 } },
              {
                OR: [
                  { OR: [{ maxPlayTime: { lte: 90 } }, { maxPlayTime: null, minPlayTime: { lte: 90 } }] },
                  { minPlayTime: null, maxPlayTime: null },
                ],
              },
            ],
          },
        }),
      );
    });
  });

  /**
   * #1067. A base game's expansions at its DataGateways, named by a
   * DataGateway and the game's external ID there, or by the game's ID on this
   * server, which stands for each of its DataGateway links. Answered in
   * search's response shape.
   */
  describe('fetchExpansions', () => {
    const { RESULT_STATUS_RESULT: RESULT, RESULT_STATUS_SOURCE_DONE: SOURCE_DONE } = proto.ResultStatus;
    const { RESULT_STATUS_UNAVAILABLE: UNAVAILABLE } = proto.ResultStatus;

    const expansionsQuery = (fields: Record<string, unknown>): ExpansionsQueryDto =>
      plainToInstance(ExpansionsQueryDto, fields);
    const byExternalId = () => expansionsQuery({ gatewayId: 'bgg', externalId: '13', searchLanguage: 'en' });
    const byGame = () => expansionsQuery({ gameId: 'game-1' });

    const expansion = (gatewayId: string, externalId: string, title: string): proto.SearchGameResult => ({
      correlationId: 'c1',
      gatewayId,
      status: RESULT,
      game: {
        externalId,
        title,
        contentType: proto.ContentType.CONTENT_TYPE_EXPANSION,
        gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
        availablePlatforms: [],
        availableReleases: [],
        baseGameExternalIds: [],
        crossReferences: [],
      },
      inSystem: false,
    });
    const frame = (gatewayId: string, status: proto.ResultStatus): proto.SearchGameResult => ({
      correlationId: 'c1',
      gatewayId,
      status,
    });

    /** What `fn` threw, synchronously. */
    const refusalOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (error: unknown) {
        return error as BadRequestException | ForbiddenException;
      }

      throw new Error('expected a refusal');
    };

    it('refuses an actor who may not ask the DataGateways, before reading anything', () => {
      abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(false)] as never);

      for (const dto of [byExternalId(), byGame()]) {
        const refusal = refusalOf(() => service.fetchExpansions(dto));

        expect(refusal).toBeInstanceOf(ForbiddenException);
        expect(refusal.getResponse()).toEqual(t('errors.game_search.data_gateways_forbidden'));
      }

      expect(gameService.readDataGatewayLinks).not.toHaveBeenCalled();
      expect(coordinator.fetchExpansions).not.toHaveBeenCalled();
    });

    it.each([
      ['both forms at once', { gatewayId: 'bgg', externalId: '13', gameId: 'game-1' }],
      ['neither form', {}],
      ['a DataGateway alone', { gatewayId: 'bgg' }],
      ['an external ID alone', { externalId: '13' }],
      ['a game id with an external ID', { gameId: 'game-1', externalId: '13' }],
    ])('refuses %s, with a message saying what to name', (_case, fields) => {
      const refusal = refusalOf(() => service.fetchExpansions(expansionsQuery(fields)));

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(refusal.getResponse()).toEqual(t('errors.game_search.expansions_target_exactly_one'));
      expect(gameService.readDataGatewayLinks).not.toHaveBeenCalled();
      expect(coordinator.fetchExpansions).not.toHaveBeenCalled();
    });

    it('counts a field sent as null as left out', async () => {
      coordinator.fetchExpansions.mockReturnValue(of(frame('bgg', SOURCE_DONE)));

      await firstValueFrom(
        service.fetchExpansions(expansionsQuery({ gatewayId: 'bgg', externalId: '13', gameId: null })),
      );

      expect(coordinator.fetchExpansions).toHaveBeenCalledTimes(1);
    });

    it('asks the coordinator once for a DataGateway and external ID', async () => {
      coordinator.fetchExpansions.mockReturnValue(
        of(expansion('bgg', '325', 'Catan: Seafarers'), frame('bgg', SOURCE_DONE)),
      );

      const response = await firstValueFrom(service.fetchExpansions(byExternalId()));

      expect(coordinator.fetchExpansions).toHaveBeenCalledTimes(1);
      expect(coordinator.fetchExpansions).toHaveBeenCalledWith({
        correlationId: response.correlationId,
        gatewayId: 'bgg',
        baseExternalId: '13',
        searchLanguage: 'en',
      });
      expect(response.correlationId).toMatch(/^[0-9a-f-]{36}$/);
      expect(response.resultsBySource).toEqual({
        bgg: [expect.objectContaining({ externalId: '325', title: 'Catan: Seafarers', inSystem: false })],
      });
      expect(gameService.readDataGatewayLinks).not.toHaveBeenCalled();
    });

    it('asks once per DataGateway link of a game, with one correlation id', async () => {
      gameService.readDataGatewayLinks.mockResolvedValue([
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'igdb', externalId: '740' },
      ]);
      coordinator.fetchExpansions.mockImplementation(({ gatewayId }: { gatewayId: string }) =>
        of(frame(gatewayId, SOURCE_DONE)),
      );

      const response = await firstValueFrom(
        service.fetchExpansions(expansionsQuery({ gameId: 'game-1', searchLanguage: 'de' })),
      );

      expect(gameService.readDataGatewayLinks).toHaveBeenCalledWith('game-1');
      expect(coordinator.fetchExpansions.mock.calls.map(([request]) => request)).toEqual([
        { correlationId: response.correlationId, gatewayId: 'bgg', baseExternalId: '13', searchLanguage: 'de' },
        { correlationId: response.correlationId, gatewayId: 'igdb', baseExternalId: '740', searchLanguage: 'de' },
      ]);
    });

    it('answers an empty result for a game with no DataGateway link, without asking the coordinator', async () => {
      gameService.readDataGatewayLinks.mockResolvedValue([]);

      const response = await firstValueFrom(service.fetchExpansions(byGame()));

      expect(response).toEqual({ correlationId: expect.any(String), resultsBySource: {} });
      expect(coordinator.fetchExpansions).not.toHaveBeenCalled();
    });

    it.each([
      ['404', new NotFoundException('missing')],
      ['403', new ForbiddenException('refused')],
    ])('lets a %s from reading the game through, rather than answering empty', async (_status, refusal) => {
      gameService.readDataGatewayLinks.mockRejectedValue(refusal);

      await expect(firstValueFrom(service.fetchExpansions(byGame()))).rejects.toBe(refusal);
      expect(coordinator.fetchExpansions).not.toHaveBeenCalled();
    });

    it('keeps one DataGateway’s rows when another linked DataGateway is unavailable', async () => {
      gameService.readDataGatewayLinks.mockResolvedValue([
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'igdb', externalId: '740' },
      ]);
      coordinator.fetchExpansions.mockImplementation(({ gatewayId }: { gatewayId: string }) =>
        gatewayId === 'igdb'
          ? of(frame('igdb', UNAVAILABLE))
          : of(expansion('bgg', '325', 'Catan: Seafarers'), frame('bgg', SOURCE_DONE)),
      );

      const response = await firstValueFrom(service.fetchExpansions(byGame()));

      expect(response.unavailableSources).toEqual(['igdb']);
      expect(response.resultsBySource['bgg']).toEqual([expect.objectContaining({ externalId: '325' })]);
    });

    it('lists an expansion once per DataGateway when the game has two links there', async () => {
      gameService.readDataGatewayLinks.mockResolvedValue([
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'bgg', externalId: '278' },
      ]);
      coordinator.fetchExpansions.mockImplementation(() =>
        of(expansion('bgg', '325', 'Catan: Seafarers'), frame('bgg', SOURCE_DONE)),
      );

      const response = await firstValueFrom(service.fetchExpansions(byGame()));

      expect(response.resultsBySource['bgg']).toHaveLength(1);
    });

    it('names a DataGateway once when two of the game’s links there are unavailable', async () => {
      gameService.readDataGatewayLinks.mockResolvedValue([
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'bgg', externalId: '278' },
      ]);
      coordinator.fetchExpansions.mockImplementation(() => of(frame('bgg', UNAVAILABLE)));

      const response = await firstValueFrom(service.fetchExpansions(byGame()));

      expect(response.unavailableSources).toEqual(['bgg']);
    });

    // A failed coordinator call is that DataGateway's answer only: the other
    // links' rows still arrive, and it isn't read as having no expansions.
    it('keeps the other DataGateways’ rows when one link’s coordinator call fails, and lists that one as unavailable', async () => {
      gameService.readDataGatewayLinks.mockResolvedValue([
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'igdb', externalId: '740' },
      ]);
      coordinator.fetchExpansions.mockImplementation(({ gatewayId }: { gatewayId: string }) =>
        gatewayId === 'igdb'
          ? throwError(() => new Error('14 UNAVAILABLE: connection reset'))
          : of(expansion('bgg', '325', 'Catan: Seafarers'), frame('bgg', SOURCE_DONE)),
      );

      const response = await firstValueFrom(service.fetchExpansions(byGame()));

      expect(response.resultsBySource['bgg']).toEqual([expect.objectContaining({ externalId: '325' })]);
      expect(response.unavailableSources).toEqual(['igdb']);
      expect(response).not.toHaveProperty('errors');
    });

    it('lists the DataGateway as unavailable, not as having no expansions, when the coordinator fails', async () => {
      coordinator.fetchExpansions.mockReturnValue(throwError(() => new Error('coordinator down')));

      const response = await firstValueFrom(service.fetchExpansions(byExternalId()));

      expect(response).toEqual({ correlationId: expect.any(String), resultsBySource: {}, unavailableSources: ['bgg'] });
    });

    // A DataGateway still sending its list at 15 s has sent only part of it,
    // and answers nothing more: the rows it sent are kept, and it's listed as
    // unavailable, so the part doesn't read as the whole list or as "no
    // expansions". One that finished in time isn't.
    describe('at the 15-second deadline', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      it('lists a DataGateway still sending its list as unavailable, keeping the rows it sent', async () => {
        gameService.readDataGatewayLinks.mockResolvedValue([
          { gatewayId: 'bgg', externalId: '13' },
          { gatewayId: 'igdb', externalId: '740' },
        ]);
        coordinator.fetchExpansions.mockImplementation(({ gatewayId }: { gatewayId: string }) =>
          gatewayId === 'bgg'
            ? concat(of(expansion('bgg', '325', 'Catan: Seafarers')), NEVER)
            : of(expansion('igdb', '741', 'Halo: ODST'), frame('igdb', SOURCE_DONE)),
        );

        const response$ = firstValueFrom(service.fetchExpansions(byGame()));
        await jest.advanceTimersByTimeAsync(15_000);
        const response = await response$;

        expect(response.resultsBySource['bgg']).toEqual([expect.objectContaining({ externalId: '325' })]);
        expect(response.resultsBySource['igdb']).toEqual([expect.objectContaining({ externalId: '741' })]);
        expect(response.unavailableSources).toEqual(['bgg']);
      });

      it('lists a DataGateway that sent nothing by then as unavailable, not as having no expansions', async () => {
        coordinator.fetchExpansions.mockReturnValue(NEVER);

        const response$ = firstValueFrom(service.fetchExpansions(byExternalId()));
        await jest.advanceTimersByTimeAsync(15_000);

        expect(await response$).toEqual({
          correlationId: expect.any(String),
          resultsBySource: {},
          unavailableSources: ['bgg'],
        });
      });
    });
  });

  /**
   * #1450. The games in a DataGateway search result's families, a page of
   * each, named by the game's external ID there or by one family's.
   */
  describe('fetchFamilies', () => {
    const {
      RESULT_STATUS_RESULT: RESULT,
      RESULT_STATUS_SOURCE_DONE: SOURCE_DONE,
      RESULT_STATUS_UNAVAILABLE: UNAVAILABLE,
      RESULT_STATUS_RATE_LIMITED: RATE_LIMITED,
      RESULT_STATUS_ERROR: ERROR,
      RESULT_STATUS_NOT_FOUND: NOT_FOUND,
    } = proto.ResultStatus;
    const { FAMILY_KIND_SERIES: SERIES, FAMILY_KIND_UNIVERSE: UNIVERSE, FAMILY_KIND_UNSPECIFIED } = proto.FamilyKind;

    const familiesQuery = (fields: Record<string, unknown>): FamiliesQueryDto =>
      plainToInstance(FamiliesQueryDto, fields);
    const byGame = (fields: Record<string, unknown> = {}) =>
      familiesQuery({ gatewayId: 'bgg', externalId: '13', searchLanguage: 'en', ...fields });
    const byFamily = (fields: Record<string, unknown> = {}) =>
      familiesQuery({ gatewayId: 'bgg', familyExternalId: '3', ...fields });

    const family = (externalId: string, name: string, kind = SERIES): proto.FamilyData => ({ externalId, name, kind });
    const catanSeries = family('3', 'Catan', SERIES);
    const catanUniverse = family('3-u', 'Catan universe', UNIVERSE);

    /** The game FetchGame answers, with `families` and `externalId` as given. */
    const fetchedGame = (families: proto.FamilyData[], externalId = '13'): proto.CoordinatorFetchGameResponse => ({
      correlationId: 'c1',
      gatewayId: 'bgg',
      status: RESULT,
      game: {
        externalId,
        title: 'Catan',
        contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
        gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
        designers: [],
        artists: [],
        publishers: [],
        mechanics: [],
        categories: [],
        families,
        baseGameExternalIds: [],
        platforms: [],
        releases: [],
        themes: [],
        ageRatings: [],
        metadataKeys: [],
        metadataValues: [],
        dlc: [],
        crossReferences: [],
        worksWithExternalIds: [],
        contentExternalIds: [],
        bundleExternalIds: [],
      },
    });

    const row = (externalId: string, inSystem = false, gameId?: string): proto.SearchGameResult => ({
      correlationId: 'c1',
      gatewayId: 'bgg',
      status: RESULT,
      game: {
        externalId,
        title: `game ${externalId}`,
        contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
        gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
        availablePlatforms: [],
        availableReleases: [],
        baseGameExternalIds: [],
        crossReferences: [],
      },
      inSystem,
      gameId,
    });
    const done = (total?: number): proto.SearchGameResult => ({
      correlationId: 'c1',
      gatewayId: 'bgg',
      status: SOURCE_DONE,
      ...(total !== undefined && { total }),
    });

    /** Answers each family's page from `pages`, keyed by the family's external ID. */
    const familyPages = (pages: Record<string, proto.SearchGameResult[]>) =>
      coordinator.fetchFamilyGames.mockImplementation(({ familyExternalId }: { familyExternalId: string }) =>
        of(...(pages[familyExternalId] ?? [done(0)])),
      );

    /** What `fn` threw, synchronously. */
    const refusalOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (error: unknown) {
        return error as BadRequestException | ForbiddenException;
      }

      throw new Error('expected a refusal');
    };

    it.each([
      ['both ways in at once', { gatewayId: 'bgg', externalId: '13', familyExternalId: '3' }],
      ['neither way in', { gatewayId: 'bgg' }],
      ['a family ID sent as null, with no game', { gatewayId: 'bgg', familyExternalId: null }],
    ])('refuses %s with a 400 saying what to name', (_case, fields) => {
      const refusal = refusalOf(() => service.fetchFamilies(familiesQuery(fields)));

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect(refusal.getResponse()).toEqual(t('errors.game_search.families_target_exactly_one'));
      expect(coordinator.fetchGame).not.toHaveBeenCalled();
      expect(coordinator.fetchFamilyGames).not.toHaveBeenCalled();
    });

    it('refuses an actor who may not ask the DataGateways with a 403, either way in, before asking anything', () => {
      abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(false)] as never);

      for (const dto of [byGame(), byFamily()]) {
        const refusal = refusalOf(() => service.fetchFamilies(dto));

        expect(refusal).toBeInstanceOf(ForbiddenException);
        expect(refusal.getResponse()).toEqual(t('errors.game_search.data_gateways_forbidden'));
      }

      expect(coordinator.fetchGame).not.toHaveBeenCalled();
      expect(coordinator.fetchFamilyGames).not.toHaveBeenCalled();
    });

    it('lists the first page of each of the game’s families, with its name, kind and total', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([catanSeries, catanUniverse])));
      familyPages({
        '3': [row('29368', true, 'game-junior'), row('3972'), done(37)],
        '3-u': [row('110308'), done(2)],
      });

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(coordinator.fetchGame).toHaveBeenCalledWith({
        correlationId: response.correlationId,
        gatewayId: 'bgg',
        externalId: '13',
        searchLanguage: 'en',
      });
      expect(coordinator.fetchFamilyGames.mock.calls.map(([request]) => request)).toEqual([
        {
          correlationId: response.correlationId,
          gatewayId: 'bgg',
          familyExternalId: '3',
          searchLanguage: 'en',
          limit: 20,
          offset: 0,
        },
        {
          correlationId: response.correlationId,
          gatewayId: 'bgg',
          familyExternalId: '3-u',
          searchLanguage: 'en',
          limit: 20,
          offset: 0,
        },
      ]);
      expect(response).toEqual({
        correlationId: expect.stringMatching(/^[0-9a-f-]{36}$/),
        families: [
          {
            family: { externalId: '3', name: 'Catan', kind: FamilyType.Series },
            total: 37,
            hasMore: true,
            resultsBySource: {
              bgg: [
                expect.objectContaining({ externalId: '29368', inSystem: true, gameId: 'game-junior' }),
                expect.objectContaining({ externalId: '3972', inSystem: false }),
              ],
            },
          },
          {
            family: { externalId: '3-u', name: 'Catan universe', kind: FamilyType.Universe },
            total: 2,
            hasMore: false,
            resultsBySource: { bgg: [expect.objectContaining({ externalId: '110308' })] },
          },
        ],
      });
    });

    it('sends the page the request names to each family', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([catanSeries])));
      familyPages({});

      await firstValueFrom(service.fetchFamilies(byGame({ limit: '5', offset: '10' })));

      expect(coordinator.fetchFamilyGames).toHaveBeenCalledWith(expect.objectContaining({ limit: 5, offset: 10 }));
    });

    // The asked game is left out of its own families' rows, and the total
    // isn't adjusted, so a short page doesn't mean the list ended (#1450).
    it('leaves the asked game out of its family’s rows, with the total unchanged', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([catanSeries])));
      familyPages({ '3': [row('13'), row('3972'), done(37)] });

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(response.families[0].resultsBySource['bgg']).toEqual([expect.objectContaining({ externalId: '3972' })]);
      expect(response.families[0].total).toBe(37);
    });

    // A plugin DataGateway may take a non-canonical id and answer with its
    // own: the row left out is the game as the DataGateway sent it.
    it('leaves out the game by the external ID the DataGateway sent, when it differs from the one asked', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([catanSeries], '13')));
      familyPages({ '3': [row('13'), row('013'), done(37)] });

      const response = await firstValueFrom(service.fetchFamilies(byGame({ externalId: '013' })));

      expect(response.families[0].resultsBySource['bgg']).toEqual([expect.objectContaining({ externalId: '013' })]);
    });

    it('answers an empty page that says there is more, when the asked game was the page’s only row', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([catanSeries])));
      familyPages({ '3': [row('13'), done(37)] });

      const response = await firstValueFrom(service.fetchFamilies(byGame({ limit: '1' })));

      expect(response.families).toEqual([
        {
          family: { externalId: '3', name: 'Catan', kind: FamilyType.Series },
          total: 37,
          hasMore: true,
          resultsBySource: {},
        },
      ]);
    });

    it('lists a family the DataGateway sent twice once, as it first sent it', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([catanSeries, family('3', 'Catan again', UNIVERSE)])));
      familyPages({});

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(coordinator.fetchFamilyGames).toHaveBeenCalledTimes(1);
      expect(response.families.map((entry) => entry.family)).toEqual([
        { externalId: '3', name: 'Catan', kind: FamilyType.Series },
      ]);
    });

    // A DataGateway sends only series and universes (#1395); a family of no
    // kind the server knows is one it skips on import too.
    it('leaves out a family whose kind it doesn’t know', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([family('9', 'Theme: Trains', FAMILY_KIND_UNSPECIFIED)])));

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(response).toEqual({ correlationId: expect.any(String), families: [] });
      expect(coordinator.fetchFamilyGames).not.toHaveBeenCalled();
    });

    // 0 says the family is empty; no total says its size is unknown (#1450).
    it('answers a family the DataGateway counts as empty with a total of 0, not without one', async () => {
      familyPages({ '3': [done(0)] });

      const response = await firstValueFrom(service.fetchFamilies(byFamily()));

      expect(response.families).toEqual([
        { family: { externalId: '3' }, resultsBySource: {}, total: 0, hasMore: false },
      ]);
      expect(response.families[0]).toHaveProperty('total', 0);
    });

    it('answers no total for a family the DataGateway didn’t count', async () => {
      familyPages({ '3': [row('3972'), done()] });

      const response = await firstValueFrom(service.fetchFamilies(byFamily()));

      expect(response.families[0]).not.toHaveProperty('total');
    });

    // A client pages until hasMore is false, so it must be right whether or
    // not the DataGateway counts the family (#1450).
    it.each([
      ['more, when the page stops short of the total', { offset: '30' }, [row('3972'), done(37)], true],
      ['more, when a page with no rows stops short of the total', { offset: '0' }, [done(37)], true],
      ['no more, when the page reaches the total exactly', { offset: '32' }, [row('3972'), done(37)], false],
      ['no more, when the page starts past the total', { offset: '40' }, [done(37)], false],
      ['more, when an uncounted family’s page has rows', { offset: '5' }, [row('3972'), done()], true],
      ['no more, when an uncounted family’s page has none', { offset: '5' }, [done()], false],
    ])('says there is %s', async (_, { offset }, frames, hasMore) => {
      familyPages({ '3': frames });

      const response = await firstValueFrom(service.fetchFamilies(byFamily({ limit: '5', offset })));

      expect(response.families[0].hasMore).toBe(hasMore);
    });

    // The asked game is a row the DataGateway sent, so the list goes on.
    it('says an uncounted family has more when the asked game was the page’s only row', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([catanSeries])));
      familyPages({ '3': [row('13'), done()] });

      const response = await firstValueFrom(service.fetchFamilies(byGame({ limit: '1' })));

      expect(response.families[0]).toMatchObject({ resultsBySource: {}, hasMore: true });
    });

    // A failed page is asked for again; it says nothing of where the list ends.
    it.each([
      ['failed', [row('3972'), { ...done(), status: ERROR, message: 'upstream broke' }]],
      ['was rate limited', [{ ...done(), status: RATE_LIMITED }]],
      ['failed before it was done', [{ ...done(), status: ERROR, message: 'upstream broke' }, done(37)]],
      ['ended without being done', [row('3972')]],
    ])('doesn’t say whether there is more when the page %s', async (_, frames) => {
      familyPages({ '3': frames });

      const response = await firstValueFrom(service.fetchFamilies(byFamily()));

      expect(response.families[0]).not.toHaveProperty('hasMore');
    });

    it('answers no families for a game with none', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([])));

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(response).toEqual({ correlationId: expect.any(String), families: [] });
    });

    it('answers no families for a game the DataGateway doesn’t have', async () => {
      coordinator.fetchGame.mockReturnValue(of({ correlationId: 'c1', gatewayId: 'bgg', status: NOT_FOUND }));

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(response).toEqual({ correlationId: expect.any(String), families: [] });
    });

    // The game's families are unknown then, not empty: the DataGateway's
    // status is said at the top level.
    it.each([
      ['rate limited', RATE_LIMITED, { rateLimitedSources: ['bgg'] }],
      ['unavailable', UNAVAILABLE, { unavailableSources: ['bgg'] }],
      ['in error', ERROR, { errors: { bgg: { message: 'upstream broke' } } }],
    ])('answers no families, saying the DataGateway was %s, when reading the game was', async (_, status, said) => {
      coordinator.fetchGame.mockReturnValue(
        of({ correlationId: 'c1', gatewayId: 'bgg', status, message: 'upstream broke' }),
      );

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(response).toEqual({ correlationId: expect.any(String), families: [], ...said });
      expect(coordinator.fetchFamilyGames).not.toHaveBeenCalled();
    });

    it('answers the DataGateway unavailable, with no families, when the coordinator fails to read the game', async () => {
      coordinator.fetchGame.mockReturnValue(throwError(() => new Error('14 UNAVAILABLE: connection reset')));

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(response).toEqual({ correlationId: expect.any(String), families: [], unavailableSources: ['bgg'] });
    });

    it('pages one family by its external ID, with only that ID in its header and the game left unread', async () => {
      familyPages({ '3': [row('3972'), done(37)] });

      const response = await firstValueFrom(service.fetchFamilies(byFamily({ limit: '5', offset: '35' })));

      expect(coordinator.fetchGame).not.toHaveBeenCalled();
      expect(coordinator.fetchFamilyGames).toHaveBeenCalledWith({
        correlationId: response.correlationId,
        gatewayId: 'bgg',
        familyExternalId: '3',
        searchLanguage: undefined,
        limit: 5,
        offset: 35,
      });
      expect(response).toEqual({
        correlationId: expect.any(String),
        families: [
          {
            family: { externalId: '3' },
            total: 37,
            hasMore: false,
            resultsBySource: { bgg: [expect.objectContaining({ externalId: '3972' })] },
          },
        ],
      });
    });

    it('relays a family’s DataGateway statuses on its own entry', async () => {
      coordinator.fetchFamilyGames.mockReturnValue(
        of<proto.SearchGameResult>({ correlationId: 'c1', gatewayId: 'bgg', status: ERROR, message: 'not a series' }),
      );

      const response = await firstValueFrom(service.fetchFamilies(byFamily()));

      expect(response.families).toEqual([
        { family: { externalId: '3' }, resultsBySource: {}, errors: { bgg: { message: 'not a series' } } },
      ]);
    });

    it('answers a family whose coordinator call fails as unavailable, and keeps the other families', async () => {
      coordinator.fetchGame.mockReturnValue(of(fetchedGame([catanSeries, catanUniverse])));
      coordinator.fetchFamilyGames.mockImplementation(({ familyExternalId }: { familyExternalId: string }) =>
        familyExternalId === '3' ? throwError(() => new Error('coordinator down')) : of(row('110308'), done(1)),
      );

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(response.families).toEqual([
        { family: expect.objectContaining({ externalId: '3' }), resultsBySource: {}, unavailableSources: ['bgg'] },
        expect.objectContaining({ family: expect.objectContaining({ externalId: '3-u' }), total: 1 }),
      ]);
    });

    // A game in many families (a plugin DataGateway can send dozens) has
    // them asked for at most 4 at a time, and answered in the game's order.
    it('asks for at most 4 families at a time, and answers them in the order the game lists them', async () => {
      const many = Array.from({ length: 10 }, (_, i) => family(`f${i}`, `Family ${i}`));
      coordinator.fetchGame.mockReturnValue(of(fetchedGame(many)));

      let running = 0;
      let most = 0;
      coordinator.fetchFamilyGames.mockImplementation(({ familyExternalId }: { familyExternalId: string }) =>
        defer(() => {
          running += 1;
          most = Math.max(most, running);
          // Later families answer sooner, so the answer's order is put back.
          const wait = 100 - Number(familyExternalId.slice(1)) * 10;

          return timer(wait).pipe(
            map(() => done(Number(familyExternalId.slice(1)))),
            finalize(() => (running -= 1)),
          );
        }),
      );

      const response = await firstValueFrom(service.fetchFamilies(byGame()));

      expect(most).toBe(4);
      expect(response.families.map((entry) => [entry.family.externalId, entry.total])).toEqual(
        many.map(({ externalId }, i) => [externalId, i]),
      );
    });

    describe('at the 15-second deadline', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      /** A stream that sends `frames` after `ms` milliseconds, then completes. */
      const after = <T>(ms: number, ...frames: T[]): Observable<T> => timer(ms).pipe(mergeMap(() => from(frames)));

      it('answers a family still being listed as unavailable, keeping its rows, and one that finished as it was', async () => {
        coordinator.fetchGame.mockReturnValue(of(fetchedGame([catanSeries, catanUniverse])));
        coordinator.fetchFamilyGames.mockImplementation(({ familyExternalId }: { familyExternalId: string }) =>
          familyExternalId === '3' ? of(row('3972'), done(37)) : concat(of(row('110308')), NEVER),
        );

        const response$ = firstValueFrom(service.fetchFamilies(byGame()));
        await jest.advanceTimersByTimeAsync(15_000);
        const response = await response$;

        expect(response.families).toEqual([
          expect.objectContaining({ family: expect.objectContaining({ externalId: '3' }), total: 37 }),
          {
            family: expect.objectContaining({ externalId: '3-u' }),
            resultsBySource: { bgg: [expect.objectContaining({ externalId: '110308' })] },
            unavailableSources: ['bgg'],
          },
        ]);
        expect(response).not.toHaveProperty('unavailableSources');
      });

      // The deadline reached while the game is still being read must not
      // look like a game with no families (#1450).
      it('answers no families, with the DataGateway unavailable, when the game is still being read', async () => {
        coordinator.fetchGame.mockReturnValue(NEVER);

        const response$ = firstValueFrom(service.fetchFamilies(byGame()));
        await jest.advanceTimersByTimeAsync(15_000);

        expect(await response$).toEqual({
          correlationId: expect.any(String),
          families: [],
          unavailableSources: ['bgg'],
        });
        expect(coordinator.fetchFamilyGames).not.toHaveBeenCalled();
      });

      // One deadline over the whole answer: reading the game counts against it.
      it('answers at 15 s, not 20 s, when the game takes 10 s and its family 10 s more', async () => {
        coordinator.fetchGame.mockReturnValue(after(10_000, fetchedGame([catanSeries])));
        coordinator.fetchFamilyGames.mockReturnValue(after(10_000, row('3972'), done(37)));

        let response: FamiliesResponseDto | undefined;
        const response$ = firstValueFrom(service.fetchFamilies(byGame())).then((answer) => (response = answer));

        await jest.advanceTimersByTimeAsync(15_000);

        expect(response).toEqual({
          correlationId: expect.any(String),
          families: [
            {
              family: { externalId: '3', name: 'Catan', kind: FamilyType.Series },
              resultsBySource: {},
              unavailableSources: ['bgg'],
            },
          ],
        });
        await response$;
      });

      it('doesn’t ask for a family whose turn comes after the deadline, and answers it unavailable', async () => {
        const many = Array.from({ length: 5 }, (_, i) => family(`f${i}`, `Family ${i}`));
        coordinator.fetchGame.mockReturnValue(of(fetchedGame(many)));
        coordinator.fetchFamilyGames.mockReturnValue(NEVER);

        const response$ = firstValueFrom(service.fetchFamilies(byGame()));
        await jest.advanceTimersByTimeAsync(15_000);
        const response = await response$;

        expect(coordinator.fetchFamilyGames).toHaveBeenCalledTimes(4);
        expect(response.families).toHaveLength(5);
        expect(response.families.every((entry) => entry.unavailableSources?.includes('bgg'))).toBe(true);
      });
    });
  });

  // A search asks in the language the request names, else in the acting
  // user's preferred language, else in none (#39).
  describe('the search language', () => {
    /** Each way of asking the DataGateways, and every language the coordinator was sent. */
    const operations: {
      ask: (searchLanguage?: string) => Observable<unknown>;
      name: string;
      sent: () => unknown[];
    }[] = [
      {
        name: 'search',
        ask: (searchLanguage) => service.search(plainToInstance(SearchQueryDto, { query: 'brass', searchLanguage })),
        sent: () => languagesOf(coordinator.searchGames),
      },
      {
        name: 'fetchExpansions',
        ask: (searchLanguage) =>
          service.fetchExpansions(
            plainToInstance(ExpansionsQueryDto, { gatewayId: 'bgg', externalId: '13', searchLanguage }),
          ),
        sent: () => languagesOf(coordinator.fetchExpansions),
      },
      {
        name: 'fetchFamilies',
        ask: (searchLanguage) =>
          service.fetchFamilies(
            plainToInstance(FamiliesQueryDto, { gatewayId: 'bgg', familyExternalId: '3', searchLanguage }),
          ),
        sent: () => languagesOf(coordinator.fetchFamilyGames),
      },
    ];

    // Compared with `toStrictEqual` where none is sent: `toEqual` takes a
    // coordinator never asked, `[]`, for one asked in no language, `[undefined]`.
    const languagesOf = (call: jest.Mock): unknown[] => call.mock.calls.map(([request]) => request.searchLanguage);

    beforeEach(() => {
      const done = { correlationId: 'c1', gatewayId: 'bgg', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE };
      coordinator.searchGames.mockReturnValue(of(done));
      coordinator.fetchExpansions.mockReturnValue(of(done));
      coordinator.fetchFamilyGames.mockReturnValue(of(done));
    });

    describe.each(operations)('on $name', ({ ask, sent }) => {
      it("asks in the user's preferred language when the request names none (#39)", async () => {
        storedLanguage.mockResolvedValue('de');

        await firstValueFrom(ask());

        expect(storedLanguage).toHaveBeenCalledWith(MOCK_ACTING_USER_ID);
        expect(sent()).toEqual(['de']);
      });

      it('counts a blank language as none named, so the default applies (#39)', async () => {
        storedLanguage.mockResolvedValue('de');

        await firstValueFrom(ask(' '));

        expect(sent()).toEqual(['de']);
      });

      it('asks in the language the request names, in canonical form, without reading the stored one', async () => {
        storedLanguage.mockResolvedValue('de');

        await firstValueFrom(ask('PT-br'));

        expect(sent()).toEqual(['pt-BR']);
        expect(storedLanguage).not.toHaveBeenCalled();
      });

      it('asks in no language when the user prefers none', async () => {
        await firstValueFrom(ask());

        expect(sent()).toStrictEqual([undefined]);
      });

      // Not every actor that may ask the DataGateways has a user behind it.
      it('asks in no language for an actor with no user (#39)', async () => {
        getActor.mockReturnValue({ kind: 'system', reason: 'a-job' });
        abilityService.getActingUserId.mockImplementation(userlessActor);

        // Of a search, the local half needs a user, so it's left out here.
        await firstValueFrom(
          ask === operations[0].ask
            ? service.search(plainToInstance(SearchQueryDto, { query: 'brass', includeLocal: false }))
            : ask(),
        );

        expect(sent()).toStrictEqual([undefined]);
        expect(storedLanguage).not.toHaveBeenCalled();
      });

      it('refuses an actor who may not ask the DataGateways before judging the language (#39)', () => {
        abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(false)] as never);

        expect(() => ask('english')).toThrow(ForbiddenException);
        expect(sent()).toEqual([]);
      });

      it('refuses what is no language tag at once, asking nothing', () => {
        let refusal: unknown;
        try {
          ask('english');
        } catch (error) {
          refusal = error;
        }

        expect(refusal).toBeInstanceOf(CodedHttpException);
        expect((refusal as CodedHttpException).code).toBe(SEARCH_LANGUAGE_INVALID);
        expect(sent()).toEqual([]);
        expect(storedLanguage).not.toHaveBeenCalled();
      });
    });

    it('counts a null language in a search as none named (#39)', async () => {
      storedLanguage.mockResolvedValue('de');

      await firstValueFrom(service.search(plainToInstance(SearchQueryDto, { query: 'brass', searchLanguage: null })));

      expect(languagesOf(coordinator.searchGames)).toEqual(['de']);
    });

    it('reads no preferred language for a search of the game catalog alone, and still refuses a bad one', async () => {
      await firstValueFrom(service.search(localOnly()));

      expect(storedLanguage).not.toHaveBeenCalled();
      expect(() => service.search(localOnly({ searchLanguage: 'english' }))).toThrow(CodedHttpException);
    });

    it('asks each DataGateway link of a game in one language, read once (#39)', async () => {
      storedLanguage.mockResolvedValue('de');
      gameService.readDataGatewayLinks.mockResolvedValue([
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'igdb', externalId: '740' },
      ]);

      await firstValueFrom(service.fetchExpansions(plainToInstance(ExpansionsQueryDto, { gameId: 'game-1' })));

      expect(languagesOf(coordinator.fetchExpansions)).toEqual(['de', 'de']);
      expect(storedLanguage).toHaveBeenCalledTimes(1);
    });

    it('reads a game and lists each of its families in one language, read once (#39)', async () => {
      storedLanguage.mockResolvedValue('de');
      const families = ['3', '4'].map((externalId) => ({ externalId, kind: proto.FamilyKind.FAMILY_KIND_SERIES }));
      coordinator.fetchGame.mockReturnValue(
        of({ gatewayId: 'bgg', status: proto.ResultStatus.RESULT_STATUS_RESULT, game: { externalId: '13', families } }),
      );

      await firstValueFrom(
        service.fetchFamilies(plainToInstance(FamiliesQueryDto, { gatewayId: 'bgg', externalId: '13' })),
      );

      expect(languagesOf(coordinator.fetchGame)).toEqual(['de']);
      expect(languagesOf(coordinator.fetchFamilyGames)).toEqual(['de', 'de']);
      expect(storedLanguage).toHaveBeenCalledTimes(1);
    });

    // The 15 seconds are the client's whole wait, so a database that hangs
    // while the preferred language is read can't stretch them (#39).
    describe('when the preferred language is still being read at the 15-second deadline', () => {
      beforeEach(() => {
        jest.useFakeTimers();
        storedLanguage.mockReturnValue(new Promise(() => undefined));
      });
      afterEach(() => jest.useRealTimers());

      const atTheDeadline = async <T>(answer$: Observable<T>): Promise<T> => {
        const answer = firstValueFrom(answer$);
        await jest.advanceTimersByTimeAsync(15_000);

        return answer;
      };

      it('answers a search with the results of the game catalog alone, and lists the coordinator as failed', async () => {
        await expect(
          atTheDeadline(service.search(plainToInstance(SearchQueryDto, { query: 'brass' }))),
        ).resolves.toMatchObject({
          resultsBySource: {},
          errors: { coordinator: { message: t('errors.game_search.external_failed') } },
        });
        expect(coordinator.searchGames).not.toHaveBeenCalled();
      });

      it('answers an expansion list with the DataGateway unavailable', async () => {
        const query = plainToInstance(ExpansionsQueryDto, { gatewayId: 'bgg', externalId: '13' });

        await expect(atTheDeadline(service.fetchExpansions(query))).resolves.toMatchObject({
          unavailableSources: ['bgg'],
        });
        expect(coordinator.fetchExpansions).not.toHaveBeenCalled();
      });

      it('answers a game’s families, or a family, with the DataGateway unavailable', async () => {
        const ofAGame = plainToInstance(FamiliesQueryDto, { gatewayId: 'bgg', externalId: '13' });
        const oneFamily = plainToInstance(FamiliesQueryDto, { gatewayId: 'bgg', familyExternalId: '3' });

        await expect(atTheDeadline(service.fetchFamilies(ofAGame))).resolves.toMatchObject({
          families: [],
          unavailableSources: ['bgg'],
        });
        await expect(atTheDeadline(service.fetchFamilies(oneFamily))).resolves.toMatchObject({
          families: [{ unavailableSources: ['bgg'] }],
        });
        expect(coordinator.fetchGame).not.toHaveBeenCalled();
        expect(coordinator.fetchFamilyGames).not.toHaveBeenCalled();
      });
    });
  });

  // #869: the coordinator answers a DataGateway that can't apply a player-count
  // or play-time range with one UNFILTERABLE frame, in place of asking it.
  // Without a note of it, every such DataGateway would read as "no results".
  describe('search (REST): DataGateways a search filter skipped', () => {
    const frame = (gatewayId: string, status: proto.ResultStatus): proto.SearchGameResult => ({
      correlationId: 'c1',
      gatewayId,
      status,
    });

    const externalOnly = () =>
      plainToInstance(SearchQueryDto, { query: 'brass', includeLocal: false, playerCountMin: 5 });

    it('lists a DataGateway answering UNFILTERABLE in unfilterableSources (#869)', async () => {
      coordinator.searchGames.mockReturnValue(of(frame('bgg', proto.ResultStatus.RESULT_STATUS_UNFILTERABLE)));

      const response = await firstValueFrom(service.search(externalOnly()));

      expect(response.unfilterableSources).toEqual(['bgg']);
      expect(response.resultsBySource).not.toHaveProperty('bgg');
    });

    it('keeps a skipped DataGateway apart from the unavailable, and omits the list when none was skipped (#869)', async () => {
      coordinator.searchGames.mockReturnValue(
        of(
          frame('bgg', proto.ResultStatus.RESULT_STATUS_UNFILTERABLE),
          frame('igdb', proto.ResultStatus.RESULT_STATUS_UNAVAILABLE),
          frame('igdb', proto.ResultStatus.RESULT_STATUS_SOURCE_DONE),
        ),
      );

      const mixed = await firstValueFrom(service.search(externalOnly()));

      expect(mixed.unfilterableSources).toEqual(['bgg']);
      expect(mixed.unavailableSources).toEqual(['igdb']);

      coordinator.searchGames.mockReturnValue(of(frame('bgg', proto.ResultStatus.RESULT_STATUS_SOURCE_DONE)));

      const unskipped = await firstValueFrom(service.search(externalOnly()));

      expect(unskipped).not.toHaveProperty('unfilterableSources');
    });
  });

  // #869: a DataGateway's result carries play time in minutes, as the proto
  // sends it, and leaves out a time the DataGateway didn't send.
  describe('mapProtoGame', () => {
    const resultWith = (game: Partial<proto.GameSearchData>): proto.SearchGameResult => ({
      correlationId: 'c1',
      gatewayId: 'gw-1',
      status: proto.ResultStatus.RESULT_STATUS_RESULT,
      game: {
        externalId: 'ext-1',
        title: 'Brass',
        contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
        gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
        availablePlatforms: [],
        availableReleases: [],
        baseGameExternalIds: [],
        crossReferences: [],
        ...game,
      },
    });

    it('carries the play time a DataGateway sends, in minutes', () => {
      expect(service.mapProtoGame(resultWith({ minPlaytime: 60, maxPlaytime: 120 }))).toMatchObject({
        minPlayTime: 60,
        maxPlayTime: 120,
      });

      const minimumOnly = service.mapProtoGame(resultWith({ minPlaytime: 45 }));

      expect(minimumOnly.minPlayTime).toBe(45);
      expect(minimumOnly.maxPlayTime).toBeUndefined();
    });

    // #862: the coordinator sends each summary as Markdown (#714), and the
    // mapping used to drop it, so neither REST nor the WebSocket carried one.
    it.each([
      ['its stored form', proto.GameType.GAME_TYPE_VIDEO_GAME, GameType.VideoGame],
      ['null when unspecified', proto.GameType.GAME_TYPE_UNSPECIFIED, null],
      ['null for a value this server predates', 99 as unknown as proto.GameType, null],
    ])('carries a DataGateway result’s game type as %s (#1568)', (_label, sent, expected) => {
      expect(service.mapProtoGame(resultWith({ gameType: sent })).gameType).toBe(expected);
    });

    it('carries a DataGateway result’s Markdown summary', () => {
      expect(service.mapProtoGame(resultWith({ summary: '**Trade** and build' })).summary).toBe('**Trade** and build');
    });

    it('leaves summary out when the DataGateway sent none', () => {
      expect(service.mapProtoGame(resultWith({})).summary).toBeUndefined();
    });
  });

  describe('search (REST): a DataGateway result’s summary (#862)', () => {
    it('carries the summary in resultsBySource', async () => {
      const frames: proto.SearchGameResult[] = [
        {
          correlationId: 'c1',
          gatewayId: 'bgg',
          status: proto.ResultStatus.RESULT_STATUS_RESULT,
          game: {
            externalId: '13',
            title: 'Catan',
            contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
            gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
            availablePlatforms: [],
            availableReleases: [],
            baseGameExternalIds: [],
            crossReferences: [],
            summary: '**Trade** and build',
          },
        },
        { correlationId: 'c1', gatewayId: 'bgg', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
      ];
      coordinator.searchGames.mockReturnValue(of(...frames));

      const response = await firstValueFrom(
        service.search(plainToInstance(SearchQueryDto, { query: 'catan', includeLocal: false })),
      );

      expect(response.resultsBySource['bgg'][0].summary).toBe('**Trade** and build');
    });
  });
});
