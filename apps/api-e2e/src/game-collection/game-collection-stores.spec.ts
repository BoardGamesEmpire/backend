import { GameMedium } from '@bge/database';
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
  listCopiesEnvelope,
  listRevisionsEnvelope,
  ownerRowCopies,
  readCollectionEnvelope,
} from './game-collection-wire';

/**
 * The store a digital copy was bought from, over the real routes (#933).
 *
 * A digital copy names a store from `GET /stores`; a physical copy names
 * none. The store is set and cleared on each add of a copy and on its edit.
 * An admin may retire a store: a copy that names it keeps it, and an edit
 * that leaves it as it is passes, but no copy newly chooses it. A revision
 * keeps the copy's store, and restoring it puts the store back, retired since
 * or not.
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

  /** Retires a store as an admin's retirement would, straight in the database. */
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

  /** An entry of `owner`'s, added through the route with one copy described by `copy`, on a platform game of its own. */
  const addedEntry = async (owner: SessionActor, medium: GameMedium, copy: Record<string, unknown> = {}) => {
    const { platformGameId } = await arrangePlatformGame(db.client);
    const description = 'POST /api/game-collections as the owner';
    const { collection } = readCollectionEnvelope(
      await addEntry(owner, { platformGameId, medium, copy }).expect(201),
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
});
