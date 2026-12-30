import type { DatabaseService } from '@bge/database';
import { AuthType, ProductGameRole, ProductKind } from '@bge/database';
import { ProductGameLinkService } from '@bge/game-import';
import type { ImportedGameLink } from '@bge/product';
import { importProduct, softDeleteProduct } from '@bge/product';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { arrangeUser } from '../database/play-fixtures';
import { whilePaused } from '../product/concurrent-writes';
import { tabletopPlatform } from '../support/seeded-platforms';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * Linking imported products and games against Postgres (#1576). A product and
 * a game it names are imported by two jobs, in either order or at once. Each
 * stores its own external ids before it looks for the other, so the link is
 * made whichever comes second. This runs the worker's own service on the
 * harness database.
 */
describe('linking imported products and games (#1576)', () => {
  const { Plays, Supports } = ProductGameRole;

  let db: TestDatabase;
  let service: ProductGameLinkService;
  let ownerId: string;
  let gatewayId: string;
  let platformId: string;

  beforeAll(() => {
    db = createTestDatabase();
    service = new ProductGameLinkService(db.client as unknown as DatabaseService);
  });

  beforeEach(async () => {
    ownerId = await arrangeUser(db.client);
    ({ id: platformId } = await tabletopPlatform(db.client));
    gatewayId = await arrangeGateway();
  });

  afterAll(async () => {
    await db.close();
  });

  const arrangeGateway = async () =>
    (
      await db.client.dataGateway.create({
        data: {
          name: `gateway-${randomUUID()}`,
          enabled: false,
          connectionUrl: 'localhost',
          connectionPort: 50099,
          authType: AuthType.None,
        },
        select: { id: true },
      })
    ).id;

  /** The product and its DataGateway link, as the product's job commits them. */
  const storeProduct = async (gameLinks: ImportedGameLink[], at = gatewayId, on: string | null = platformId) =>
    (
      await db.client.$transaction((tx) =>
        importProduct(tx, {
          gatewayId: at,
          externalId: `thing:${randomUUID()}`,
          ownerId,
          title: 'e2e product',
          kind: ProductKind.Book,
          gameType: null,
          platformId: on,
          gameLinks,
          designerIds: [],
          artistIds: [],
          publisherIds: [],
          versions: [],
        }),
      )
    ).productId;

  /** A game and its DataGateway link, as the game's job commits them. */
  const storeGame = async (externalId: string, at = gatewayId) =>
    (
      await db.client.game.create({
        data: {
          title: `e2e ${externalId}`,
          gameSources: { create: { gatewayId: at, externalId, sourceUrl: 'https://example.test' } },
        },
        select: { id: true },
      })
    ).id;

  const linksOf = (productId: string) =>
    db.client.productGame.findMany({ where: { productId }, select: { gameId: true, role: true } });

  const linkProduct = (productId: string, links: ImportedGameLink[]) =>
    service.linkProduct({ gatewayId, productId, links });

  const linkGame = (externalId: string, gameId: string, at = gatewayId) =>
    service.linkGame({ gatewayId: at, externalId, gameId });

  it('links a product stored before its game', async () => {
    const links = [{ externalId: 'family:1', role: Plays }];
    const productId = await storeProduct(links);
    await expect(linkProduct(productId, links)).resolves.toEqual({ gamesToAdd: ['family:1'] });

    const gameId = await storeGame('family:1');
    await linkGame('family:1', gameId);

    expect(await linksOf(productId)).toEqual([{ gameId, role: Plays }]);
  });

  it('links a game stored before its product', async () => {
    const gameId = await storeGame('family:1');
    await linkGame('family:1', gameId);

    const links = [{ externalId: 'family:1', role: Supports }];
    const productId = await storeProduct(links);
    await expect(linkProduct(productId, links)).resolves.toEqual({ gamesToAdd: [] });

    expect(await linksOf(productId)).toEqual([{ gameId, role: Supports }]);
  });

  it('links them once when both look at the same moment', async () => {
    for (let round = 0; round < 10; round += 1) {
      const externalId = `family:${round}`;
      const links = [{ externalId, role: Plays }];
      const [productId, gameId] = [await storeProduct(links), await storeGame(externalId)];

      await Promise.all([linkProduct(productId, links), linkGame(externalId, gameId)]);

      expect(await linksOf(productId)).toEqual([{ gameId, role: Plays }]);
    }
  });

  it('ignores a game with the same ID at another DataGateway', async () => {
    const elsewhere = await arrangeGateway();
    const links = [{ externalId: 'family:1', role: Plays }];
    const productId = await storeProduct(links);
    const gameId = await storeGame('family:1', elsewhere);

    await linkGame('family:1', gameId, elsewhere);
    await expect(linkProduct(productId, links)).resolves.toEqual({ gamesToAdd: ['family:1'] });

    expect(await linksOf(productId)).toEqual([]);
  });

  it('adds no game a product with no platform could not be linked to', async () => {
    const links = [
      { externalId: 'family:1', role: Plays },
      { externalId: 'family:2', role: Supports },
    ];
    const productId = await storeProduct(links, gatewayId, null);

    await expect(linkProduct(productId, links)).resolves.toEqual({ gamesToAdd: ['family:2'] });
  });

  // Prisma ends a transaction after 5 s unless told otherwise, and counts the
  // wait for a lock. An import of a product with many versions holds it longer.
  it('waits for a product another import holds for longer than 5 seconds', async () => {
    const productId = await storeProduct([{ externalId: 'family:1', role: Plays }]);
    const gameId = await storeGame('family:1');
    let held: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => (held = resolve));

    const holder = db.client.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${productId} FOR UPDATE`;
        held();
        await setTimeout(6_000);
      },
      { timeout: 10_000 },
    );
    await holding;

    await Promise.all([holder, linkGame('family:1', gameId)]);

    expect(await linksOf(productId)).toEqual([{ gameId, role: Plays }]);
  }, 20_000);

  // The game's job read the product before the deletion committed, and waits
  // for it at the product's lock.
  it('imports a game when a product naming it is deleted at the same moment', async () => {
    const productId = await storeProduct([{ externalId: 'family:1', role: Plays }]);
    const gameId = await storeGame('family:1');

    const outcomes = await whilePaused(
      db.client,
      { method: 'updateMany' },
      (tx) => softDeleteProduct(tx, productId, ownerId),
      { description: "the game's link", run: () => linkGame('family:1', gameId) },
    );

    expect(outcomes.map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await linksOf(productId)).toEqual([]);
  });
});
