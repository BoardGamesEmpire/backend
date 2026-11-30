import { GameMedium, GameRemovalReason, Reach } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangePlatformGame } from '../list/list-fixtures';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeCollectionEntry } from './game-collection-fixtures';
import {
  copyEnvelope,
  listCopiesEnvelope,
  listRatingsEnvelope,
  ownerRowCopies,
  readCollectionEnvelope,
} from './game-collection-wire';

/**
 * The entry add under a client request id, over the real routes (#1613).
 *
 * `POST /game-collections` takes the key in `copy` and stores it on the copy
 * it makes, so the answer says which copy is the add's. A repeat under the key
 * is a replay: it makes no copy, doesn't acquire a removed entry again, and
 * leaves the entry's own fields as they are.
 *
 * The first two cases pin the key on the answer, the first of them the replay
 * as well. The rest pin the replay, except the add that made no copy: it keeps
 * no key, so its repeat is an ordinary add. An add of an entry still owned makes no copy with
 * or without a key, so a count of copies there doesn't show a replay: the
 * cases that pin one repeat the add on a removed entry, which an add that
 * isn't a replay acquires again, or send a rating, which a replay doesn't
 * write.
 */
describe('the entry add under a client request id (#1613)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const COLLECTIONS_PATH = '/api/game-collections';
  const KEY = 'e2e-entry-add-key';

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

  /** The entry add of `platformGameId` under `KEY`: the answered entry, and its owned copies. */
  const keyedAdd = async (
    owner: SessionActor,
    platformGameId: string,
    { copy, ...fields }: Record<string, unknown> & { readonly copy?: Record<string, unknown> } = {},
  ) => {
    const description = "POST /api/game-collections with a key, as the entry's owner";
    const { collection } = readCollectionEnvelope(
      await request(baseUrl)
        .post(COLLECTIONS_PATH)
        .set(owner.headers)
        .send({ platformGameId, medium: GameMedium.Physical, ...fields, copy: { ...copy, clientRequestId: KEY } })
        .expect(201),
      description,
    );

    return { entry: collection, copies: ownerRowCopies(collection, description) };
  };

  const addCopy = async (owner: SessionActor, entryId: string, body: Record<string, unknown>) =>
    copyEnvelope(
      await request(baseUrl).post(copiesPath(entryId)).set(owner.headers).send(body).expect(201),
      "POST /api/game-collections/:id/copies as the entry's owner",
    );

  /** Every copy of the entry, removed and taken back ones too, as its owner lists them. */
  const listCopies = async (owner: SessionActor, entryId: string) =>
    listCopiesEnvelope(
      await request(baseUrl).get(copiesPath(entryId)).set(owner.headers).expect(200),
      "GET /api/game-collections/:id/copies as the entry's owner",
    );

  const removeEntry = (owner: SessionActor, entryId: string) =>
    request(baseUrl)
      .delete(`${COLLECTIONS_PATH}/${entryId}`)
      .query({ reason: GameRemovalReason.Sold })
      .set(owner.headers)
      .expect(200);

  const setRating = (owner: SessionActor, entryId: string, rating: number) =>
    request(baseUrl).patch(`${COLLECTIONS_PATH}/${entryId}`).set(owner.headers).send({ rating }).expect(200);

  /** Every change of the entry's rating, as the entry's owner lists them. */
  const listRatings = async (owner: SessionActor, entryId: string) =>
    listRatingsEnvelope(
      await request(baseUrl).get(`${COLLECTIONS_PATH}/${entryId}/ratings`).set(owner.headers).expect(200),
      "GET /api/game-collections/:id/ratings as the entry's owner",
    ).map(({ rating }) => rating);

  const copyCount = (entryId: string) => db.client.collectionCopy.count({ where: { entryId } });

  it('a repeated add makes one copy, and the answer says which copy it made', async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);

    const first = await keyedAdd(owner, platformGameId, { copy: { note: 'The first' } });
    const repeat = await keyedAdd(owner, platformGameId, { copy: { note: 'A different body' }, rating: 7 });

    expect(first.copies).toEqual([expect.objectContaining({ clientRequestId: KEY, note: 'The first' })]);
    expect(repeat.entry).toMatchObject({ id: first.entry.id, rating: null });
    expect(repeat.copies).toEqual(first.copies);
    expect(await copyCount(first.entry.id)).toBe(1);
  });

  it("a copy another device added is not the add's", async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);
    const first = await keyedAdd(owner, platformGameId);
    const added = first.copies.map(({ id }) => id);

    const others = await addCopy(owner, first.entry.id, { clientRequestId: 'e2e-another-device' });
    const repeat = await keyedAdd(owner, platformGameId);

    expect(repeat.entry.quantity).toBe(2);
    expect(repeat.copies.map(({ id }) => id).sort()).toEqual([...added, others.id].sort());
    expect(repeat.copies.filter(({ clientRequestId }) => clientRequestId === KEY).map(({ id }) => id)).toEqual(added);
  });

  it('a repeat after the entry was removed does not acquire it again', async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);
    const { entry } = await keyedAdd(owner, platformGameId);
    await removeEntry(owner, entry.id);

    const repeat = await keyedAdd(owner, platformGameId);

    expect(repeat.entry).toMatchObject({ id: entry.id, deletedAt: expect.any(String), quantity: 0 });
    expect(repeat.copies).toEqual([]);
    expect(
      await db.client.collectionCopy.findMany({
        where: { entryId: entry.id },
        select: { removedAt: true, removeReason: true },
      }),
    ).toEqual([{ removedAt: expect.any(Date), removeReason: GameRemovalReason.Sold }]);
    // The answer lists owned copies only: the add's own is in the copies list.
    expect(await listCopies(owner, entry.id)).toEqual([
      expect.objectContaining({ clientRequestId: KEY, removedAt: expect.any(String) }),
    ]);
  });

  it('a repeat after its copy was taken back makes no copy', async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);
    const { entry, copies } = await keyedAdd(owner, platformGameId);
    const [added] = copies;
    if (added === undefined) {
      throw new Error('the add made a copy');
    }

    const second = await addCopy(owner, entry.id, {});
    await request(baseUrl)
      .post(`${copiesPath(entry.id)}/${added.id}/retraction`)
      .set(owner.headers)
      .expect(200);

    const repeat = await keyedAdd(owner, platformGameId);
    expect(repeat.entry).toMatchObject({ id: entry.id, deletedAt: null, quantity: 1 });
    expect(repeat.copies.map(({ id }) => id)).toEqual([second.id]);
    expect(await copyCount(entry.id)).toBe(2);

    // Once the entry is removed too, only the key keeps the repeat from
    // acquiring it again: a copy taken back still holds it.
    await removeEntry(owner, entry.id);
    expect((await keyedAdd(owner, platformGameId)).entry).toMatchObject({
      id: entry.id,
      deletedAt: expect.any(String),
      quantity: 0,
    });
    expect(
      (await listCopies(owner, entry.id)).map(({ id, clientRequestId, retractedAt }) => ({
        id,
        clientRequestId,
        retractedAt,
      })),
    ).toEqual([
      { id: added.id, clientRequestId: KEY, retractedAt: expect.any(String) },
      { id: second.id, clientRequestId: null, retractedAt: null },
    ]);
  });

  it('a repeat does not undo a rating set since', async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);
    const { entry } = await keyedAdd(owner, platformGameId, { rating: 5 });
    await setRating(owner, entry.id, 9);

    const repeat = await keyedAdd(owner, platformGameId, { rating: 5 });

    expect(repeat.entry.rating).toBe(9);
    expect(
      await db.client.gameCollection.findUniqueOrThrow({ where: { id: entry.id }, select: { rating: true } }),
    ).toEqual({ rating: 9 });
    expect(await listRatings(owner, entry.id)).toEqual([5, 9]);
  });

  it('an add that made no copy keeps no key, so its repeat is an ordinary add', async () => {
    const owner = await actors.user();
    const entryId = await arrangeCollectionEntry(db.client, owner.user.id, Reach.Private);
    const { platformGameId } = await db.client.gameCollection.findUniqueOrThrow({
      where: { id: entryId },
      select: { platformGameId: true },
    });

    const first = await keyedAdd(owner, platformGameId, { rating: 5 });
    expect(first.entry).toMatchObject({ id: entryId, quantity: 1, rating: 5 });
    expect(first.copies).toEqual([expect.objectContaining({ clientRequestId: null })]);

    // Still owned, the repeat writes the rating it sends over one set since.
    await setRating(owner, entryId, 9);
    const owned = await keyedAdd(owner, platformGameId, { rating: 5 });
    expect(owned.entry).toMatchObject({ id: entryId, quantity: 1, rating: 5 });
    expect(owned.copies).toEqual(first.copies);
    expect(await listRatings(owner, entryId)).toEqual([5, 9, 5]);

    // Removed, it is acquired again, and the copy the repeat makes holds the key.
    await removeEntry(owner, entryId);
    const repeat = await keyedAdd(owner, platformGameId);

    expect(repeat.entry).toMatchObject({ id: entryId, deletedAt: null, quantity: 1 });
    expect(repeat.copies).toEqual([expect.objectContaining({ clientRequestId: KEY, removedAt: null })]);
    expect((await listCopies(owner, entryId)).map(({ clientRequestId }) => clientRequestId)).toEqual([null, KEY]);
  });

  it("one key is the entry's, shared by both adds and by no other entry", async () => {
    const owner = await actors.user();
    const entryId = await arrangeCollectionEntry(db.client, owner.user.id, Reach.Private);
    const { platformGameId } = await db.client.gameCollection.findUniqueOrThrow({
      where: { id: entryId },
      select: { platformGameId: true },
    });
    const otherEntryId = await arrangeCollectionEntry(db.client, owner.user.id, Reach.Private);
    const other = await db.client.gameCollection.findUniqueOrThrow({
      where: { id: otherEntryId },
      select: { platformGameId: true },
    });

    // The copy add's key is found by the entry add, owned or removed.
    const added = await addCopy(owner, entryId, { clientRequestId: KEY });
    const ids = (await listCopies(owner, entryId)).map(({ id }) => id);
    expect(ids).toHaveLength(2);

    const owned = await keyedAdd(owner, platformGameId, { rating: 7 });
    expect(owned.entry).toMatchObject({ id: entryId, quantity: 2, rating: null });
    expect(owned.copies.filter(({ clientRequestId }) => clientRequestId === KEY).map(({ id }) => id)).toEqual([
      added.id,
    ]);

    await removeEntry(owner, entryId);
    expect((await keyedAdd(owner, platformGameId)).entry).toMatchObject({
      id: entryId,
      deletedAt: expect.any(String),
      quantity: 0,
    });
    expect((await listCopies(owner, entryId)).map(({ id }) => id)).toEqual(ids);

    // Another entry, removed, is looked up too, and the first entry's copy
    // isn't found for it: it is acquired again, with a copy under the key.
    await removeEntry(owner, otherEntryId);
    const otherAdd = await keyedAdd(owner, other.platformGameId);
    expect(otherAdd.entry).toMatchObject({ id: otherEntryId, deletedAt: null, quantity: 1 });
    expect(otherAdd.copies).toEqual([expect.objectContaining({ clientRequestId: KEY })]);

    // There the copy add finds the entry add's copy.
    expect(await addCopy(owner, otherEntryId, { clientRequestId: KEY })).toEqual(otherAdd.copies[0]);
    expect(await copyCount(otherEntryId)).toBe(2);
  });
});
