import type { Prisma } from '@bge/database';
import { GameType, ProductGameRole, ProductKind, Reach, ResourceType } from '@bge/database';
import { addProductVersion } from '@bge/product';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * Product search over its routes (#1574). No coordinator runs here, so what
 * the DataGateways answer is covered by the unit specs, and these ask the
 * products on this server alone.
 */
describe('searching products over its routes (#1574)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const SEARCH_PATH = '/api/products/search';
  const FOR_GAME_PATH = '/api/products/search/for-game';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  /** A word in every title a test arranges, so its search finds only its own rows. */
  const marker = () => `zz${randomUUID().slice(0, 8)}`;

  const arrangeProduct = async (
    creator: AuthenticatedActor,
    data: Partial<Prisma.ProductUncheckedCreateInput> & { title: string },
  ) =>
    (
      await db.client.product.create({
        data: { kind: ProductKind.Accessory, createdById: creator.user.id, ...data },
        select: { id: true },
      })
    ).id;

  const arrangeGame = async (data: Partial<Prisma.GameUncheckedCreateInput> = {}) =>
    (await db.client.game.create({ data: { title: 'e2e game', ...data }, select: { id: true } })).id;

  const linkGame = (productId: string, gameId: string, role: ProductGameRole = ProductGameRole.Supports) =>
    db.client.productGame.create({ data: { productId, gameId, role } });

  const search = (caller: Caller, query: Record<string, string>) =>
    request(baseUrl).get(SEARCH_PATH).query(query).set(caller.headers);

  /** The products on this server a search finds, `includeExternal` off. */
  const found = async (caller: Caller, query: Record<string, string>) => {
    const { body } = await search(caller, { includeExternal: 'false', ...query }).expect(200);

    return (body.resultsBySource.local ?? []) as {
      games: { gameId: string; role: string; title: string }[];
      productId: string;
      title: string;
    }[];
  };

  const titlesFound = async (caller: Caller, query: Record<string, string>) =>
    (await found(caller, query)).map(({ title }) => title);

  describe('GET /products/search', () => {
    it('finds main products, leaving out tabletop RPGs and trading card games unless asked (#1570)', async () => {
      const [creator, other] = await Promise.all([actors.user(), actors.user()]);
      const word = marker();

      // Made as a user makes one by hand, with no game type.
      const { body: made } = await request(baseUrl)
        .post('/api/products')
        .set(creator.headers)
        .send({ title: `${word} a hand-made`, clientRequestId: randomUUID() })
        .expect(201);
      const boardGame = await arrangeProduct(creator, { title: `${word} b board`, gameType: GameType.BoardGame });
      await arrangeProduct(creator, { title: `${word} c rpg`, gameType: GameType.TabletopRolePlayingGame });
      await arrangeProduct(creator, { title: `${word} d tcg`, gameType: GameType.TradingCardGame });
      await arrangeProduct(other, { title: `${word} e private` });
      await db.client.$transaction((tx) => addProductVersion(tx, boardGame, { title: `${word} f version` }));

      const byDefault = await search(creator, { query: word, includeExternal: 'false' }).expect(200);

      expect(byDefault.body.resultsBySource.local.map(({ title }: { title: string }) => title)).toEqual([
        `${word} a hand-made`,
        `${word} b board`,
      ]);
      expect(byDefault.body.resultsBySource.local[0]).toMatchObject({
        entity: 'product',
        externalId: made.product.id,
        productId: made.product.id,
        inSystem: true,
        gameType: null,
        games: [],
      });
      expect(byDefault.body.sources).toEqual({ local: { hasMore: false } });
      expect(byDefault.body.filter).toEqual({
        gameTypes: [],
        excludedGameTypes: [GameType.TabletopRolePlayingGame, GameType.TradingCardGame],
      });

      await expect(titlesFound(creator, { query: word, excludedGameTypes: '' })).resolves.toEqual([
        `${word} a hand-made`,
        `${word} b board`,
        `${word} c rpg`,
        `${word} d tcg`,
      ]);
      // The private product is absent above, and is there for its creator.
      await expect(titlesFound(other, { query: word })).resolves.toEqual([`${word} e private`]);
    });

    it('pages by title, saying whether there is more', async () => {
      const creator = await actors.user();
      const word = marker();
      for (const suffix of ['c', 'a', 'b']) {
        await arrangeProduct(creator, { title: `${word} ${suffix}` });
      }

      const first = await search(creator, { query: word, includeExternal: 'false', limit: '2' }).expect(200);
      const last = await search(creator, { query: word, includeExternal: 'false', limit: '2', offset: '2' }).expect(
        200,
      );

      expect(first.body.resultsBySource.local.map(({ title }: { title: string }) => title)).toEqual([
        `${word} a`,
        `${word} b`,
      ]);
      expect(first.body.sources).toEqual({ local: { hasMore: true } });
      expect(last.body.resultsBySource.local.map(({ title }: { title: string }) => title)).toEqual([`${word} c`]);
      expect(last.body.sources).toEqual({ local: { hasMore: false } });
    });

    it('narrows by kind', async () => {
      const creator = await actors.user();
      const word = marker();
      await arrangeProduct(creator, { title: `${word} book`, kind: ProductKind.Book });
      await arrangeProduct(creator, { title: `${word} deck`, kind: ProductKind.Deck });

      await expect(titlesFound(creator, { query: word, productKinds: 'Book' })).resolves.toEqual([`${word} book`]);
    });

    it('lists the linked games the actor may read, and none to one with no Game read', async () => {
      const [creator, other] = await Promise.all([actors.user(), actors.user()]);
      const word = marker();
      const product = await arrangeProduct(creator, { title: `${word} tower` });
      const own = await arrangeGame({ title: 'e2e own', createdById: creator.user.id });
      const hidden = await arrangeGame({ title: 'e2e hidden', createdById: other.user.id, reach: Reach.Private });
      const deleted = await arrangeGame({ title: 'e2e deleted', createdById: creator.user.id, deletedAt: new Date() });
      await linkGame(product, own, ProductGameRole.Plays);
      await linkGame(product, hidden);
      await linkGame(product, deleted);
      // A key that may read products but holds no Game grant: its deny-all
      // must not be dropped from the games (#1574).
      const key = await mintApiKey(baseUrl, db.client, creator, {
        slugs: ['read:product'],
        resourceType: ResourceType.Product,
      });

      const [bySession] = await found(creator, { query: word });
      const [byKey] = await found(key, { query: word });

      expect(bySession?.games).toEqual([{ gameId: own, title: 'e2e own', role: ProductGameRole.Plays }]);
      expect(byKey).toMatchObject({ productId: product, games: [] });
    });

    it('answers an anonymous user with the Public products, and refuses to ask the DataGateways for them', async () => {
      const [creator, anonymous] = await Promise.all([actors.user(), actors.anonymous()]);
      const word = marker();
      await arrangeProduct(creator, { title: `${word} public`, reach: Reach.Public });
      await arrangeProduct(creator, { title: `${word} private` });

      await expect(titlesFound(anonymous, { query: word })).resolves.toEqual([`${word} public`]);
      // Asked for by default.
      await search(anonymous, { query: word }).expect(403);
      await request(baseUrl)
        .get(FOR_GAME_PATH)
        .query({ gatewayId: 'bgg', externalId: '13' })
        .set(anonymous.headers)
        .expect(403);
    });

    it.each([
      ['contentTypes', 'BaseGame'],
      ['playerCountMin', '2'],
      ['playTimeMax', '60'],
    ])('refuses %s, which narrows games only', async (parameter, value) => {
      const user = await actors.user();

      await search(user, { query: 'dice', includeExternal: 'false', [parameter]: value }).expect(400);
    });

    // With no coordinator to ask, the answer says so in the reader's words, and
    // still lists this server's products.
    it('lists the coordinator as failed, in text a reader can use, when it can’t be reached', async () => {
      const creator = await actors.user();
      const word = marker();
      await arrangeProduct(creator, { title: `${word} a` });

      const { body } = await search(creator, { query: word }).expect(200);

      expect(body.errors).toEqual({ coordinator: { message: 'External search failed' } });
      expect(body.resultsBySource.local).toEqual([expect.objectContaining({ title: `${word} a` })]);
    }, 30_000);

    it('refuses an empty query', async () => {
      const user = await actors.user();

      await search(user, { query: '', includeExternal: 'false' }).expect(400);
    });
  });

  describe('GET /products/search/for-game', () => {
    const forGame = (caller: Caller, query: Record<string, string>) =>
      request(baseUrl).get(FOR_GAME_PATH).query(query).set(caller.headers);

    it('answers an empty result for a game with no DataGateway link', async () => {
      const user = await actors.user();
      const gameId = await arrangeGame({ createdById: user.user.id });

      const { body } = await forGame(user, { gameId }).expect(200);

      expect(body).toEqual({ correlationId: expect.any(String), resultsBySource: {}, sources: {} });
    });

    it('refuses another user’s private game as reading it does', async () => {
      const [creator, other] = await Promise.all([actors.user(), actors.user()]);
      const gameId = await arrangeGame({ createdById: creator.user.id, reach: Reach.Private });

      await forGame(other, { gameId }).expect(403);
      // The same request is answered for its creator.
      await forGame(creator, { gameId }).expect(200);
    });

    it('refuses platform types, which a game’s products aren’t narrowed by', async () => {
      const user = await actors.user();
      const gameId = await arrangeGame({ createdById: user.user.id });

      await forGame(user, { gameId, platformTypes: 'Tabletop' }).expect(400);
    });
  });
});
