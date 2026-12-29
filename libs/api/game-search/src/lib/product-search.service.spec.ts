import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { GatewayCoordinatorClientService } from '@bge/coordinator';
import { Action, GameType, ProductGameRole, ProductKind, ResourceType, SHOWABLE_PRODUCT } from '@bge/database';
import { GameService } from '@bge/game';
import { CodedHttpException, LocaleResolutionService, SEARCH_LANGUAGE_INVALID, t } from '@bge/i18n';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb, MOCK_ACTING_USER_ID } from '@bge/testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { BadRequestException, ForbiddenException, Logger, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import type { Observable } from 'rxjs';
import { concat, firstValueFrom, from, NEVER, of, throwError } from 'rxjs';
import { ProductSearchQueryDto } from './dto/product-search-query.dto';
import type { ProductSearchResponseDto } from './dto/product-search-response.dto';
import { ProductsForGameQueryDto } from './dto/products-for-game-query.dto';
import { GameSearchService } from './game-search.service';
import { LocalProductSearchService } from './local-product-search.service';
import { ProductSearchService } from './product-search.service';

const PRODUCT_READ = { id: 'sentinel-product-read' };
const GAME_READ = { id: 'sentinel-game-read' };

const {
  RESULT_STATUS_RESULT: RESULT,
  RESULT_STATUS_SOURCE_DONE: SOURCE_DONE,
  RESULT_STATUS_ERROR: ERROR,
  RESULT_STATUS_RATE_LIMITED: RATE_LIMITED,
  RESULT_STATUS_UNAVAILABLE: UNAVAILABLE,
} = proto.ResultStatus;

const TTRPG = proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME;
const TCG = proto.GameType.GAME_TYPE_TRADING_CARD_GAME;

/** One primed ability that answers whether its actor may ask the DataGateways (#1076). */
const abilityThatMayAskDataGateways = (may: boolean) => ({
  can: jest.fn(
    (action: Action, subject: unknown) => may && action === Action.read && subject === ResourceType.DataGatewaySearch,
  ),
});

const product = (externalId: string, overrides: Partial<proto.ProductSearchData> = {}): proto.ProductSearchData => ({
  externalId,
  title: `Product ${externalId}`,
  kind: proto.ProductKind.PRODUCT_KIND_ACCESSORY,
  gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
  gameLinks: [],
  versions: [],
  ...overrides,
});

const row = (
  gatewayId: string,
  externalId: string,
  overrides: Partial<proto.ProductSearchData> = {},
): proto.SearchProductResult => ({
  correlationId: 'c1',
  gatewayId,
  status: RESULT,
  product: product(externalId, overrides),
});

const done = (gatewayId: string, hasMore: boolean, total?: number): proto.SearchProductResult => ({
  correlationId: 'c1',
  gatewayId,
  status: SOURCE_DONE,
  hasMore,
  ...(total !== undefined && { total }),
});

const failure = (gatewayId: string, status: proto.ResultStatus, message?: string): proto.SearchProductResult => ({
  correlationId: 'c1',
  gatewayId,
  status,
  message,
});

const searchDto = (fields: Record<string, unknown> = {}): ProductSearchQueryDto =>
  plainToInstance(ProductSearchQueryDto, { query: 'dice', ...fields });

const externalOnly = (fields: Record<string, unknown> = {}) => searchDto({ includeLocal: false, ...fields });

const forGameDto = (fields: Record<string, unknown>): ProductsForGameQueryDto =>
  plainToInstance(ProductsForGameQueryDto, fields);

const byExternalId = (fields: Record<string, unknown> = {}) =>
  forGameDto({ gatewayId: 'bgg', externalId: '13', ...fields });

