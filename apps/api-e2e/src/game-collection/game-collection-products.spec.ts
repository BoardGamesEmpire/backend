import type { Prisma } from '@bge/database';
import {
  GameMedium,
  GameRemovalReason,
  PlatformType,
  ProductKind,
  QuotaScope,
  Reach,
  ResourceType,
} from '@bge/database';
import { addProductVersion, createProduct, updateProduct } from '@bge/product';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import request from 'supertest';
import { arrangeGame, arrangePlatformGame, findWishlist } from '../list/list-fixtures';
import { fire } from '../support/account-deletion-race';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import { expectLockWaiter, withBarrier } from '../support/lock-barrier';
import { pausingBefore } from '../support/pausing-before';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeCollectionEntry, arrangeProductEntry } from './game-collection-fixtures';
import {
  collectionStatsEnvelope,
  copyEnvelope,
  entryTarget,
  listCollectionsEnvelope,
  listCopiesEnvelope,
  listRatingsEnvelope,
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

  /** Deletes a product and its versions as `DELETE /products/:id` does, by their tombstones. */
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
    // A second copy, so removing the first leaves the entry owned.
    expect(
      copyEnvelope(await send('post', copiesPath(entryId), { productVersionId: versionId }).expect(201), 'POST copies'),
    ).toMatchObject(shown);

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

    expect(await everyRoute()).toMatchObject(everywhere);
  });

  const add = (caller: Caller, body: Record<string, unknown>) =>
    request(baseUrl)
      .post(COLLECTIONS_PATH)
      .set(caller.headers)
      .send({ medium: GameMedium.Physical, ...body });

  const added = async (caller: Caller, body: Record<string, unknown>) =>
    readCollectionEnvelope(await add(caller, body).expect(201), 'POST /api/game-collections').collection;

  const patchEntry = (caller: Caller, entryId: string, body: Record<string, unknown>) =>
    request(baseUrl).patch(`${COLLECTIONS_PATH}/${entryId}`).set(caller.headers).send(body);

  const removeEntry = (caller: Caller, entryId: string) =>
    request(baseUrl).delete(`${COLLECTIONS_PATH}/${entryId}`).set(caller.headers).expect(200);

  const addCopy = (caller: Caller, entryId: string, body: Record<string, unknown>) =>
    request(baseUrl).post(copiesPath(entryId)).set(caller.headers).send(body);

  const patchCopy = (caller: Caller, entryId: string, copyId: string, body: Record<string, unknown>) =>
    request(baseUrl)
      .patch(`${copiesPath(entryId)}/${copyId}`)
      .set(caller.headers)
      .send(body);

  const revisionsOf = async (caller: Caller, entryId: string, copyId: string) =>
    listRevisionsEnvelope(
      await request(baseUrl)
        .get(`${copiesPath(entryId)}/${copyId}/revisions`)
        .set(caller.headers)
        .expect(200),
      'GET /api/game-collections/:id/copies/:copyId/revisions',
    );

  const restoreNewest = async (caller: Caller, entryId: string, copyId: string) => {
    const [newest] = await revisionsOf(caller, entryId, copyId);

    return copyEnvelope(
      await request(baseUrl)
        .post(`${copiesPath(entryId)}/${copyId}/revisions/${newest?.id}/restore`)
        .set(caller.headers)
        .expect(200),
      'POST /api/game-collections/:id/copies/:copyId/revisions/:revisionId/restore',
    );
  };

  /** Everything the user's collection holds, for a refusal that must write nothing. */
  const held = (userId: string) =>
    db.client.gameCollection.findMany({
      where: { userId },
      include: { copies: { orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
    });

  const setProductReach = (productId: string, reach: Reach) =>
    db.client.product.updateMany({ where: { OR: [{ id: productId }, { parentId: productId }] }, data: { reach } });

  const addVersion = (productId: string, title: string) =>
    inTransaction((tx) => addProductVersion(tx, productId, { title }));

  // A restore writes the entry twice, and the second write checks its
  // `product_id` again, which waits on a product write that holds the product.
  // That write is about to change the version the restore holds (#1576).
  it('restores a copy’s version while its product’s kind changes, without a deadlock', async () => {
    const owner = await actors.user();
    const { productId, versionId } = await arrangeProduct(owner, Reach.Private);
    const entryId = await arrangeProductEntry(db.client, owner.user.id, { productId, reach: Reach.Private, versionId });
    const copyId = await onlyCopyOf(entryId);
    // The revision to restore names the version, and the copy no longer does.
    await patchCopy(owner, entryId, copyId, { productVersionId: null }).expect(200);

    await withBarrier(async (barrier) => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });

      let pausedBy!: (pid: number) => void;
      const paused = new Promise<number>((resolve) => {
        pausedBy = resolve;
      });

      // Paused with the product locked, before its versions are written.
      const changing = db.client.$transaction(
        async (tx) => {
          const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
          await updateProduct(
            pausingBefore(tx, 'updateMany', 1, async () => {
              pausedBy(pid);
              await released;
            }),
            productId,
            { kind: ProductKind.Deck, updatedById: owner.user.id },
          );
        },
        { timeout: 20_000 },
      );
      const changed = changing.then(
        () => 'committed',
        (error: unknown) => `failed: ${String(error)}`,
      );
      const heldBy = await Promise.race([paused, changing.then(() => Promise.reject(new Error('never paused')))]);

      const [revision] = await revisionsOf(owner, entryId, copyId);
      const restoring = fire(() =>
        request(baseUrl)
          .post(`${copiesPath(entryId)}/${copyId}/revisions/${revision?.id}/restore`)
          .set(owner.headers),
      );
      try {
        // Under the 5s budget of the restore's transaction, which a longer wait would outlive.
        await expectLockWaiter(barrier, {
          heldBy,
          description: 'the restore',
          timeoutMs: 4_000,
          settledEarly: restoring.settledEarly,
        });
      } finally {
        release();
      }

      expect((await restoring.settled).status).toBe(200);
      await expect(changed).resolves.toBe('committed');
    });

    await expect(db.client.collectionCopy.findUniqueOrThrow({ where: { id: copyId } })).resolves.toMatchObject({
      productVersionId: versionId,
    });
    await expect(db.client.product.findUniqueOrThrow({ where: { id: versionId } })).resolves.toMatchObject({
      kind: ProductKind.Deck,
    });
  });

  describe('adding a product', () => {
    it('adds it with one copy, again without another, and acquires it again once removed', async () => {
      const owner = await actors.user();
      const { productId, title, versionId } = await arrangeProduct(owner, Reach.Private);

      const first = await added(owner, { productId, copy: { productVersionId: versionId } });
      expect(entryTarget(first, 'the add’s answer')).toMatchObject({
        entity: 'product',
        product: { title },
        productId,
      });
      expect(ownerRowCopies(first, 'the add’s answer')).toMatchObject([{ productVersion: { id: versionId } }]);

      expect(await added(owner, { productId })).toMatchObject({ id: first.id, quantity: 1 });

      await removeEntry(owner, first.id);
      const again = await added(owner, { productId });

      expect(again).toMatchObject({ deletedAt: null, id: first.id, quantity: 1 });
      expect(await db.client.collectionCopy.count({ where: { entryId: first.id } })).toBe(2);
    });

    it('takes a rating, comment and favorite, and keeps the rating’s history', async () => {
      const owner = await actors.user();
      const { productId } = await arrangeProduct(owner, Reach.Private);

      const { id } = await added(owner, { comment: 'Well made', favorite: true, productId, rating: 7 });
      const patched = readCollectionEnvelope(await patchEntry(owner, id, { rating: 9 }).expect(200), 'PATCH the entry');

      expect(patched.collection).toMatchObject({ comment: 'Well made', favorite: true, rating: 9 });
      const history = listRatingsEnvelope(
        await request(baseUrl).get(`${COLLECTIONS_PATH}/${id}/ratings`).set(owner.headers).expect(200),
        'GET /api/game-collections/:id/ratings',
      );
      expect(history.map(({ rating }) => rating).sort()).toEqual([7, 9]);
    });

    it('takes a place in the collection quota, and is refused past it', async () => {
      const owner = await actors.user();
      const { productId } = await arrangeProduct(owner, Reach.Private);
      await db.client.quota.create({
        data: { limit: 0n, resource: 'collection_entry_count', scope: QuotaScope.User, scopeId: owner.user.id },
      });

      expect((await add(owner, { productId })).status).toBe(402);
      expect(await held(owner.user.id)).toEqual([]);
    });

    it('refuses a target that isn’t exactly one', async () => {
      const owner = await actors.user();
      const { productId } = await arrangeProduct(owner, Reach.Private);
      const { platformGameId } = await arrangePlatformGame(db.client);

      for (const body of [{}, { platformGameId: null, productId: null }, { platformGameId, productId }]) {
        expectErrorEnvelope(await add(owner, body), { status: 400, code: 'COLLECTION_ENTRY_ONE_TARGET' });
      }

      expect(await held(owner.user.id)).toEqual([]);
    });

    it('refuses a version named as the product, telling only someone who can read it that it is one', async () => {
      const [owner, creator] = await Promise.all([actors.user(), actors.user()]);
      const open = await arrangeProduct(creator, Reach.Public);
      const hidden = await arrangeProduct(creator, Reach.Private);

      expectErrorEnvelope(await add(owner, { productId: open.versionId }), {
        status: 400,
        code: 'COLLECTION_ENTRY_NAMES_VERSION',
      });
      expectErrorEnvelope(await add(owner, { productId: hidden.versionId }), {
        status: 404,
        code: 'PRODUCT_NOT_FOUND',
      });
      expect(await held(owner.user.id)).toEqual([]);
    });

    // No answer may tell a user that someone else's private product exists.
    it('answers an unreadable product as it answers a missing one', async () => {
      const [owner, creator] = await Promise.all([actors.user(), actors.user()]);
      const { productId } = await arrangeProduct(creator, Reach.Private);

      const unreadable = await add(owner, { productId });
      const missing = await add(owner, { productId: 'no-such-product' });

      expectErrorEnvelope(unreadable, { status: 404, code: 'PRODUCT_NOT_FOUND' });
      expectErrorEnvelope(missing, { status: 404, code: 'PRODUCT_NOT_FOUND' });
      expect(unreadable.body.message.replace(productId, 'no-such-product')).toBe(missing.body.message);
      expect(await held(owner.user.id)).toEqual([]);

      // The control: its creator adds it.
      await add(creator, { productId }).expect(201);
    });

    // No product entry can ever hold a play-again, so it is refused whatever
    // the add would do, before anything is read.
    it('refuses playAgain on a first add, on an entry still owned and on a keyed repeat, and takes null', async () => {
      const owner = await actors.user();
      const { productId } = await arrangeProduct(owner, Reach.Private);
      const copy = { clientRequestId: 'e2e-play-again' };
      const refused = { status: 400, code: 'COLLECTION_PLAY_AGAIN_ON_PRODUCT' };

      expectErrorEnvelope(await add(owner, { playAgain: true, productId }), refused);
      expect(await held(owner.user.id)).toEqual([]);

      const { id } = await added(owner, { copy, playAgain: null, productId });
      expectErrorEnvelope(await add(owner, { playAgain: true, productId }), refused);
      expectErrorEnvelope(await add(owner, { copy, playAgain: false, productId }), refused);
      expectErrorEnvelope(await patchEntry(owner, id, { playAgain: true }), refused);
      await patchEntry(owner, id, { playAgain: null }).expect(200);
    });
  });

  /**
   * An add that would make a copy needs a game or product the actor can read.
   * One that makes none is about what they own already, so it doesn't.
   */
  describe('adding what you can’t read', () => {
    /** A game of `creator`'s, Private, with one platform game. */
    const arrangePrivateGame = async (creator: AuthenticatedActor) => {
      const { id: gameId } = await arrangeGame(db.client, { createdById: creator.user.id, reach: Reach.Private });

      return arrangePlatformGame(db.client, { gameId });
    };

    it('refuses another user’s Private game as a missing one, and writes nothing', async () => {
      const [owner, creator] = await Promise.all([actors.user(), actors.user()]);
      const { platformGameId } = await arrangePrivateGame(creator);

      expectErrorEnvelope(await add(owner, { platformGameId }), { status: 404, code: 'PLATFORM_GAME_NOT_FOUND' });
      expect(await held(owner.user.id)).toEqual([]);

      // The control: its creator adds it.
      await add(creator, { platformGameId }).expect(201);
    });

    it('refuses to acquire a removed entry again once its game or product has gone Private', async () => {
      const [owner, creator] = await Promise.all([actors.user(), actors.user()]);
      const { gameId, platformGameId } = await arrangePlatformGame(db.client);
      const { productId } = await arrangeProduct(creator, Reach.Public);
      for (const target of [{ platformGameId }, { productId }]) {
        await removeEntry(owner, (await added(owner, target)).id);
      }

      await db.client.game.update({
        where: { id: gameId },
        data: { createdById: creator.user.id, reach: Reach.Private },
      });
      await setProductReach(productId, Reach.Private);
      const before = await held(owner.user.id);

      expectErrorEnvelope(await add(owner, { platformGameId }), { status: 404, code: 'PLATFORM_GAME_NOT_FOUND' });
      expectErrorEnvelope(await add(owner, { productId }), { status: 404, code: 'PRODUCT_NOT_FOUND' });
      expect(await held(owner.user.id)).toEqual(before);
    });

    it('still rates an entry you own through a repeated add, though its game or product has gone Private', async () => {
      const [owner, creator] = await Promise.all([actors.user(), actors.user()]);
      const { gameId, platformGameId } = await arrangePlatformGame(db.client);
      const { productId } = await arrangeProduct(creator, Reach.Public);
      await added(owner, { platformGameId });
      await added(owner, { productId });

      await db.client.game.update({
        where: { id: gameId },
        data: { createdById: creator.user.id, reach: Reach.Private },
      });
      await setProductReach(productId, Reach.Private);

      for (const target of [{ platformGameId }, { productId }]) {
        expect(await added(owner, { ...target, rating: 8 })).toMatchObject({ quantity: 1, rating: 8 });
      }
    });

    // The first request may have been answered and the answer lost. Whatever
    // has happened to the product since, the retry says what the add did.
    it('answers the retry of a keyed add after the product was deleted, owned or removed since', async () => {
      const [owner, creator] = await Promise.all([actors.user(), actors.user()]);
      const { productId } = await arrangeProduct(creator, Reach.Public);
      const body = { copy: { clientRequestId: 'e2e-retried-product' }, productId };
      const { id } = await added(owner, body);
      await deleteProduct(productId);

      expect(await added(owner, body)).toMatchObject({ deletedAt: null, id, quantity: 1 });

      await removeEntry(owner, id);
      expect(await added(owner, body)).toMatchObject({ deletedAt: expect.any(String), id, quantity: 0 });
      // The control: with no key it would make a copy, so it is refused.
      expectErrorEnvelope(await add(owner, { productId }), { status: 404, code: 'PRODUCT_NOT_FOUND' });
    });

    it('refuses an API key that may add games but read none, and takes one that may read them', async () => {
      const owner = await actors.user();
      const { platformGameId } = await arrangePlatformGame(db.client);
      const create = { slugs: ['create:game_collection'], resourceType: ResourceType.GameCollection };
      const blind = await mintApiKey(baseUrl, db.client, owner, create);
      const reading = await mintApiKey(baseUrl, db.client, owner, [
        create,
        { slugs: ['read:game:public'], resourceType: ResourceType.Game },
      ]);

      expectErrorEnvelope(await add(blind, { platformGameId }), { status: 404, code: 'PLATFORM_GAME_NOT_FOUND' });
      expect(await held(owner.user.id)).toEqual([]);

      await add(reading, { platformGameId }).expect(201);
    });
  });

  describe('the version a copy is', () => {
    it('keeps an edition to games and a version to products, on every route that takes one', async () => {
      const owner = await actors.user();
      const { productId, versionId } = await arrangeProduct(owner, Reach.Private);
      const { platformGameId } = await arrangePlatformGame(db.client);
      const release = await db.client.gameRelease.create({
        data: { editionKey: `e2e-${randomUUID()}`, platformGameId },
        select: { id: true },
      });
      const onProduct = { status: 400, code: 'COLLECTION_RELEASE_NEEDS_GAME' };
      const onGame = { status: 400, code: 'COLLECTION_VERSION_NEEDS_PRODUCT' };

      expectErrorEnvelope(await add(owner, { copy: { releaseId: release.id }, productId }), onProduct);
      expectErrorEnvelope(await add(owner, { copy: { productVersionId: versionId }, platformGameId }), onGame);
      expect(await held(owner.user.id)).toEqual([]);

      const { id: productEntry } = await added(owner, { productId });
      const { id: gameEntry } = await added(owner, { platformGameId });
      const before = await held(owner.user.id);

      expectErrorEnvelope(await addCopy(owner, productEntry, { releaseId: release.id }), onProduct);
      expectErrorEnvelope(await addCopy(owner, gameEntry, { productVersionId: versionId }), onGame);
      const [productCopy, gameCopy] = [await onlyCopyOf(productEntry), await onlyCopyOf(gameEntry)];
      expectErrorEnvelope(await patchCopy(owner, productEntry, productCopy, { releaseId: release.id }), onProduct);
      expectErrorEnvelope(await patchCopy(owner, gameEntry, gameCopy, { productVersionId: versionId }), onGame);
      expect((await held(owner.user.id)).map(({ copies }) => copies)).toEqual(before.map(({ copies }) => copies));
    });

    // One answer for each, so an id never says that someone else's version is
    // there.
    it('answers a version that is missing, deleted or another product’s with PRODUCT_VERSION_NOT_FOUND', async () => {
      const owner = await actors.user();
      const { productId, versionId } = await arrangeProduct(owner, Reach.Private);
      const other = await arrangeProduct(owner, Reach.Private);
      const deleted = await addVersion(productId, 'e2e deleted version');
      await db.client.product.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
      const refused = { status: 404, code: 'PRODUCT_VERSION_NOT_FOUND' };
      const bad = ['no-such-version', deleted.id, other.versionId, productId];

      for (const productVersionId of bad) {
        expectErrorEnvelope(await add(owner, { copy: { productVersionId }, productId }), refused);
      }

      expect(await held(owner.user.id)).toEqual([]);

      const { id } = await added(owner, { copy: { productVersionId: versionId }, productId });
      for (const productVersionId of bad) {
        expectErrorEnvelope(await addCopy(owner, id, { productVersionId }), refused);
        expectErrorEnvelope(await patchCopy(owner, id, await onlyCopyOf(id), { productVersionId }), refused);
      }
    });

    // Owning the product doesn't open versions its creator adds after making
    // it Private. What the copy names already, and its history, stay the
    // owner's.
    it('refuses a new version the owner can’t read, and leaves them the one their copy names', async () => {
      const [owner, creator] = await Promise.all([actors.user(), actors.user()]);
      const { productId, versionId, versionTitle } = await arrangeProduct(creator, Reach.Public);
      const { id } = await added(owner, { copy: { productVersionId: versionId }, productId });
      const copyId = await onlyCopyOf(id);

      await setProductReach(productId, Reach.Private);
      const later = await addVersion(productId, 'e2e later version');
      const refused = { status: 404, code: 'PRODUCT_VERSION_NOT_FOUND' };

      expectErrorEnvelope(await patchCopy(owner, id, copyId, { productVersionId: later.id }), refused);
      expectErrorEnvelope(await addCopy(owner, id, { productVersionId: later.id }), refused);

      const kept = copyEnvelope(
        await patchCopy(owner, id, copyId, { note: 'Signed', productVersionId: versionId }).expect(200),
        'PATCH the copy, sending the version it names',
      );
      expect(kept).toMatchObject({ note: 'Signed', productVersion: { title: versionTitle } });

      const cleared = copyEnvelope(
        await patchCopy(owner, id, copyId, { productVersionId: null }).expect(200),
        'PATCH the copy, clearing its version',
      );
      expect(cleared.productVersion).toBeNull();
      expect(await restoreNewest(owner, id, copyId)).toMatchObject({ productVersion: { id: versionId } });
    });

    it('is corrected, kept as a revision, and restored while it is there', async () => {
      const owner = await actors.user();
      const { productId, versionId } = await arrangeProduct(owner, Reach.Private);
      const { id: second } = await addVersion(productId, 'e2e second version');
      const { id } = await added(owner, { copy: { productVersionId: versionId }, productId });
      const copyId = await onlyCopyOf(id);

      const corrected = copyEnvelope(
        await patchCopy(owner, id, copyId, { productVersionId: second }).expect(200),
        'PATCH the copy’s version',
      );
      expect(corrected).toMatchObject({ productVersion: { id: second, title: 'e2e second version' } });
      expect((await revisionsOf(owner, id, copyId)).map(({ values }) => values.productVersion?.id)).toEqual([
        versionId,
      ]);
      expect(await restoreNewest(owner, id, copyId)).toMatchObject({ productVersion: { id: versionId } });

      // The newest revision now names the second version. Once that is
      // deleted, the list and the restore both say none.
      await db.client.product.update({ where: { id: second }, data: { deletedAt: new Date() } });
      expect((await revisionsOf(owner, id, copyId))[0]?.values.productVersion).toBeNull();
      expect(await restoreNewest(owner, id, copyId)).toMatchObject({ productVersion: null });
    });

    it('stays on the copy when an earlier revision is restored after the version is deleted', async () => {
      const owner = await actors.user();
      const { productId, versionId, versionTitle } = await arrangeProduct(owner, Reach.Private);
      const { id } = await added(owner, { copy: { productVersionId: versionId }, productId });
      const copyId = await onlyCopyOf(id);
      await db.client.product.update({ where: { id: versionId }, data: { deletedAt: new Date() } });

      // The only copy, so this removes the entry and the restore brings it back.
      await request(baseUrl)
        .delete(`${copiesPath(id)}/${copyId}`)
        .set(owner.headers)
        .expect(200);

      const [revision] = await revisionsOf(owner, id, copyId);
      expect(revision?.values.productVersion).toMatchObject({ id: versionId, title: versionTitle });
      expect(await restoreNewest(owner, id, copyId)).toMatchObject({
        productVersion: { id: versionId, title: versionTitle },
        removedAt: null,
      });
    });

    it('stays on the copy when another field is changed after the version is deleted', async () => {
      const owner = await actors.user();
      const { productId, versionId, versionTitle } = await arrangeProduct(owner, Reach.Private);
      const { id } = await added(owner, { copy: { productVersionId: versionId }, productId });
      await db.client.product.update({ where: { id: versionId }, data: { deletedAt: new Date() } });

      const patched = copyEnvelope(
        await patchCopy(owner, id, await onlyCopyOf(id), { note: 'Worn' }).expect(200),
        'PATCH the copy’s note',
      );

      expect(patched).toMatchObject({ note: 'Worn', productVersion: { title: versionTitle } });
    });
  });
});
