import { Action, GameType, PlatformType, ProductGameRole, ProductKind, ResourceType } from '@bge/database';
import { gameListScope } from '@bge/game';
import { t } from '@bge/i18n';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import { productListScope } from '@bge/product';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb, MOCK_ACTING_USER_ID } from '@bge/testing';
import { ForbiddenException, Logger } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import { LocalProductSearchService } from './local-product-search.service';
import type { LocalProductSearchQuery } from './product-search-filter';

const PRODUCT_READ = { id: 'sentinel-product-read' };
const GAME_READ = { id: 'sentinel-game-read' };

/** The list scope of the acting user, clipped by their product ceiling. */
const COMPOSED = { ...productListScope(MOCK_ACTING_USER_ID), AND: [PRODUCT_READ] };

const TITLE_DICE = { parentId: null, title: { contains: 'dice', mode: 'insensitive' } };

const DEFAULT_GAME_TYPES = [GameType.TabletopRolePlayingGame, GameType.TradingCardGame];

const query = (overrides: Partial<LocalProductSearchQuery> = {}): LocalProductSearchQuery => ({
  query: 'dice',
  offset: 0,
  pageSize: 20,
  excludedGameTypes: [],
  ...overrides,
});

const userlessActor = () => {
  throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
};

/** A product row as the search's select reads it. */
const productRow = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  title: `Dice ${id}`,
  subtitle: null,
  kind: ProductKind.Accessory,
  gameType: null,
  publishYear: null,
  thumbnail: null,
  averageRating: null,
  platform: null,
  sources: [],
  gameLinks: [],
  ...overrides,
});

interface GameFixture {
  deletedAt: Date | null;
  id: string;
  title: string;
}