describe('ProductSearchService (#1574)', () => {
  let service: ProductSearchService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let coordinator: { fetchProductsForGame: jest.Mock; searchProducts: jest.Mock };
  let gameService: { readDataGatewayLinks: jest.Mock };

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockImplementation((resource) =>
      resource === ResourceType.Game ? [GAME_READ] : [PRODUCT_READ],
    );
    abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(true)] as never);
    coordinator = { searchProducts: jest.fn(), fetchProductsForGame: jest.fn() };
    gameService = { readDataGatewayLinks: jest.fn() };

    const ctx = await createTestingModuleWithDb({
      providers: [
        ProductSearchService,
        LocalProductSearchService,
        GameSearchService,
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: GatewayCoordinatorClientService, useValue: coordinator },
        { provide: GameService, useValue: gameService },
        {
          provide: AuditContextService,
          useValue: { getActor: (): Actor => ({ kind: 'user', userId: MOCK_ACTING_USER_ID }) },
        },
        { provide: LocaleResolutionService, useValue: { storedLanguage: jest.fn().mockResolvedValue('pt-BR') } },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(ProductSearchService);
    db.product.findMany.mockResolvedValue([]);
    db.productSource.findMany.mockResolvedValue([]);
    db.game.findMany.mockResolvedValue([]);
  });

  afterEach(() => jest.clearAllMocks());

  const answer = (frames: proto.SearchProductResult[]) => coordinator.searchProducts.mockReturnValue(from(frames));

  describe('the refusals', () => {
    const refusalOf = (call: () => unknown): unknown => {
      try {
        call();
      } catch (error: unknown) {
        return error;
      }

      return undefined;
    };

    const routes: [string, () => unknown][] = [
      ['search', () => service.search(searchDto())],
      ['a game’s products', () => service.forGame(byExternalId())],
    ];

    it.each(routes)('refuses %s for an actor who may not ask the DataGateways, before reading', (_route, call) => {
      abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(false)] as never);

      const refusal = refusalOf(call);

      expect(refusal).toBeInstanceOf(ForbiddenException);
      expect((refusal as ForbiddenException).getResponse()).toEqual(
        t('errors.game_search.products_data_gateways_forbidden'),
      );
      expect(coordinator.searchProducts).not.toHaveBeenCalled();
      expect(coordinator.fetchProductsForGame).not.toHaveBeenCalled();
      expect(db.product.findMany).not.toHaveBeenCalled();
    });

    it('still searches this server for an actor who may not ask the DataGateways', async () => {
      abilityService.getCurrentAbilities.mockReturnValue([abilityThatMayAskDataGateways(false)] as never);

      await firstValueFrom(service.search(searchDto({ includeExternal: false })));

      expect(db.product.findMany).toHaveBeenCalledTimes(1);
      expect(coordinator.searchProducts).not.toHaveBeenCalled();
    });

    const badLanguage: [string, () => unknown][] = [
      ['search', () => service.search(searchDto({ searchLanguage: 'not a tag' }))],
      ['a game’s products', () => service.forGame(byExternalId({ searchLanguage: 'not a tag' }))],
    ];

    it.each(badLanguage)('refuses a bad search language on %s', (_route, call) => {
      const refusal = refusalOf(call);

      expect(refusal).toBeInstanceOf(CodedHttpException);
      expect((refusal as CodedHttpException).getResponse()).toMatchObject({ code: SEARCH_LANGUAGE_INVALID });
    });

    it('refuses an actor kind with no user behind it rather than answering with no products', () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      expect(() => service.search(searchDto())).toThrow(ForbiddenException);
      expect(db.product.findMany).not.toHaveBeenCalled();
    });

    it.each([
      ['both ways', { gatewayId: 'bgg', externalId: '13', gameId: 'g1' }],
      ['neither way', {}],
      ['half a pair', { gatewayId: 'bgg' }],
    ])('refuses a game named %s', (_label, fields) => {
      const refusal = refusalOf(() => service.forGame(forGameDto(fields)));

      expect(refusal).toBeInstanceOf(BadRequestException);
      expect((refusal as BadRequestException).getResponse()).toEqual(
        t('errors.game_search.products_for_game_target_exactly_one'),
      );
      expect(coordinator.fetchProductsForGame).not.toHaveBeenCalled();
    });

    it('answers a game the actor may not read as reading it does', async () => {
      gameService.readDataGatewayLinks.mockRejectedValue(new NotFoundException());

      await expect(firstValueFrom(service.forGame(forGameDto({ gameId: 'g1' })))).rejects.toThrow(NotFoundException);
    });
  });

  describe('what the coordinator is asked', () => {
    beforeEach(() => {
      coordinator.searchProducts.mockReturnValue(of());
      coordinator.fetchProductsForGame.mockReturnValue(of(done('bgg', false)));
    });

    it('sends the default page size when limit is left out', async () => {
      await firstValueFrom(service.search(externalOnly()));
      await firstValueFrom(service.forGame(byExternalId()));

      expect(coordinator.searchProducts).toHaveBeenCalledWith(expect.objectContaining({ limit: 20, offset: 0 }));
      expect(coordinator.fetchProductsForGame).toHaveBeenCalledWith(expect.objectContaining({ limit: 20, offset: 0 }));
    });

    it('applies the default exclusion to search, and says so (#1570)', async () => {
      const { filter } = await firstValueFrom(service.search(externalOnly()));

      expect(coordinator.searchProducts.mock.calls[0][0].filter).toMatchObject({
        excludedGameTypes: [TTRPG, TCG],
        gameTypes: [],
      });
      expect(filter).toEqual({
        gameTypes: [],
        excludedGameTypes: [GameType.TabletopRolePlayingGame, GameType.TradingCardGame],
      });
    });

    it('sends the query, DataGateways, kinds, filters and the acting user’s language', async () => {
      await firstValueFrom(
        service.search(
          externalOnly({
            gatewayIds: 'bgg',
            productKinds: 'Book,Deck',
            platformTypes: 'Tabletop',
            publishYearMin: 1990,
            excludedGameTypes: '',
            limit: 5,
            offset: 10,
          }),
        ),
      );

      expect(coordinator.searchProducts).toHaveBeenCalledWith({
        correlationId: expect.any(String),
        query: 'dice',
        gatewayIds: ['bgg'],
        productKinds: [proto.ProductKind.PRODUCT_KIND_BOOK, proto.ProductKind.PRODUCT_KIND_DECK],
        searchLanguage: 'pt-BR',
        limit: 5,
        offset: 10,
        filter: {
          platformTypes: [proto.PlatformType.PLATFORM_TYPE_TABLETOP],
          contentTypes: [],
          gameTypes: [],
          excludedGameTypes: [],
          publishYear: { min: 1990 },
        },
      });
    });

    it('sends no DataGateways or kinds when the request names none', async () => {
      await firstValueFrom(service.search(externalOnly()));

      expect(coordinator.searchProducts).toHaveBeenCalledWith(
        expect.objectContaining({ gatewayIds: [], productKinds: [] }),
      );
    });

    // A game's products are all of them, tabletop RPG books included.
    it('sends no game type lists for a game’s products, only publish year and kinds', async () => {
      await firstValueFrom(service.forGame(byExternalId({ searchLanguage: 'en' })));
      await firstValueFrom(
        service.forGame(byExternalId({ publishYearMax: 2000, publishYearIncludeUnknown: true, productKinds: 'Book' })),
      );

      expect(coordinator.fetchProductsForGame).toHaveBeenNthCalledWith(1, {
        correlationId: expect.any(String),
        gatewayId: 'bgg',
        gameExternalId: '13',
        searchLanguage: 'en',
        limit: 20,
        offset: 0,
        productKinds: [],
        filter: undefined,
      });
      expect(coordinator.fetchProductsForGame).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          productKinds: [proto.ProductKind.PRODUCT_KIND_BOOK],
          filter: {
            platformTypes: [],
            contentTypes: [],
            gameTypes: [],
            excludedGameTypes: [],
            publishYear: { max: 2000, includeUnknown: true },
          },
        }),
      );
    });

    it('brings a tabletop RPG game’s products back with no filter parameters (#1574)', async () => {
      coordinator.fetchProductsForGame.mockReturnValue(of(row('bgg', '1', { gameType: TTRPG }), done('bgg', false)));

      const response = await firstValueFrom(service.forGame(byExternalId()));

      expect(response.resultsBySource['bgg']).toEqual([
        expect.objectContaining({ externalId: '1', gameType: GameType.TabletopRolePlayingGame }),
      ]);
      expect(response).not.toHaveProperty('filter');
    });

    it('asks each DataGateway link of a game on this server', async () => {
      gameService.readDataGatewayLinks.mockResolvedValue([
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'igdb', externalId: '740' },
      ]);

      await firstValueFrom(service.forGame(forGameDto({ gameId: 'g1' })));

      expect(gameService.readDataGatewayLinks).toHaveBeenCalledWith('g1');
      expect(coordinator.fetchProductsForGame.mock.calls.map(([request]) => request.gameExternalId)).toEqual([
        '13',
        '740',
      ]);
    });

    it('answers an empty result for a game with no DataGateway link, asking nothing', async () => {
      gameService.readDataGatewayLinks.mockResolvedValue([]);

      const response = await firstValueFrom(service.forGame(forGameDto({ gameId: 'g1' })));

      expect(response).toStrictEqual({ correlationId: expect.any(String), resultsBySource: {}, sources: {} });
      expect(coordinator.fetchProductsForGame).not.toHaveBeenCalled();
    });
  });

  describe('a DataGateway’s rows', () => {
    it('describe a product, with its links to games at that DataGateway', async () => {
      answer([
        row('bgg', '1', {
          title: 'Dice Tower',
          subtitle: 'Walnut',
          kind: proto.ProductKind.PRODUCT_KIND_ACCESSORY,
          gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
          platform: {
            externalId: '1',
            name: 'Tabletop',
            platformType: proto.PlatformType.PLATFORM_TYPE_TABLETOP,
          },
          yearPublished: 2001,
          thumbnailUrl: 'https://img.example/t.png',
          sourceUrl: 'https://bgg.example/1',
          averageRating: 7.5,
          summary: 'A tower',
          gameLinks: [
            { gameExternalId: '13', gameTitle: 'Catan', role: proto.ProductGameRole.PRODUCT_GAME_ROLE_SUPPORTS },
          ],
        }),
        done('bgg', false),
      ]);

      const response = await firstValueFrom(service.search(externalOnly()));

      expect(response.resultsBySource['bgg']).toStrictEqual([
        {
          entity: 'product',
          externalId: '1',
          title: 'Dice Tower',
          subtitle: 'Walnut',
          kind: ProductKind.Accessory,
          gameType: GameType.BoardGame,
          platform: { externalId: '1', name: 'Tabletop', platformType: 'Tabletop' },
          yearPublished: 2001,
          thumbnailUrl: 'https://img.example/t.png',
          sourceUrl: 'https://bgg.example/1',
          averageRating: 7.5,
          summary: 'A tower',
          inSystem: false,
          games: [{ externalId: '13', title: 'Catan', role: ProductGameRole.Supports }],
        },
      ]);
    });

    it('drops a link with an unspecified role, and reads an unspecified kind as Other', async () => {
      answer([
        row('bgg', '1', {
          kind: proto.ProductKind.PRODUCT_KIND_UNSPECIFIED,
          gameType: proto.GameType.GAME_TYPE_UNSPECIFIED,
          gameLinks: [
            { gameExternalId: '13', role: proto.ProductGameRole.PRODUCT_GAME_ROLE_UNSPECIFIED },
            { gameExternalId: '14', role: proto.ProductGameRole.PRODUCT_GAME_ROLE_ADDS },
          ],
        }),
        done('bgg', false),
      ]);

      const [result] = (await firstValueFrom(service.search(externalOnly()))).resultsBySource['bgg'] ?? [];

      expect(result?.kind).toBe(ProductKind.Other);
      expect(result?.gameType).toBeNull();
      expect(result?.games).toEqual([{ externalId: '14', role: ProductGameRole.Adds }]);
      expect(result).not.toHaveProperty('platform');
    });

    it('lists a page the server filtered to nothing with its hasMore', async () => {
      answer([done('bgg', true)]);

      const response = await firstValueFrom(service.search(externalOnly()));

      expect(response.resultsBySource).toEqual({});
      expect(response.sources).toEqual({ bgg: { hasMore: true } });
    });

    it('keeps the total of a list answered by one link', async () => {
      answer([row('bgg', '1'), done('bgg', true, 40), row('igdb', '2'), done('igdb', false, 0)]);

      const response = await firstValueFrom(service.search(externalOnly()));

      expect(response.sources).toStrictEqual({
        bgg: { hasMore: true, total: 40 },
        igdb: { hasMore: false, total: 0 },
      });
    });
  });

  describe('a DataGateway that could not answer', () => {
    it.each([
      ['rate limited', RATE_LIMITED, { rateLimitedSources: ['bgg'] }],
      ['unavailable', UNAVAILABLE, { unavailableSources: ['bgg'] }],
      ['failed', ERROR, { errors: { bgg: { message: t('errors.game_search.source_error') } } }],
    ])('is listed as %s with no sources entry, though its list ends and its rows stay', async (_l, status, listed) => {
      // The coordinator ends a partial list with SOURCE_DONE after the status.
      answer([row('bgg', '1'), failure('bgg', status, 'boom'), done('bgg', true), done('igdb', false)]);

      const response = await firstValueFrom(service.search(externalOnly()));

      expect(response).toMatchObject(listed);
      expect(response.sources).toStrictEqual({ igdb: { hasMore: false } });
      expect(response.resultsBySource['bgg']).toEqual([expect.objectContaining({ externalId: '1' })]);
    });

    it('sends only the status when a game’s products are refused with that frame alone', async () => {
      coordinator.fetchProductsForGame.mockReturnValue(of(failure('bgg', RATE_LIMITED)));

      const response = await firstValueFrom(service.forGame(byExternalId()));

      expect(response).toStrictEqual({
        correlationId: expect.any(String),
        resultsBySource: {},
        sources: {},
        rateLimitedSources: ['bgg'],
      });
    });

    // The text is the DataGateway's or gRPC's own, written for operators, and
    // can hold an address inside the server's network.
    it.each([
      ['a search', () => service.search(externalOnly())],
      ['a game’s products', () => service.forGame(byExternalId())],
    ])('never sends the text of a failure of %s', async (_label, ask) => {
      const frames = [
        failure('bgg', ERROR, '14 UNAVAILABLE: No connection established. Last error: connect ECONNREFUSED 10.0.3.7:1'),
      ];
      answer(frames);
      coordinator.fetchProductsForGame.mockReturnValue(from(frames));

      const response = await firstValueFrom(ask());

      expect(JSON.stringify(response)).not.toContain('10.0.3.7');
      expect(response.errors).toEqual({ bgg: { message: t('errors.game_search.source_error') } });
    });

    // With no DataGateway to name, silence would read as nothing found.
    it('lists the coordinator as failed for a request it refused, without its reason', async () => {
      answer([failure('', ERROR, 'limit must be a whole number')]);

      const response = await firstValueFrom(service.search(externalOnly()));

      expect(response.errors).toEqual({ coordinator: { message: t('errors.game_search.external_failed') } });
      expect(response.sources).toEqual({});
    });

    it('omits total across two links of one DataGateway, ORs hasMore and lists a row once', async () => {
      gameService.readDataGatewayLinks.mockResolvedValue([
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'bgg', externalId: '14' },
      ]);
      coordinator.fetchProductsForGame.mockImplementation(({ gameExternalId }: { gameExternalId: string }) =>
        from(
          gameExternalId === '13'
            ? [row('bgg', '1'), row('bgg', '2'), done('bgg', false, 2)]
            : [row('bgg', '2'), row('bgg', '3'), done('bgg', true, 40)],
        ),
      );

      const response = await firstValueFrom(service.forGame(forGameDto({ gameId: 'g1' })));

      expect(response.resultsBySource['bgg']?.map(({ externalId }) => externalId)).toEqual(['1', '2', '3']);
      expect(response.sources).toStrictEqual({ bgg: { hasMore: true } });
    });

    it.each([
      ['fails', () => of(failure('bgg', ERROR, 'boom'))],
      ['can’t be asked', () => throwError(() => new Error('sekret-text'))],
      ['ends with no final frame', () => of(row('bgg', '2'))],
    ])('sends no sources entry when one of two links %s', async (_label, second) => {
      gameService.readDataGatewayLinks.mockResolvedValue([
        { gatewayId: 'bgg', externalId: '13' },
        { gatewayId: 'bgg', externalId: '14' },
      ]);
      coordinator.fetchProductsForGame.mockImplementation(({ gameExternalId }: { gameExternalId: string }) =>
        gameExternalId === '13' ? of(row('bgg', '1'), done('bgg', false)) : second(),
      );

      const response = await firstValueFrom(service.forGame(forGameDto({ gameId: 'g1' })));

      expect(response.sources).toEqual({});
      expect(response.resultsBySource['bgg']?.[0]).toMatchObject({ externalId: '1' });
    });

    it('lists a game’s products as unavailable when the call fails', async () => {
      coordinator.fetchProductsForGame.mockReturnValue(throwError(() => new Error('down')));

      const response = await firstValueFrom(service.forGame(byExternalId()));

      expect(response.unavailableSources).toEqual(['bgg']);
      expect(response.sources).toEqual({});
    });

    // An Admin can follow the log while the server runs, and a DataGateway's
    // error text can quote the search (#876).
    it('logs a failed call by its name and code, never its message', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      try {
        const failed = Object.assign(new Error('no results for sekret-text'), { code: 14 });
        coordinator.searchProducts.mockReturnValue(
          concat(
            of(row('bgg', '1'), failure('igdb', ERROR, 'sekret-text')),
            throwError(() => failed),
          ),
        );

        const response = await firstValueFrom(service.search(externalOnly({ query: 'sekret-text' })));

        const logged = JSON.stringify([error.mock.calls, warn.mock.calls]);
        expect(logged).toContain('Error, code 14');
        expect(logged).not.toContain('sekret-text');
        // The rows the call sent are kept, and its list isn't whole.
        expect(response.unavailableSources).toEqual(['bgg']);
        expect(response.sources).toEqual({});
      } finally {
        error.mockRestore();
        warn.mockRestore();
      }
    });

    describe('at the 15-second deadline', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      it('lists a DataGateway with rows and no final frame as unavailable, keeping the rows', async () => {
        coordinator.searchProducts.mockReturnValue(concat(of(row('bgg', '1'), done('igdb', false)), NEVER));

        const response$ = firstValueFrom(service.search(externalOnly()));
        await jest.advanceTimersByTimeAsync(15_000);
        const response = await response$;

        expect(response.unavailableSources).toEqual(['bgg']);
        expect(response.resultsBySource['bgg']).toEqual([expect.objectContaining({ externalId: '1' })]);
        expect(response.sources).toEqual({ igdb: { hasMore: false } });
      });

      it('lists a game’s DataGateway that sent nothing by then as unavailable', async () => {
        coordinator.fetchProductsForGame.mockReturnValue(NEVER);

        const response$ = firstValueFrom(service.forGame(byExternalId()));
        await jest.advanceTimersByTimeAsync(15_000);

        expect(await response$).toEqual(expect.objectContaining({ unavailableSources: ['bgg'], sources: {} }));
      });

      it('lists the coordinator as failed when nothing came by then', async () => {
        coordinator.searchProducts.mockReturnValue(NEVER);

        const response$ = firstValueFrom(service.search(externalOnly()));
        await jest.advanceTimersByTimeAsync(15_000);

        expect((await response$).errors).toEqual({
          coordinator: { message: t('errors.game_search.external_failed') },
        });
      });

      // Only the coordinator knows which it asked, so one that sent nothing
      // can't be named. The answer must still say something is missing (#1574).
      it('lists the coordinator as failed when a search naming no DataGateway is cut short after some answered', async () => {
        coordinator.searchProducts.mockReturnValue(concat(of(row('igdb', '1'), done('igdb', false)), NEVER));

        const response$ = firstValueFrom(service.search(externalOnly()));
        await jest.advanceTimersByTimeAsync(15_000);
        const response = await response$;

        expect(response.errors).toEqual({ coordinator: { message: t('errors.game_search.external_failed') } });
        expect(response.sources).toEqual({ igdb: { hasMore: false } });
        expect(response.resultsBySource['igdb']).toHaveLength(1);
      });

      // Without an entry, a DataGateway that never answered would read as one
      // that found nothing.
      it('lists each DataGateway a search names that sent nothing by then as unavailable', async () => {
        coordinator.searchProducts.mockReturnValue(concat(of(done('igdb', false)), NEVER));

        const response$ = firstValueFrom(
          service.search(externalOnly({ gatewayIds: ['bgg', 'igdb', 'bgg', ' ', 'rpggeek'] })),
        );
        await jest.advanceTimersByTimeAsync(15_000);
        const response = await response$;

        expect(response.unavailableSources).toEqual(['bgg', 'rpggeek']);
        expect(response.sources).toStrictEqual({ igdb: { hasMore: false } });
        expect(response.resultsBySource).toEqual({});
      });
    });

    it('lists each DataGateway a search names as unavailable when the call fails outright', async () => {
      coordinator.searchProducts.mockReturnValue(throwError(() => new Error('down')));

      const response = await firstValueFrom(service.search(externalOnly({ gatewayIds: ['bgg', 'igdb'] })));

      expect(response.unavailableSources).toEqual(['bgg', 'igdb']);
      expect(response.sources).toEqual({});
    });

    // With none named, only the coordinator knows which were asked, so the
    // failure is its own.
    it('lists the coordinator as failed when the call fails for a search that names no DataGateway', async () => {
      coordinator.searchProducts.mockReturnValue(throwError(() => new Error('connect ECONNREFUSED 10.0.3.7:1')));

      const response = await firstValueFrom(service.search(externalOnly()));

      expect(response).not.toHaveProperty('unavailableSources');
      expect(response.sources).toEqual({});
      expect(response.errors).toEqual({ coordinator: { message: t('errors.game_search.external_failed') } });
    });

    it('lists no error for a search with no DataGateway to ask', async () => {
      answer([]);

      const response = await firstValueFrom(service.search(externalOnly()));

      expect(response).not.toHaveProperty('errors');
    });
  });

  describe('marking what is on this server', () => {
    /** Three products linked to DataGateway listings: one readable, one another's private one, one deleted. */
    const stored = [
      { id: 'p-live', readable: true, deletedAt: null },
      { id: 'p-private', readable: false, deletedAt: null },
      { id: 'p-deleted', readable: true, deletedAt: new Date() },
    ];

    beforeEach(() => {
      answer([row('bgg', 'live'), row('bgg', 'private'), row('bgg', 'deleted'), done('bgg', false)]);
      db.productSource.findMany.mockResolvedValue([
        { gatewayId: 'bgg', externalId: 'live', productId: 'p-live' },
        { gatewayId: 'bgg', externalId: 'private', productId: 'p-private' },
        { gatewayId: 'bgg', externalId: 'deleted', productId: 'p-deleted' },
      ] as never);
      // As the database answers it: the read conditions leave out another's
      // private product, and SHOWABLE_PRODUCT the deleted one.
      db.product.findMany.mockImplementation((({ where }: { where: { deletedAt?: null; id: { in: string[] } } }) =>
        Promise.resolve(
          stored
            .filter(({ id }) => where.id.in.includes(id))
            .filter(({ readable }) => readable || !JSON.stringify(where).includes(PRODUCT_READ.id))
            .filter(({ deletedAt }) => where.deletedAt !== null || deletedAt === null)
            .map(({ id }) => ({ id })),
        )) as never);
    });

    it('marks a readable product only', async () => {
      const response = await firstValueFrom(service.search(externalOnly()));

      expect(response.resultsBySource['bgg']?.map(({ inSystem, productId }) => ({ inSystem, productId }))).toEqual([
        { inSystem: true, productId: 'p-live' },
        { inSystem: false, productId: undefined },
        { inSystem: false, productId: undefined },
      ]);
      expect(response.resultsBySource['bgg']?.[1]).not.toHaveProperty('productId');
    });

    it('reads the sources once for the answer’s pairs, then the products under Product read', async () => {
      await firstValueFrom(service.search(externalOnly()));

      expect(db.productSource.findMany).toHaveBeenCalledTimes(1);
      expect(db.productSource.findMany).toHaveBeenCalledWith({
        where: { OR: [{ gatewayId: 'bgg', externalId: { in: ['live', 'private', 'deleted'] } }] },
        select: { gatewayId: true, externalId: true, productId: true },
      });
      expect(db.product.findMany).toHaveBeenCalledTimes(1);
      expect(db.product.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['p-live', 'p-private', 'p-deleted'] }, ...SHOWABLE_PRODUCT, AND: [PRODUCT_READ] },
        select: { id: true },
      });
    });

    it('asks each DataGateway’s pairs apart, so one’s external id marks only its own', async () => {
      answer([row('bgg', '1'), done('bgg', false), row('igdb', '1'), done('igdb', false)]);
      db.productSource.findMany.mockResolvedValue([
        { gatewayId: 'igdb', externalId: '1', productId: 'p-live' },
      ] as never);

      const response = await firstValueFrom(service.search(externalOnly()));

      expect(db.productSource.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [
              { gatewayId: 'bgg', externalId: { in: ['1'] } },
              { gatewayId: 'igdb', externalId: { in: ['1'] } },
            ],
          },
        }),
      );
      expect(response.resultsBySource['bgg']?.[0]?.inSystem).toBe(false);
      expect(response.resultsBySource['igdb']?.[0]?.productId).toBe('p-live');
    });

    it('reads nothing when the DataGateways sent no rows, or no source matches', async () => {
      answer([done('bgg', false)]);
      await firstValueFrom(service.search(externalOnly()));
      expect(db.productSource.findMany).not.toHaveBeenCalled();

      answer([row('bgg', '1'), done('bgg', false)]);
      db.productSource.findMany.mockResolvedValue([]);
      await firstValueFrom(service.search(externalOnly()));
      expect(db.product.findMany).not.toHaveBeenCalled();
    });
  });

  // The rows arrived, so a failed look at this server's products costs only
  // their marks, and the answer says those are missing.
  describe('when what is on this server can’t be read', () => {
    const LOCAL_FAILED = { local: { message: t('errors.game_search.local_failed') } };
    let error: jest.SpyInstance;

    beforeEach(() => {
      error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      db.productSource.findMany.mockResolvedValue([{ gatewayId: 'bgg', externalId: '1', productId: 'p1' }] as never);
    });
    afterEach(() => error.mockRestore());

    const routes: [string, () => Observable<ProductSearchResponseDto>][] = [
      ['a search', () => service.search(externalOnly({ query: 'sekret-text' }))],
      ['a game’s products', () => service.forGame(byExternalId())],
    ];
    const reads: [string, () => unknown][] = [
      ['links', () => db.productSource.findMany.mockRejectedValue(new Error('bad args: sekret-text'))],
      ['products', () => db.product.findMany.mockRejectedValue(new Error('bad args: sekret-text'))],
    ];

    it.each(routes.flatMap(([route, ask]) => reads.map(([read, fail]) => [route, read, ask, fail] as const)))(
      'keeps the rows of %s unmarked and lists local as failed when the %s can’t be read',
      async (_route, _read, ask, fail) => {
        const frames = [row('bgg', '1'), done('bgg', false)];
        answer(frames);
        coordinator.fetchProductsForGame.mockReturnValue(from(frames));
        fail();

        const response = await firstValueFrom(ask());

        expect(response.resultsBySource['bgg']).toEqual([
          expect.objectContaining({ externalId: '1', inSystem: false }),
        ]);
        expect(response.sources).toEqual({ bgg: { hasMore: false } });
        expect(response.errors).toEqual(LOCAL_FAILED);
        expect(error).toHaveBeenCalledWith('Marking the products on this server failed: Error');
        expect(JSON.stringify(error.mock.calls)).not.toContain('sekret-text');
      },
    );

    // A refusal is not a failed read, and must not come back as unmarked rows.
    it('surfaces a failure to build the scope', async () => {
      const unprimed = new Error('ability context not primed');
      abilityService.getCurrentResourceConditions.mockImplementation(() => {
        throw unprimed;
      });
      answer([row('bgg', '1'), done('bgg', false)]);

      await expect(firstValueFrom(service.search(externalOnly()))).rejects.toThrow(unprimed);
    });
  });

  describe('the local half', () => {
    const localProduct = {
      id: 'p1',
      title: 'Dice',
      subtitle: null,
      kind: ProductKind.Accessory,
      gameType: null,
      publishYear: null,
      thumbnail: null,
      averageRating: null,
      platform: null,
      sources: [],
      gameLinks: [],
    };

    it('lists this server’s products as local, with hasMore and no total', async () => {
      db.product.findMany.mockResolvedValue([localProduct] as never);
      answer([done('bgg', true, 40)]);

      const response = await firstValueFrom(service.search(searchDto()));

      expect(response.resultsBySource['local']).toEqual([expect.objectContaining({ productId: 'p1', inSystem: true })]);
      expect(response.sources).toStrictEqual({ local: { hasMore: false }, bgg: { hasMore: true, total: 40 } });
    });

    it('lists local as failed, with no rows and no sources entry, when its read fails', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      try {
        db.product.findMany.mockRejectedValue(new Error('bad args: sekret-text'));
        answer([done('bgg', false)]);

        const response = await firstValueFrom(service.search(searchDto({ query: 'sekret-text' })));

        expect(response.sources).toStrictEqual({ bgg: { hasMore: false } });
        expect(response.resultsBySource).toEqual({});
        expect(response.errors).toEqual({ local: { message: t('errors.game_search.local_failed') } });
        expect(error).toHaveBeenCalledWith('Local product search failed: Error');
        expect(JSON.stringify(error.mock.calls)).not.toContain('sekret-text');
      } finally {
        error.mockRestore();
      }
    });

    it('builds no scope when the local half is skipped', () => {
      service.search(externalOnly());

      expect(abilityService.getActingUserId).not.toHaveBeenCalled();
    });
  });
});
