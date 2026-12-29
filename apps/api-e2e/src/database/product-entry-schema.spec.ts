import type { Prisma } from '@bge/database';
import { GameMedium, ListKind, ProductKind } from '@bge/database';
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangePlatformGame, arrangeUser } from './play-fixtures';

/**
 * What the collection and list tables guarantee on their own about products
 * (#1573): the hand-written CHECKs and triggers of
 * `20261231000100_product_collection_entries`, the unique keys, and what a
 * delete leaves behind. Prisma can model none of the first two.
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

describe('products on collection and list entries, in the database (#1573)', () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  const arrangeProduct = async (parentId?: string): Promise<string> => {
    const { id } = await db.client.product.create({
      data: { title: 'e2e product', kind: ProductKind.Book, ...(parentId === undefined ? {} : { parentId }) },
      select: { id: true },
    });

    return id;
  };

  const arrangeRelease = async (platformGameId: string): Promise<string> => {
    const { id } = await db.client.gameRelease.create({
      data: { platformGameId, editionKey: `e2e-${randomUUID()}` },
      select: { id: true },
    });

    return id;
  };

  const arrangeList = async (): Promise<string> => {
    const { id } = await db.client.list.create({
      data: { userId: await arrangeUser(db.client), kind: ListKind.Custom, name: 'e2e list' },
      select: { id: true },
    });

    return id;
  };

  const addEntry = async (data: Partial<Prisma.GameCollectionUncheckedCreateInput>) =>
    db.client.gameCollection.create({
      data: { userId: data.userId ?? (await arrangeUser(db.client)), medium: GameMedium.Physical, ...data },
    });

  const addListEntry = async (data: Partial<Prisma.ListEntryUncheckedCreateInput>) =>
    db.client.listEntry.create({ data: { listId: data.listId ?? (await arrangeList()), ...data } });

  it('refuses a collection entry that names neither a platform game nor a product', async () => {
    await expect(refusalOf(addEntry({}))).resolves.toContain('game_collections_one_target');
  });

  it('refuses a collection entry that names both a platform game and a product', async () => {
    const platformGameId = await arrangePlatformGame(db.client);
    const productId = await arrangeProduct();

    await expect(refusalOf(addEntry({ platformGameId, productId }))).resolves.toContain('game_collections_one_target');
  });

  it('refuses a list entry that names nothing, and one that names a product beside a platform game', async () => {
    const platformGameId = await arrangePlatformGame(db.client);
    const productId = await arrangeProduct();

    await expect(refusalOf(addListEntry({}))).resolves.toContain('list_entries_one_target');
    await expect(refusalOf(addListEntry({ platformGameId, productId }))).resolves.toContain('list_entries_one_target');
  });

  it.each([
    ['playCount', { playCount: 1 }],
    ['playAgain', { playAgain: false }],
    ['lastPlayed', { lastPlayed: new Date('2026-01-01T00:00:00Z') }],
  ] as const)('refuses %s on a product entry', async (_field, data) => {
    const productId = await arrangeProduct();

    await expect(refusalOf(addEntry({ productId, ...data }))).resolves.toContain(
      'game_collections_product_has_no_play_stats',
    );
  });

  it('refuses a version as the product of a collection entry or a list entry', async () => {
    const versionId = await arrangeProduct(await arrangeProduct());

    // Prisma passes on what a CHECK violation raised by a trigger says, not the
    // constraint it names, so the message is what tells the two tables apart.
    await expect(refusalOf(addEntry({ productId: versionId }))).resolves.toContain(
      `Integrity violation in game_collections: product_id ${versionId} is a version of a product`,
    );
    await expect(refusalOf(addListEntry({ productId: versionId }))).resolves.toContain(
      `Integrity violation in list_entries: product_id ${versionId} is a version of a product`,
    );
  });

  it('keeps one entry per user, product and medium, and takes the other medium', async () => {
    const userId = await arrangeUser(db.client);
    const productId = await arrangeProduct();
    await addEntry({ userId, productId });

    await expect(refusalOf(addEntry({ userId, productId }))).resolves.toContain(
      'game_collections_user_id_product_id_medium_key',
    );
    await expect(addEntry({ userId, productId, medium: GameMedium.Digital })).resolves.toMatchObject({ productId });
  });

  it('keeps one entry per list and product, whichever version it names', async () => {
    const listId = await arrangeList();
    const productId = await arrangeProduct();
    const productVersionId = await arrangeProduct(productId);
    await addListEntry({ listId, productId });

    await expect(refusalOf(addListEntry({ listId, productId, productVersionId }))).resolves.toContain(
      'list_entries_list_id_product_id_key',
    );
  });

  it('takes a version of the entry’s product on a copy, and refuses any other product', async () => {
    const productId = await arrangeProduct();
    const versionId = await arrangeProduct(productId);
    const strangersVersionId = await arrangeProduct(await arrangeProduct());
    const { id: entryId } = await addEntry({ productId });

    await expect(
      db.client.collectionCopy.create({ data: { entryId, productVersionId: versionId } }),
    ).resolves.toMatchObject({ productVersionId: versionId });

    for (const productVersionId of [strangersVersionId, productId]) {
      await expect(
        refusalOf(db.client.collectionCopy.create({ data: { entryId, productVersionId } })),
      ).resolves.toContain('collection_copies_product_version_match');
    }
  });

  it('refuses any product version on a game entry’s copy', async () => {
    const versionId = await arrangeProduct(await arrangeProduct());
    const { id: entryId } = await addEntry({ platformGameId: await arrangePlatformGame(db.client) });

    await expect(
      refusalOf(db.client.collectionCopy.create({ data: { entryId, productVersionId: versionId } })),
    ).resolves.toContain('collection_copies_product_version_match');
  });

  it('takes a version of its product on a list entry, and refuses another product’s, or one with no product', async () => {
    const productId = await arrangeProduct();
    const versionId = await arrangeProduct(productId);
    const strangersVersionId = await arrangeProduct(await arrangeProduct());

    await expect(addListEntry({ productId, productVersionId: versionId })).resolves.toMatchObject({
      productVersionId: versionId,
    });
    await expect(refusalOf(addListEntry({ productId, productVersionId: strangersVersionId }))).resolves.toContain(
      'list_entries_product_version_match',
    );
    await expect(
      refusalOf(
        addListEntry({ platformGameId: await arrangePlatformGame(db.client), productVersionId: strangersVersionId }),
      ),
    ).resolves.toContain('list_entries_product_version_match');
  });

  it('refuses a release on a product entry’s copy', async () => {
    const releaseId = await arrangeRelease(await arrangePlatformGame(db.client));
    const { id: entryId } = await addEntry({ productId: await arrangeProduct() });

    await expect(refusalOf(db.client.collectionCopy.create({ data: { entryId, releaseId } }))).resolves.toContain(
      'collection_copies_release_match',
    );
  });

  it('refuses to delete a product an entry names', async () => {
    const ownedId = await arrangeProduct();
    const listedId = await arrangeProduct();
    await addEntry({ productId: ownedId });
    await addListEntry({ productId: listedId });

    await expect(refusalOf(db.client.product.delete({ where: { id: ownedId } }))).resolves.toContain(
      'game_collections_product_id_fkey',
    );
    await expect(refusalOf(db.client.product.delete({ where: { id: listedId } }))).resolves.toContain(
      'list_entries_product_id_fkey',
    );
  });

  it('clears the version from a copy and a list entry when the version is deleted, and keeps both', async () => {
    const productId = await arrangeProduct();
    const productVersionId = await arrangeProduct(productId);
    const { id: entryId } = await addEntry({ productId });
    const copy = await db.client.collectionCopy.create({ data: { entryId, productVersionId } });
    const listEntry = await addListEntry({ productId, productVersionId });

    await db.client.product.delete({ where: { id: productVersionId } });

    await expect(
      db.client.collectionCopy.findUniqueOrThrow({ where: { id: copy.id }, select: { productVersionId: true } }),
    ).resolves.toEqual({ productVersionId: null });
    await expect(
      db.client.listEntry.findUniqueOrThrow({
        where: { id: listEntry.id },
        select: { productId: true, productVersionId: true },
      }),
    ).resolves.toEqual({ productId, productVersionId: null });
  });

  it('takes a loan of a product entry’s copy, and a game location for a product entry', async () => {
    const lenderId = await arrangeUser(db.client);
    const { id: entryId } = await addEntry({ userId: lenderId, productId: await arrangeProduct() });
    const { id: copyId } = await db.client.collectionCopy.create({ data: { entryId } });

    await expect(
      db.client.gameLoan.create({ data: { copyId, lenderId, borrowerName: 'A neighbour' } }),
    ).resolves.toMatchObject({ copyId });
    await expect(
      db.client.gameLocation.create({ data: { collectionId: entryId, name: 'Hall cupboard' } }),
    ).resolves.toMatchObject({ collectionId: entryId });
  });
});