describe('LocalProductSearchService', () => {
  let service: LocalProductSearchService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let compose: jest.SpyInstance;
  let gameReadConditions: unknown[];

  beforeEach(async () => {
    gameReadConditions = [GAME_READ];
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockImplementation((resource) =>
      resource === ResourceType.Game ? gameReadConditions : [PRODUCT_READ],
    );

    const ctx = await createTestingModuleWithDb({
      providers: [LocalProductSearchService, ScopeComposer, { provide: AbilityService, useValue: abilityService }],
    });

    db = ctx.db;
    service = ctx.module.get(LocalProductSearchService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');
    db.product.findMany.mockResolvedValue([]);
    db.game.findMany.mockResolvedValue([]);
  });

  afterEach(() => jest.clearAllMocks());

  /**
   * Answers `game.findMany` as the database and the CASL extension would: a
   * deny-all anywhere in the `where` matches nothing, and a `where` that asks
   * for live games leaves the deleted ones out.
   */
  const gamesInTheCatalog = (fixtures: GameFixture[]) => {
    db.game.findMany.mockImplementation((({ where }: { where: { deletedAt?: null; id: { in: string[] } } }) =>
      Promise.resolve(
        JSON.stringify(where).includes('"OR":[]')
          ? []
          : fixtures
              .filter(({ id }) => where.id.in.includes(id))
              .filter(({ deletedAt }) => where.deletedAt !== null || deletedAt === null)
              .sort((a, b) => a.title.localeCompare(b.title)),
      )) as never);
  };

  const search = (overrides: Partial<LocalProductSearchQuery> = {}) =>
    firstValueFrom(service.search(query(overrides), service.scope()));

  describe('scope', () => {
    it('asks the composer for the product list scope of the acting user, under Product read', () => {
      expect(service.scope()).toEqual(COMPOSED);
      expect(compose).toHaveBeenCalledWith(ResourceType.Product, Action.read, productListScope(MOCK_ACTING_USER_ID));
    });

    // Products can't be shared yet (#2038), and are otherwise found as games are.
    it('is the game list scope without its shared arm', () => {
      const products = productListScope(MOCK_ACTING_USER_ID);
      const games = gameListScope(MOCK_ACTING_USER_ID);

      expect(products.deletedAt).toBeNull();
      expect(products.OR).toEqual(games.OR?.slice(0, -1));
    });

    it('refuses an actor kind with no user behind it, synchronously', () => {
      abilityService.getActingUserId.mockImplementation(userlessActor);

      expect(() => service.scope()).toThrow(ForbiddenException);
      expect(compose).not.toHaveBeenCalled();
    });
  });

  describe('the query', () => {
    it('matches main products by title within the scope, ordered by title then id, one row past the page', async () => {
      await search({ pageSize: 10, offset: 30 });

      expect(db.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [COMPOSED, TITLE_DICE] },
          orderBy: [{ title: 'asc' }, { id: 'asc' }],
          take: 11,
          skip: 30,
        }),
      );
    });

    it('keeps unclassified products and leaves tabletop RPGs and trading card games out by default (#1570)', async () => {
      await search({ excludedGameTypes: undefined });

      expect(db.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [COMPOSED, TITLE_DICE, { OR: [{ gameType: null }, { gameType: { notIn: DEFAULT_GAME_TYPES } }] }],
          },
        }),
      );
    });

    it('narrows by game types, platform types and kinds', async () => {
      await search({
        gameTypes: [GameType.BoardGame],
        excludedGameTypes: [],
        platformTypes: [PlatformType.Tabletop],
        productKinds: [ProductKind.Book, ProductKind.Deck],
      });

      expect(db.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              COMPOSED,
              TITLE_DICE,
              { gameType: { in: [GameType.BoardGame] } },
              { platform: { is: { platformType: { in: [PlatformType.Tabletop] } } } },
              { kind: { in: [ProductKind.Book, ProductKind.Deck] } },
            ],
          },
        }),
      );
    });

    // An empty list narrows nothing: `in: []` or `OR: []` would answer nothing.
    it('leaves an axis whose list is empty or null unfiltered', async () => {
      await search({ gameTypes: [], excludedGameTypes: [], platformTypes: [], productKinds: null });

      expect(db.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { AND: [COMPOSED, TITLE_DICE] } }),
      );
    });

    it('narrows by publish year, leaving out unknown years unless asked for them', async () => {
      await search({ publishYearMin: 1990, publishYearMax: 2000 });
      await search({ publishYearMax: 2000, publishYearIncludeUnknown: true });

      expect(db.product.findMany).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          where: { AND: [COMPOSED, TITLE_DICE, { publishYear: { gte: 1990, lte: 2000 } }] },
        }),
      );
      expect(db.product.findMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: { AND: [COMPOSED, TITLE_DICE, { OR: [{ publishYear: { lte: 2000 } }, { publishYear: null }] }] },
        }),
      );
    });

    // An Admin can follow the log while the server runs (#876).
    it('leaves the search text out of its log line', async () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

      try {
        await search({ query: 'sekret-search', pageSize: 10, offset: 5 });

        expect(debug).toHaveBeenCalledWith('Performing local product search with limit=10 and offset=5');
        expect(JSON.stringify(debug.mock.calls)).not.toContain('sekret-search');
      } finally {
        debug.mockRestore();
      }
    });

    it('fails when the read fails, for its caller to answer', async () => {
      db.product.findMany.mockRejectedValue(new Error('connection lost'));

      await expect(search()).rejects.toThrow('connection lost');
    });
  });

  describe('hasMore', () => {
    const rows = (count: number) => Array.from({ length: count }, (_, index) => productRow(`p${index}`));

    it.each([
      ['fewer than the page size', 2, 2, false],
      ['exactly the page size', 3, 3, false],
      ['one past the page size', 4, 3, true],
    ])('is right when the read answers %s rows', async (_label, answered, sent, more) => {
      db.product.findMany.mockResolvedValue(rows(answered) as never);

      const result = await search({ pageSize: 3 });

      expect(result.products).toHaveLength(sent);
      expect(result.hasMore).toBe(more);
    });
  });

  describe('rows', () => {
    it('describe a product on this server, its id standing for the external id', async () => {
      db.product.findMany.mockResolvedValue([
        productRow('p1', {
          title: 'Brass Dice Tower',
          subtitle: 'Walnut',
          kind: ProductKind.Accessory,
          gameType: GameType.BoardGame,
          publishYear: 2001,
          thumbnail: 'https://img.example/t.png',
          averageRating: 7.5,
          platform: { id: 'plat-1', name: 'Tabletop', abbreviation: 'TT', platformType: PlatformType.Tabletop },
          sources: [{ sourceUrl: 'https://bgg.example/p1' }],
        }),
      ] as never);

      const { products } = await search();

      expect(products).toStrictEqual([
        {
          entity: 'product',
          externalId: 'p1',
          productId: 'p1',
          inSystem: true,
          title: 'Brass Dice Tower',
          subtitle: 'Walnut',
          kind: ProductKind.Accessory,
          gameType: GameType.BoardGame,
          platform: { externalId: 'plat-1', name: 'Tabletop', abbreviation: 'TT', platformType: 'Tabletop' },
          yearPublished: 2001,
          thumbnailUrl: 'https://img.example/t.png',
          sourceUrl: 'https://bgg.example/p1',
          averageRating: 7.5,
          games: [],
        },
      ]);
    });

    it('leaves out what a product does not have', async () => {
      db.product.findMany.mockResolvedValue([
        productRow('p1', { thumbnail: '', sources: [{ sourceUrl: null }] }),
      ] as never);

      const { products } = await search();

      expect(products).toStrictEqual([
        {
          entity: 'product',
          externalId: 'p1',
          productId: 'p1',
          inSystem: true,
          title: 'Dice p1',
          kind: ProductKind.Accessory,
          gameType: null,
          games: [],
        },
      ]);
    });

    it('reads one source URL, as a game does', async () => {
      await search();

      expect(db.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ sources: { select: { sourceUrl: true }, take: 1 } }),
        }),
      );
    });
  });

  describe('linked games', () => {
    const linked = (gameId: string, role: ProductGameRole = ProductGameRole.Plays) => ({ gameId, role });

    beforeEach(() => {
      db.product.findMany.mockResolvedValue([
        productRow('p1', { gameLinks: [linked('g-z'), linked('g-a', ProductGameRole.Supports)] }),
        productRow('p2', { gameLinks: [linked('g-a', ProductGameRole.Adds)] }),
      ] as never);
    });

    it('are read once for the whole page, under Game read, and listed by title with their roles', async () => {
      gamesInTheCatalog([
        { id: 'g-z', title: 'Zulu', deletedAt: null },
        { id: 'g-a', title: 'Alpha', deletedAt: null },
      ]);

      const { products } = await search();

      expect(db.game.findMany).toHaveBeenCalledTimes(1);
      expect(db.game.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['g-z', 'g-a'] }, deletedAt: null, AND: [GAME_READ] },
        select: { id: true, title: true },
        orderBy: [{ title: 'asc' }, { id: 'asc' }],
      });
      expect(compose).toHaveBeenCalledWith(ResourceType.Game, Action.read, {
        id: { in: ['g-z', 'g-a'] },
        deletedAt: null,
      });
      expect(products.map(({ games }) => games)).toEqual([
        [
          { gameId: 'g-a', title: 'Alpha', role: ProductGameRole.Supports },
          { gameId: 'g-z', title: 'Zulu', role: ProductGameRole.Plays },
        ],
        [{ gameId: 'g-a', title: 'Alpha', role: ProductGameRole.Adds }],
      ]);
    });

    // A deny-all in a relation filter is dropped, so the games are a read of
    // their own, and an actor with no Game read sees none.
    it('are none for an actor with no Game read, while the products are still found', async () => {
      gameReadConditions = [{ OR: [] }];
      gamesInTheCatalog([
        { id: 'g-z', title: 'Zulu', deletedAt: null },
        { id: 'g-a', title: 'Alpha', deletedAt: null },
      ]);

      const { products } = await search();

      expect(products).toHaveLength(2);
      expect(products.map(({ games }) => games)).toEqual([[], []]);
    });

    it('leave a soft-deleted game out', async () => {
      gamesInTheCatalog([
        { id: 'g-z', title: 'Zulu', deletedAt: new Date() },
        { id: 'g-a', title: 'Alpha', deletedAt: null },
      ]);

      const { products } = await search();

      expect(products[0]?.games).toEqual([{ gameId: 'g-a', title: 'Alpha', role: ProductGameRole.Supports }]);
    });

    it('are not read when no product on the page links to a game', async () => {
      db.product.findMany.mockResolvedValue([productRow('p1')] as never);

      await search();

      expect(db.game.findMany).not.toHaveBeenCalled();
    });

    // The links of the row past the page say whether there's more, and no more.
    it('are read for the rows sent only', async () => {
      db.product.findMany.mockResolvedValue([
        productRow('p1', { gameLinks: [linked('g-1')] }),
        productRow('p2', { gameLinks: [linked('g-2')] }),
      ] as never);

      await search({ pageSize: 1 });

      expect(db.game.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: { in: ['g-1'] } }) }),
      );
    });
  });

  it('reads only what it returns', async () => {
    await search();

    expect(db.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: {
          id: true,
          title: true,
          subtitle: true,
          kind: true,
          gameType: true,
          publishYear: true,
          thumbnail: true,
          averageRating: true,
          platform: { select: { id: true, name: true, abbreviation: true, platformType: true } },
          sources: { select: { sourceUrl: true }, take: 1 },
          gameLinks: { select: { gameId: true, role: true } },
        },
      }),
    );
  });
});
