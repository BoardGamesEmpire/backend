import type { Prisma } from '@bge/database';
import { GameRemovalReason, PlatformType, ProductKind, Reach } from '@bge/database';
import { addProductVersion, createProduct } from '@bge/product';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import request from 'supertest';
import { findWishlist } from '../list/list-fixtures';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeCollectionEntry, arrangeProductEntry } from './game-collection-fixtures';
import {
  collectionStatsEnvelope,
  copyEnvelope,
  entryTarget,
  listCollectionsEnvelope,
  listCopiesEnvelope,
  listRevisionsEnvelope,
  ownerRowCopies,
  publicRowCopies,
  readCollectionEnvelope,
} from './game-collection-wire';

/**
 * Products in a collection, over the real routes (#1573).
 *
 * An entry is for a game or for a product, and the row says which. What
 * someone owns is their own record, so their rows show a product whatever has
 * happened to it since. Anyone else sees it only while they may read it, and a
 * row whose product is hidden from them stays, saying nothing of which product
 * it is.
 */
describe('products in a collection (#1573)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const COLLECTIONS_PATH = '/api/game-collections';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const inTransaction = <T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
    db.client.$transaction(run);

  /** A product of `creator`'s with one version, both titled so a leak of either is found by its text. */
  const arrangeProduct = async (creator: AuthenticatedActor, reach: Reach, platformId?: string) => {
    const token = randomUUID().slice(0, 8);
    const title = `e2e product ${token}`;
    const versionTitle = `e2e version ${token}`;

    return inTransaction(async (tx) => {
      const { id: productId } = await createProduct(tx, {
        createdById: creator.user.id,
        kind: ProductKind.Book,
        platformId,
        reach,
        title,
      });
      const { id: versionId } = await addProductVersion(tx, productId, {
        format: 'PDF',
        publishYear: 2024,
        title: versionTitle,
      });

      return { productId, title, versionId, versionTitle };
    });
  };

  const readEntry = async (caller: AuthenticatedActor, entryId: string) =>
    readCollectionEnvelope(
      await request(baseUrl).get(`${COLLECTIONS_PATH}/${entryId}`).set(caller.headers).expect(200),
      'GET /api/game-collections/:id',
    ).collection;

  const listOwn = async (caller: AuthenticatedActor, query: Record<string, string> = {}) =>
    listCollectionsEnvelope(
      await request(baseUrl).get(COLLECTIONS_PATH).query(query).set(caller.headers).expect(200),
      'GET /api/game-collections',
    );

  const listOf = async (caller: AuthenticatedActor, userId: string) =>
    listCollectionsEnvelope(
      await request(baseUrl).get(`/api/users/${userId}/game-collections`).set(caller.headers).expect(200),
      'GET /api/users/:userId/game-collections',
    );

  const copiesPath = (entryId: string) => `${COLLECTIONS_PATH}/${entryId}/copies`;

  const copiesOf = async (owner: AuthenticatedActor, entryId: string) =>
    listCopiesEnvelope(
      await request(baseUrl).get(copiesPath(entryId)).set(owner.headers).expect(200),
      'GET /api/game-collections/:id/copies',
    );

  const onlyCopyOf = async (entryId: string) =>
    (await db.client.collectionCopy.findFirstOrThrow({ where: { entryId }, select: { id: true } })).id;

  /** Deletes a product and its versions as the product routes will, by their tombstones. */
  const deleteProduct = (productId: string) =>
    db.client.product.updateMany({
      where: { OR: [{ id: productId }, { parentId: productId }] },
      data: { deletedAt: new Date() },
    });

  describe('reading an entry', () => {
    it('serves its owner a product entry, with the product and the version of the copy', async () => {
      const owner = await actors.user();
      const { productId, title, versionId, versionTitle } = await arrangeProduct(owner, Reach.Private);
      const entryId = await arrangeProductEntry(db.client, owner.user.id, {
        productId,
        reach: Reach.Private,
        versionId,
      });

      const listed = await listOwn(owner);

      expect(listed.collections.map(({ id }) => id)).toEqual([entryId]);
      for (const row of [listed.collections[0], await readEntry(owner, entryId)]) {
        expect(entryTarget(row, 'the owner’s own row')).toMatchObject({
          entity: 'product',
          platformGame: null,
          platformGameId: null,
          product: { id: productId, kind: ProductKind.Book, platform: { slug: 'tabletop' }, title },
          productId,
        });
        expect(ownerRowCopies(row, 'the owner’s own row')).toMatchObject([
          { productVersion: { format: 'PDF', id: versionId, publishYear: 2024, title: versionTitle }, release: null },
        ]);
      }
    });

    it('says a game entry is a game, with no product on it or on its copies', async () => {
      const owner = await actors.user();
      const entryId = await arrangeCollectionEntry(db.client, owner.user.id, Reach.Private);

      const row = await readEntry(owner, entryId);

      expect(entryTarget(row, 'the owner’s own row')).toMatchObject({ entity: 'game', product: null, productId: null });
      expect(ownerRowCopies(row, 'the owner’s own row')).toMatchObject([{ productVersion: null }]);
    });

    it('shows another user the product of a Public entry, and whether it is on their wishlist', async () => {
      const [owner, viewer] = await Promise.all([actors.user(), actors.user()]);
      const wanted = await arrangeProduct(owner, Reach.Public);
      const other = await arrangeProduct(owner, Reach.Public);
      const wantedEntry = await arrangeProductEntry(db.client, owner.user.id, {
        productId: wanted.productId,
        reach: Reach.Public,
        versionId: wanted.versionId,
      });
      await arrangeProductEntry(db.client, owner.user.id, { productId: other.productId, reach: Reach.Public });
      const { id: listId } = await findWishlist(db.client, viewer.user.id);
      await db.client.listEntry.create({ data: { listId, productId: wanted.productId } });

      const { collections } = await listOf(viewer, owner.user.id);

      expect(Object.fromEntries(collections.map(({ id, onWishlist }) => [id, onWishlist]))).toEqual({
        [wantedEntry]: true,
        [collections.find(({ id }) => id !== wantedEntry)?.id ?? 'missing']: false,
      });
      const shown = collections.filter(({ id }) => id === wantedEntry);
      expect(shown.map((row) => entryTarget(row, 'the list'))).toMatchObject([
        { product: { id: wanted.productId, title: wanted.title } },
      ]);
      expect(shown.map((row) => publicRowCopies(row, 'the list'))).toMatchObject([
        [{ productVersion: { id: wanted.versionId, title: wanted.versionTitle } }],
      ]);
    });

    // The viewer wishlisted the product before it went private. A true or a
    // false there would tell them whether the hidden product is that one.
    it('keeps a row whose product the reader can’t see, naming nothing of it, not even by their wishlist', async () => {
      const [owner, viewer] = await Promise.all([actors.user(), actors.user()]);
      const { productId, title, versionId, versionTitle } = await arrangeProduct(owner, Reach.Private);
      const entryId = await arrangeProductEntry(db.client, owner.user.id, {
        productId,
        reach: Reach.Public,
        versionId,
      });
      const { id: listId } = await findWishlist(db.client, viewer.user.id);
      await db.client.listEntry.create({ data: { listId, productId } });

      const { collections, total } = await listOf(viewer, owner.user.id);

      expect(total).toBe(1);
      expect(collections).toMatchObject([{ id: entryId, onWishlist: null }]);
      for (const row of [...collections, await readEntry(viewer, entryId)]) {
        expect(entryTarget(row, 'a stranger’s read')).toEqual({
          entity: 'product',
          platformGame: null,
          platformGameId: null,
          product: null,
          productId: null,
        });
        expect(publicRowCopies(row, 'a stranger’s read')).toMatchObject([{ productVersion: null }]);

        for (const secret of [productId, title, versionId, versionTitle]) {
          expect(JSON.stringify(row)).not.toContain(secret);
        }
      }
    });

    it('hides a deleted product from a server admin too, on a row that isn’t theirs', async () => {
      const [owner, admin] = await Promise.all([actors.user(), actors.admin()]);
      const { productId, title, versionId } = await arrangeProduct(owner, Reach.Private);
      const entryId = await arrangeProductEntry(db.client, owner.user.id, {
        productId,
        reach: Reach.Public,
        versionId,
      });

      // The control: staff read every product, so only the delete hides it.
      expect(entryTarget(await readEntry(admin, entryId), 'the admin’s read')).toMatchObject({ product: { title } });

      await deleteProduct(productId);

      const row = await readEntry(admin, entryId);
      expect(entryTarget(row, 'the admin’s read')).toMatchObject({ entity: 'product', product: null, productId: null });
      expect(publicRowCopies(row, 'the admin’s read')).toMatchObject([{ productVersion: null }]);
    });

    it('still shows its owner the product and version once made Private, deleted, and left by its creator', async () => {
      const [owner, creator] = await Promise.all([actors.user(), actors.user()]);
      const { productId, title, versionId, versionTitle } = await arrangeProduct(creator, Reach.Public);
      const entryId = await arrangeProductEntry(db.client, owner.user.id, {
        productId,
        reach: Reach.Private,
        versionId,
      });

      const expectShown = async () => {
        const row = await readEntry(owner, entryId);
        expect(entryTarget(row, 'the owner’s read')).toMatchObject({ product: { title }, productId });
        expect(ownerRowCopies(row, 'the owner’s read')).toMatchObject([{ productVersion: { title: versionTitle } }]);
      };

      await db.client.product.updateMany({
        where: { OR: [{ id: productId }, { parentId: productId }] },
        data: { reach: Reach.Private },
      });
      // The control: the owner can't read the product itself any more.
      await request(baseUrl).get(`/api/products/${productId}`).set(owner.headers).expect(403);
      await expectShown();

      await deleteProduct(productId);
      await expectShown();

      await db.client.user.delete({ where: { id: creator.user.id } });
      await expectShown();
    });
  });

  it('counts no product among the games of a collection', async () => {
    const owner = await actors.user();
    const { productId } = await arrangeProduct(owner, Reach.Public);
    await arrangeProductEntry(db.client, owner.user.id, { productId, reach: Reach.Public });
    await arrangeCollectionEntry(db.client, owner.user.id, Reach.Public);

    const stats = collectionStatsEnvelope(
      await request(baseUrl).get(`/api/users/${owner.user.id}/game-collections/stats`).set(owner.headers).expect(200),
      'GET /api/users/:userId/game-collections/stats',
    );

    expect(stats).toEqual({ expansions: 0, games: 1 });
    expect((await listOwn(owner)).total).toBe(2);
  });

  // A client that pulls only changes still has to see a renamed product, or
  // one whose reach changed, as the row shows it (#1070).
  it.each<[string, (ids: { platformId: string; productId: string; versionId: string }) => Promise<unknown>]>([
    ['its product is renamed', ({ productId }) => rename(productId)],
    ['its product’s reach changes', ({ productId }) => setReach(productId)],
    ['its copy’s version is renamed', ({ versionId }) => rename(versionId)],
    [
      'its product’s platform is renamed',
      ({ platformId }) =>
        db.client.platform.update({ where: { id: platformId }, data: { name: `e2e ${randomUUID()}` } }),
    ],
  ])('sends the entry again after updatedSince when %s', async (_what, change) => {
    const owner = await actors.user();
    const slug = `e2e-platform-${randomUUID().slice(0, 8)}`;
    const { id: platformId } = await db.client.platform.create({
      data: { name: slug, platformType: PlatformType.Other, slug },
      select: { id: true },
    });
    const { productId, versionId } = await arrangeProduct(owner, Reach.Private, platformId);
    const entryId = await arrangeProductEntry(db.client, owner.user.id, { productId, reach: Reach.Private, versionId });
    const untouched = await arrangeProduct(owner, Reach.Private);
    await arrangeProductEntry(db.client, owner.user.id, { productId: untouched.productId, reach: Reach.Private });

    const since = new Date(Date.now() + 1);
    await setTimeout(10);
    const drained = async () =>
      (await listOwn(owner, { updatedSince: since.toISOString() })).collections.map(({ id }) => id);
    expect(await drained()).toEqual([]);

    await change({ platformId, productId, versionId });

    expect(await drained()).toEqual([entryId]);
  });

  const rename = (id: string) =>
    db.client.product.update({ where: { id }, data: { title: `e2e renamed ${randomUUID()}` } });

  const setReach = (id: string) => db.client.product.update({ where: { id }, data: { reach: Reach.Friends } });

  /**
   * Every route that answers a copy: the version the copy names is on it,
   * whatever has happened to that version since.
   */
  it('answers a copy with its version from every copy route, also once the version is deleted', async () => {
    const owner = await actors.user();
    const { productId, versionId, versionTitle } = await arrangeProduct(owner, Reach.Private);
    const entryId = await arrangeProductEntry(db.client, owner.user.id, { productId, reach: Reach.Private, versionId });
    const copyId = await onlyCopyOf(entryId);
    const copyPath = `${copiesPath(entryId)}/${copyId}`;
    const send = (method: 'delete' | 'patch' | 'post', path: string, body: Record<string, unknown> = {}) =>
      request(baseUrl)[method](path).set(owner.headers).send(body);

    // A second copy, naming no version, so removing the first leaves the entry owned.
    expect(copyEnvelope(await send('post', copiesPath(entryId)).expect(201), 'POST copies').productVersion).toBeNull();

    const everyRoute = async () => {
      const edited = copyEnvelope(await send('patch', copyPath, { note: randomUUID() }).expect(200), 'PATCH copy');
      const [revision] = listRevisionsEnvelope(
        await request(baseUrl).get(`${copyPath}/revisions`).set(owner.headers).expect(200),
        'GET revisions',
      );
      const removed = copyEnvelope(
        await request(baseUrl)
          .delete(copyPath)
          .query({ reason: GameRemovalReason.Sold })
          .set(owner.headers)
          .expect(200),
        'DELETE copy',
      );
      const restored = copyEnvelope(
        await send('post', `${copyPath}/revisions/${revision?.id}/restore`).expect(200),
        'POST restore',
      );
      const takenBack = copyEnvelope(await send('post', `${copyPath}/retraction`).expect(200), 'POST retraction');
      const again = copyEnvelope(await send('post', `${copyPath}/retraction`).expect(200), 'a second POST retraction');
      const undone = copyEnvelope(await send('delete', `${copyPath}/retraction`).expect(200), 'DELETE retraction');
      const listed = (await copiesOf(owner, entryId)).find(({ id }) => id === copyId);

      return { again, edited, listed, removed, restored, takenBack, undone };
    };

    const shown = { productVersion: { format: 'PDF', id: versionId, publishYear: 2024, title: versionTitle } };
    const everywhere = {
      again: shown,
      edited: shown,
      listed: shown,
      removed: shown,
      restored: shown,
      takenBack: shown,
      undone: shown,
    };
    expect(await everyRoute()).toMatchObject(everywhere);

    await db.client.product.update({ where: { id: versionId }, data: { deletedAt: new Date() } });

    const afterDelete = copyEnvelope(await send('patch', copyPath, { note: 'After' }).expect(200), 'PATCH copy');
    expect(afterDelete).toMatchObject(shown);
    expect((await copiesOf(owner, entryId)).find(({ id }) => id === copyId)).toMatchObject(shown);
  });
});
