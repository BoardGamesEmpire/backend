import { GameMedium, GameRemovalReason, Reach } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangePlatformGame } from '../list/list-fixtures';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import {
  copyEnvelope,
  listCollectionsEnvelope,
  listCopiesEnvelope,
  listRevisionsEnvelope,
  ownerRowCopies,
  publicRowCopies,
  readCollectionEnvelope,
} from './game-collection-wire';

/**
 * The store a digital copy was bought from, over the real routes (#933).
 *
 * A digital copy names a store from `GET /stores`; a physical copy names
 * none. The store is set and cleared on each add of a copy and on its edit.
 * A server admin may retire a store: a copy that names it keeps it, and an edit
 * that leaves it as it is passes, but no copy newly chooses it. A revision
 * keeps the copy's store, and restoring it puts the store back, retired since
 * or not. Both collection lists filter by `?storeId=`, matching entries with
 * an owned copy from that store.
 *
 * The between-test reset re-seeds the stores, so their ids change from test
 * to test: each test finds a seeded store by its key.
 */
describe('the store of a collection copy (#933)', () => {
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

  const copiesPath = (entryId: string) => `${COLLECTIONS_PATH}/${entryId}/copies`;

  /** A seeded store as a copy shows it, found by its key: ids change with every reset. */
  const seededStore = async (key: string): Promise<{ id: string; name: string }> =>
    db.client.store.findUniqueOrThrow({ where: { key }, select: { id: true, name: true } });

  /** Retires a store as a server admin's retirement would, straight in the database. */
  const retire = async (storeId: string) => {
    await db.client.store.update({ where: { id: storeId }, data: { retiredAt: new Date() } });
  };

  const addEntry = (caller: SessionActor, body: Record<string, unknown>) =>
    request(baseUrl).post(COLLECTIONS_PATH).set(caller.headers).send(body);

  const addCopy = (caller: SessionActor, entryId: string, body: Record<string, unknown>) =>
    request(baseUrl).post(copiesPath(entryId)).set(caller.headers).send(body);

  const editCopy = (caller: SessionActor, entryId: string, copyId: string, body: Record<string, unknown>) =>
    request(baseUrl)
      .patch(`${copiesPath(entryId)}/${copyId}`)
      .set(caller.headers)
      .send(body);

  /** The store a copy names in the database: its id, or null. */
  const storeIdOf = async (copyId: string) =>
    (await db.client.collectionCopy.findUniqueOrThrow({ where: { id: copyId }, select: { storeId: true } })).storeId;

  /** When the user last edited the copy, as the database holds it. */
  const editedByUserAtOf = async (copyId: string) =>
    (await db.client.collectionCopy.findUniqueOrThrow({ where: { id: copyId }, select: { editedByUserAt: true } }))
      .editedByUserAt;

  /**
   * An entry of `owner`'s, added through the route with one copy described by
   * `copy`, on a platform game of its own, at `reach` (the default when none).
   */
  const addedEntry = async (
    owner: SessionActor,
    medium: GameMedium,
    copy: Record<string, unknown> = {},
    reach?: Reach,
  ) => {
    const { platformGameId } = await arrangePlatformGame(db.client);
    const description = 'POST /api/game-collections as the owner';
    const { collection } = readCollectionEnvelope(
      await addEntry(owner, { platformGameId, medium, copy, ...(reach === undefined ? {} : { reach }) }).expect(201),
      description,
    );
    const [only] = ownerRowCopies(collection, description);
    if (only === undefined) {
      throw new Error(`${description}: the new entry ${collection.id} carried no copy`);
    }

    return { entryId: collection.id, copy: only };
  };

  it('a digital copy added with a store reads it back on the copy routes and the entry (#933)', async () => {
    const owner = await actors.user();
    const steam = await seededStore('steam');
    const gog = await seededStore('gog');

    // A store and where the copy came from, in the user's words, are two
    // facts, and a copy may carry both.
    const { entryId, copy: first } = await addedEntry(owner, GameMedium.Digital, {
      storeId: steam.id,
      acquiredFrom: 'A gift card',
    });
    expect(first).toMatchObject({ store: steam, acquiredFrom: 'A gift card' });

    const second = copyEnvelope(
      await addCopy(owner, entryId, { storeId: gog.id }).expect(201),
      'POST /api/game-collections/:id/copies as the owner',
    );
    expect(second.store).toEqual(gog);

    const third = copyEnvelope(
      await addCopy(owner, entryId, {}).expect(201),
      'POST /api/game-collections/:id/copies with no store, as the owner',
    );
    expect(third.store).toBeNull();

    const listed = listCopiesEnvelope(
      await request(baseUrl).get(copiesPath(entryId)).set(owner.headers).expect(200),
      'GET /api/game-collections/:id/copies as the owner',
    );
    expect(listed.map(({ id, store }) => ({ id, store }))).toEqual([
      { id: first.id, store: steam },
      { id: second.id, store: gog },
      { id: third.id, store: null },
    ]);

    const byId = 'GET /api/game-collections/:id as the owner';
    const { collection } = readCollectionEnvelope(
      await request(baseUrl).get(`${COLLECTIONS_PATH}/${entryId}`).set(owner.headers).expect(200),
      byId,
    );
    expect(ownerRowCopies(collection, byId).map(({ store }) => store)).toEqual([steam, gog, null]);
  });

  // Null names no store, as leaving it out does, so each add takes it and the
  // copy names none (#933).
  it('storeId null on each add is accepted and the copy names no store (#933)', async () => {
    const owner = await actors.user();
    const { entryId, copy: first } = await addedEntry(owner, GameMedium.Digital, { storeId: null });
    expect(first.store).toBeNull();
    expect(await storeIdOf(first.id)).toBeNull();

    const second = copyEnvelope(
      await addCopy(owner, entryId, { storeId: null }).expect(201),
      'POST /api/game-collections/:id/copies with storeId null, as the owner',
    );
    expect(second.store).toBeNull();
    expect(await storeIdOf(second.id)).toBeNull();
  });

  // The copy is described before the entry is written, so the refusal leaves
  // neither an entry nor a copy behind.
  it('POST /game-collections with a physical copy and a store answers COLLECTION_STORE_PHYSICAL and adds nothing (#933)', async () => {
    const owner = await actors.user();
    const steam = await seededStore('steam');
    const { platformGameId } = await arrangePlatformGame(db.client);

    expectErrorEnvelope(
      await addEntry(owner, { platformGameId, medium: GameMedium.Physical, copy: { storeId: steam.id } }),
      { status: 400, code: 'COLLECTION_STORE_PHYSICAL' },
    );

    expect(await db.client.gameCollection.count({ where: { userId: owner.user.id } })).toBe(0);
    expect(await db.client.collectionCopy.count({ where: { entry: { userId: owner.user.id } } })).toBe(0);

    // The control: the same add without the store adds the game.
    await addEntry(owner, { platformGameId, medium: GameMedium.Physical, copy: {} }).expect(201);
    expect(await db.client.gameCollection.count({ where: { userId: owner.user.id } })).toBe(1);
  });

  it("a physical entry's copy add and edit refuse a store with COLLECTION_STORE_PHYSICAL (#933)", async () => {
    const owner = await actors.user();
    const steam = await seededStore('steam');
    const { entryId, copy } = await addedEntry(owner, GameMedium.Physical);

    expectErrorEnvelope(await addCopy(owner, entryId, { storeId: steam.id }), {
      status: 400,
      code: 'COLLECTION_STORE_PHYSICAL',
    });
    expectErrorEnvelope(await editCopy(owner, entryId, copy.id, { storeId: steam.id }), {
      status: 400,
      code: 'COLLECTION_STORE_PHYSICAL',
    });
    expect(await db.client.collectionCopy.findMany({ where: { entryId }, select: { storeId: true } })).toEqual([
      { storeId: null },
    ]);

    // Null names no store, so a physical copy takes it.
    await editCopy(owner, entryId, copy.id, { storeId: null }).expect(200);
  });

  it('a store that does not exist answers STORE_NOT_FOUND on each add and the edit (#933)', async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);
    const notFound = { status: 404, code: 'STORE_NOT_FOUND' };

    expectErrorEnvelope(
      await addEntry(owner, { platformGameId, medium: GameMedium.Digital, copy: { storeId: 'no-such-store' } }),
      notFound,
    );
    expect(await db.client.gameCollection.count({ where: { userId: owner.user.id } })).toBe(0);

    const { entryId, copy } = await addedEntry(owner, GameMedium.Digital);
    expectErrorEnvelope(await addCopy(owner, entryId, { storeId: 'no-such-store' }), notFound);
    expectErrorEnvelope(await editCopy(owner, entryId, copy.id, { storeId: 'no-such-store' }), notFound);
    expect(await db.client.collectionCopy.count({ where: { entryId } })).toBe(1);
    expect(await storeIdOf(copy.id)).toBeNull();
  });

  it('PATCH clears a store with null (#933)', async () => {
    const owner = await actors.user();
    const steam = await seededStore('steam');
    const { entryId, copy } = await addedEntry(owner, GameMedium.Digital, { storeId: steam.id });
    expect(copy.store).toEqual(steam);

    const edited = copyEnvelope(
      await editCopy(owner, entryId, copy.id, { storeId: null }).expect(200),
      'PATCH /api/game-collections/:id/copies/:copyId as the owner',
    );

    expect(edited.store).toBeNull();
    expect(await storeIdOf(copy.id)).toBeNull();
  });

  // A copy keeps the store it names when the store is retired, so an edit
  // that leaves the store as it is, or sends it back unchanged, passes; only
  // a retired store newly chosen is refused (#933).
  it('PATCH of a copy whose store was retired since passes when it leaves the store unchanged, and is refused when it chooses a retired store (#933)', async () => {
    const owner = await actors.user();
    const steam = await seededStore('steam');
    const gog = await seededStore('gog');
    const { entryId, copy } = await addedEntry(owner, GameMedium.Digital, { storeId: steam.id });
    await retire(steam.id);

    const noted = copyEnvelope(
      await editCopy(owner, entryId, copy.id, { note: 'Bought on sale' }).expect(200),
      'PATCH /api/game-collections/:id/copies/:copyId leaving the store out',
    );
    expect(noted).toMatchObject({ note: 'Bought on sale', store: steam });

    const resent = copyEnvelope(
      await editCopy(owner, entryId, copy.id, { storeId: steam.id, note: 'Bought on a sale' }).expect(200),
      'PATCH /api/game-collections/:id/copies/:copyId sending the same store back',
    );
    expect(resent).toMatchObject({ note: 'Bought on a sale', store: steam });

    await retire(gog.id);
    expectErrorEnvelope(await editCopy(owner, entryId, copy.id, { storeId: gog.id }), {
      status: 409,
      code: 'STORE_RETIRED',
    });
    expect(await storeIdOf(copy.id)).toBe(steam.id);

    // Another copy can't newly choose the retired store the first one keeps.
    expectErrorEnvelope(await addCopy(owner, entryId, { storeId: steam.id }), { status: 409, code: 'STORE_RETIRED' });
    expect(await db.client.collectionCopy.count({ where: { entryId } })).toBe(1);

    // Nor can a new entry's copy.
    const { platformGameId } = await arrangePlatformGame(db.client);
    expectErrorEnvelope(
      await addEntry(owner, { platformGameId, medium: GameMedium.Digital, copy: { storeId: steam.id } }),
      { status: 409, code: 'STORE_RETIRED' },
    );
    expect(await db.client.gameCollection.count({ where: { userId: owner.user.id } })).toBe(1);
  });

  // A store change is the user's word on the copy, like any edit of it, so a
  // sync leaves the copy as the user left it (#933).
  it('a store change stamps editedByUserAt (#933)', async () => {
    const owner = await actors.user();
    const steam = await seededStore('steam');
    const { entryId, copy } = await addedEntry(owner, GameMedium.Digital);
    expect(await editedByUserAtOf(copy.id)).toBeNull();

    const edited = copyEnvelope(
      await editCopy(owner, entryId, copy.id, { storeId: steam.id }).expect(200),
      'PATCH /api/game-collections/:id/copies/:copyId choosing a store',
    );

    expect(edited.store).toEqual(steam);
    expect(await editedByUserAtOf(copy.id)).toEqual(expect.any(Date));
  });

  // A revision keeps the copy's store, and a restore puts it back even when
  // it was retired since: it is the user's own history, not a new choice
  // (#933).
  it('restoring a revision puts its store back, even one retired since (#933)', async () => {
    const owner = await actors.user();
    const steam = await seededStore('steam');
    const gog = await seededStore('gog');
    const { entryId, copy } = await addedEntry(owner, GameMedium.Digital, { storeId: steam.id });

    await editCopy(owner, entryId, copy.id, { storeId: gog.id }).expect(200);
    await retire(steam.id);

    const revisionsPath = `${copiesPath(entryId)}/${copy.id}/revisions`;
    const listed = 'GET /api/game-collections/:id/copies/:copyId/revisions as the owner';
    const [first, ...others] = listRevisionsEnvelope(
      await request(baseUrl).get(revisionsPath).set(owner.headers).expect(200),
      listed,
    );
    if (first === undefined) {
      throw new Error(`${listed}: the store change kept no revision`);
    }

    expect(others).toEqual([]);
    // The revision shows its store as the copy does, retired since or not.
    expect(first.values.store).toEqual(steam);

    const restored = copyEnvelope(
      await request(baseUrl).post(`${revisionsPath}/${first.id}/restore`).set(owner.headers).send().expect(200),
      'POST /api/game-collections/:id/copies/:copyId/revisions/:revisionId/restore as the owner',
    );

    expect(restored.store).toEqual(steam);
    expect(await storeIdOf(copy.id)).toBe(steam.id);

    // The restore kept the store it replaced as a revision of its own, so it
    // can be undone.
    const after = listRevisionsEnvelope(
      await request(baseUrl).get(revisionsPath).set(owner.headers).expect(200),
      listed,
    );
    expect(after.map(({ values }) => values.store)).toEqual([gog, steam]);
  });

  /** The entry ids and total of a list page, ids sorted, so a test reads which entries matched. */
  const matched = async (response: request.Test, description: string) => {
    const { collections, total } = listCollectionsEnvelope(await response.expect(200), description);

    return { ids: collections.map(({ id }) => id).sort(), total };
  };

  const listOwn = (caller: SessionActor, query: Record<string, string>) =>
    request(baseUrl).get(COLLECTIONS_PATH).query(query).set(caller.headers);

  const listUser = (caller: SessionActor, userId: string, query: Record<string, string>) =>
    request(baseUrl).get(`/api/users/${userId}/game-collections`).query(query).set(caller.headers);

  it('storeId filters my collection to entries with an owned copy from that store (#933)', async () => {
    const owner = await actors.user();
    const other = await actors.user();
    const steam = await seededStore('steam');
    const gog = await seededStore('gog');

    const onSteam = await addedEntry(owner, GameMedium.Digital, { storeId: steam.id });
    const onGog = await addedEntry(owner, GameMedium.Digital, { storeId: gog.id });
    const onBoth = await addedEntry(owner, GameMedium.Digital, { storeId: gog.id });
    await addCopy(owner, onBoth.entryId, { storeId: steam.id }).expect(201);
    const noStore = await addedEntry(owner, GameMedium.Digital);
    const physical = await addedEntry(owner, GameMedium.Physical);
    // Another user's Steam copy is no entry of mine.
    await addedEntry(other, GameMedium.Digital, { storeId: steam.id });

    const steamOnly = 'GET /api/game-collections?storeId=<Steam> as the owner';
    expect(await matched(listOwn(owner, { storeId: steam.id }), steamOnly)).toEqual({
      ids: [onSteam.entryId, onBoth.entryId].sort(),
      total: 2,
    });
    expect(
      await matched(listOwn(owner, { storeId: gog.id }), 'GET /api/game-collections?storeId=<GOG> as the owner'),
    ).toEqual({ ids: [onGog.entryId, onBoth.entryId].sort(), total: 2 });

    // A store id that names no store matches nothing: it is a filter, not a
    // lookup, so it answers an empty page rather than STORE_NOT_FOUND.
    expect(
      await matched(listOwn(owner, { storeId: 'no-such-store' }), 'GET /api/game-collections?storeId=<unknown>'),
    ).toEqual({ ids: [], total: 0 });

    // The control: without the filter every entry is listed.
    expect(await matched(listOwn(owner, {}), 'GET /api/game-collections as the owner')).toEqual({
      ids: [onSteam.entryId, onGog.entryId, onBoth.entryId, noStore.entryId, physical.entryId].sort(),
      total: 5,
    });

    // An empty storeId names no store, so it is refused, not read as no filter.
    expectErrorEnvelope(await listOwn(owner, { storeId: '' }), { status: 400, code: null });
  });

  // The filter narrows what the reader may already see; it never widens it.
  // A Private entry from the store stays out of a stranger's page and its
  // total (#933).
  it("storeId filters another user's collection the same way, within what the reader may see (#933)", async () => {
    const owner = await actors.user();
    const stranger = await actors.user();
    const steam = await seededStore('steam');
    const gog = await seededStore('gog');

    const publicOnSteam = await addedEntry(owner, GameMedium.Digital, { storeId: steam.id }, Reach.Public);
    const privateOnSteam = await addedEntry(owner, GameMedium.Digital, { storeId: steam.id }, Reach.Private);
    await addedEntry(owner, GameMedium.Digital, { storeId: gog.id }, Reach.Public);

    const asStranger = 'GET /api/users/:userId/game-collections?storeId=<Steam> as a stranger';
    const strangerPage = listCollectionsEnvelope(
      await listUser(stranger, owner.user.id, { storeId: steam.id }).expect(200),
      asStranger,
    );
    expect({ ids: strangerPage.collections.map(({ id }) => id), total: strangerPage.total }).toEqual({
      ids: [publicOnSteam.entryId],
      total: 1,
    });
    const [row] = strangerPage.collections;
    if (row === undefined) {
      throw new Error(`${asStranger}: the page carried no row`);
    }

    expect(publicRowCopies(row, asStranger).map(({ store }) => store)).toEqual([steam]);

    // The control: the owner, reading through the same route, sees both of
    // their Steam entries, so the Private one matches the filter.
    expect(
      await matched(
        listUser(owner, owner.user.id, { storeId: steam.id }),
        'GET /api/users/:userId/game-collections?storeId=<Steam> as the owner',
      ),
    ).toEqual({ ids: [publicOnSteam.entryId, privateOnSteam.entryId].sort(), total: 2 });
  });

  // A copy removed or taken back no longer says where the user has the game,
  // so only an owned copy matches the filter (#933).
  it('an entry whose Steam copy was removed or taken back does not match the Steam filter (#933)', async () => {
    const owner = await actors.user();
    const stranger = await actors.user();
    const steam = await seededStore('steam');
    const gog = await seededStore('gog');

    // The Steam copy is removed; the entry stays owned through a copy with no store.
    const removed = await addedEntry(owner, GameMedium.Digital, { storeId: steam.id }, Reach.Public);
    await addCopy(owner, removed.entryId, {}).expect(201);
    await request(baseUrl)
      .delete(`${copiesPath(removed.entryId)}/${removed.copy.id}`)
      .query({ reason: GameRemovalReason.Sold })
      .set(owner.headers)
      .expect(200);

    // The Steam copy is taken back; the entry stays owned through its GOG copy.
    const takenBack = await addedEntry(owner, GameMedium.Digital, { storeId: gog.id }, Reach.Public);
    const steamCopy = copyEnvelope(
      await addCopy(owner, takenBack.entryId, { storeId: steam.id }).expect(201),
      'POST /api/game-collections/:id/copies with Steam, as the owner',
    );
    await request(baseUrl)
      .post(`${copiesPath(takenBack.entryId)}/${steamCopy.id}/retraction`)
      .set(owner.headers)
      .expect(200);

    const owned = await addedEntry(owner, GameMedium.Digital, { storeId: steam.id }, Reach.Public);

    // Both Steam copies are still in the database, removed or taken back.
    expect(
      await db.client.collectionCopy.count({
        where: { storeId: steam.id, entryId: { in: [removed.entryId, takenBack.entryId] } },
      }),
    ).toBe(2);

    for (const [response, description] of [
      [listOwn(owner, { storeId: steam.id }), 'GET /api/game-collections?storeId=<Steam> as the owner'],
      [
        listUser(stranger, owner.user.id, { storeId: steam.id }),
        'GET /api/users/:userId/game-collections?storeId=<Steam> as a stranger',
      ],
    ] as const) {
      expect({ description, ...(await matched(response, description)) }).toEqual({
        description,
        ids: [owned.entryId],
        total: 1,
      });
    }

    // The control: both entries are still listed, and the taken-back one
    // matches its GOG copy.
    expect(
      await matched(listOwn(owner, { storeId: gog.id }), 'GET /api/game-collections?storeId=<GOG> as the owner'),
    ).toEqual({ ids: [takenBack.entryId], total: 1 });
    expect((await matched(listOwn(owner, {}), 'GET /api/game-collections as the owner')).ids).toEqual(
      [removed.entryId, takenBack.entryId, owned.entryId].sort(),
    );
  });
});
