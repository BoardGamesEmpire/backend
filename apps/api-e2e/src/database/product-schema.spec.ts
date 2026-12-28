import type { Prisma } from '@bge/database';
import { AuthType, GameType, PlatformType, ProductGameRole, ProductKind } from '@bge/database';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { tabletopPlatform } from '../support/seeded-platforms';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeUser } from './play-fixtures';

/**
 * What the product tables guarantee on their own, in Postgres (#1571): the
 * hand-written CHECKs, the unique keys and what a delete leaves behind. The
 * rules that need a second row (depth, links, platform) are `@bge/product`'s,
 * and its own specs hold them.
 *
 * Each refusal names its constraint, so a test can't pass on a row refused for
 * some other reason.
 */

/** What refused `write`, in full, for its constraint's name. Fails when nothing did. */
async function refusalOf(write: Promise<unknown>): Promise<string> {
  try {
    await write;
  } catch (error) {
    return inspect(error, { depth: null, showHidden: true });
  }

  throw new Error('Expected the database to refuse this write, and it took it.');
}

describe('the product tables (#1571)', () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  const arrangeProduct = (data: Partial<Prisma.ProductUncheckedCreateInput> = {}) =>
    db.client.product.create({ data: { title: 'e2e product', kind: ProductKind.Book, ...data } });

  const arrangeGame = () => db.client.game.create({ data: { title: 'e2e game' }, select: { id: true } });

  const arrangeGateway = () =>
    db.client.dataGateway.create({
      data: {
        name: `gateway-${randomUUID()}`,
        enabled: false,
        connectionUrl: 'localhost',
        connectionPort: 50099,
        authType: AuthType.None,
      },
      select: { id: true },
    });

  it('refuses a product that is its own parent', async () => {
    const { id } = await arrangeProduct();

    await expect(refusalOf(db.client.product.update({ where: { id }, data: { parentId: id } }))).resolves.toContain(
      'products_not_own_parent',
    );
  });

  it.each([
    ['format', { format: 'PDF' }],
    ['isbn13', { isbn13: '9780000000000' }],
    ['isbn10', { isbn10: '0000000000' }],
    ['pageCount', { pageCount: 12 }],
    ['productCode', { productCode: 'GG-101' }],
  ] as const)('refuses %s on a product that is not a version', async (_fact, data) => {
    await expect(refusalOf(arrangeProduct(data))).resolves.toContain('products_version_facts_on_versions');
  });

  it('refuses a platform or a game type on a version', async () => {
    const { id: parentId } = await arrangeProduct();
    const { id: platformId } = await tabletopPlatform(db.client);

    await expect(refusalOf(arrangeProduct({ parentId, platformId }))).resolves.toContain(
      'products_version_reads_parent',
    );
    await expect(refusalOf(arrangeProduct({ parentId, gameType: GameType.BoardGame }))).resolves.toContain(
      'products_version_reads_parent',
    );
  });

  it('takes version facts on a version', async () => {
    const { id: parentId } = await arrangeProduct();

    await expect(
      arrangeProduct({
        parentId,
        format: 'PDF',
        isbn13: '9780000000000',
        isbn10: '0000000000',
        pageCount: 12,
        productCode: 'GG-101',
      }),
    ).resolves.toMatchObject({ parentId });
  });

  it('refuses a second link between one product and one game', async () => {
    const { id: productId } = await arrangeProduct();
    const { id: gameId } = await arrangeGame();
    await db.client.productGame.create({ data: { productId, gameId, role: ProductGameRole.Adds } });

    await expect(
      refusalOf(db.client.productGame.create({ data: { productId, gameId, role: ProductGameRole.Supports } })),
    ).resolves.toContain('product_games_product_id_game_id_key');
  });

  it('refuses a second product for one external id on one DataGateway', async () => {
    const [{ id: first }, { id: second }] = [await arrangeProduct(), await arrangeProduct()];
    const { id: gatewayId } = await arrangeGateway();
    await db.client.productSource.create({ data: { productId: first, gatewayId, externalId: 'thing:13' } });

    await expect(
      refusalOf(db.client.productSource.create({ data: { productId: second, gatewayId, externalId: 'thing:13' } })),
    ).resolves.toContain('product_sources_gateway_id_external_id_key');
  });

  it('keeps the product when its game is deleted, and drops the link', async () => {
    const { id: productId } = await arrangeProduct();
    const { id: gameId } = await arrangeGame();
    await db.client.productGame.create({ data: { productId, gameId, role: ProductGameRole.Supports } });

    await db.client.game.delete({ where: { id: gameId } });

    await expect(db.client.product.count({ where: { id: productId } })).resolves.toBe(1);
    await expect(db.client.productGame.count({ where: { productId } })).resolves.toBe(0);
  });

  it('refuses to delete a platform a product is on', async () => {
    // Its own platform, since the sweep keeps `platforms` and the seeded
    // Tabletop must survive a schema that let this delete through.
    const token = randomUUID();
    const { id: platformId } = await db.client.platform.create({
      data: { name: `e2e ${token}`, slug: `e2e-${token}`, platformType: PlatformType.Other },
      select: { id: true },
    });
    const { id: productId } = await arrangeProduct({ platformId });

    try {
      await expect(refusalOf(db.client.platform.delete({ where: { id: platformId } }))).resolves.toContain(
        'products_platform_id_fkey',
      );
    } finally {
      await db.client.product.delete({ where: { id: productId } });
      await db.client.platform.delete({ where: { id: platformId } });
    }
  });

  it('deletes versions, links, sources, languages and credits with their product, and keeps what they name', async () => {
    const createdById = await arrangeUser(db.client);
    const { id: productId } = await arrangeProduct({ createdById, updatedById: createdById });
    const { id: versionId } = await arrangeProduct({ parentId: productId });
    const { id: gameId } = await arrangeGame();
    const { id: gatewayId } = await arrangeGateway();
    const { id: languageTagId } = await db.client.languageTag.findFirstOrThrow({ select: { id: true } });
    const publisher = await db.client.publisher.create({ data: { name: `publisher-${randomUUID()}` } });
    const designer = await db.client.designer.create({ data: { name: `designer-${randomUUID()}` } });
    const artist = await db.client.artist.create({ data: { name: 'e2e artist' } });
    await db.client.productGame.create({ data: { productId, gameId, role: ProductGameRole.Plays } });
    await db.client.productSource.create({ data: { productId, gatewayId, externalId: 'thing:14' } });
    await db.client.productLanguage.create({ data: { productId: versionId, languageTagId } });
    await db.client.productPublisher.create({ data: { productId, publisherId: publisher.id } });
    await db.client.productDesigner.create({ data: { productId, designerId: designer.id } });
    await db.client.productArtist.create({ data: { productId, artistId: artist.id } });

    await db.client.user.delete({ where: { id: createdById } });

    await expect(
      db.client.product.findUniqueOrThrow({
        where: { id: productId },
        select: { createdById: true, updatedById: true },
      }),
    ).resolves.toEqual({ createdById: null, updatedById: null });

    await db.client.product.delete({ where: { id: productId } });

    await expect(
      Promise.all([
        db.client.product.count({ where: { id: versionId } }),
        db.client.productGame.count({ where: { productId } }),
        db.client.productSource.count({ where: { productId } }),
        db.client.productLanguage.count({ where: { productId: versionId } }),
        db.client.productPublisher.count({ where: { productId } }),
        db.client.productDesigner.count({ where: { productId } }),
        db.client.productArtist.count({ where: { productId } }),
      ]),
    ).resolves.toEqual([0, 0, 0, 0, 0, 0, 0]);
    await expect(db.client.game.count({ where: { id: gameId } })).resolves.toBe(1);
  });
});
