import { GameMedium, QuotaScope, Reach } from '@bge/database';
import type { Actors, AuthenticatedActor, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangePlatformGame } from '../list/list-fixtures';
import { requireBaseUrl } from '../support/e2e-env';
import { expectBackendsQueuedBehind, expectLockWaiter, withBarrier } from '../support/lock-barrier';
import { quotaAdvisoryKey, quotaLockStatement } from '../support/quota-lock';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeCollectionEntry } from './game-collection-fixtures';
import { copyEnvelope, listRevisionsEnvelope, readCollectionEnvelope } from './game-collection-wire';

const RESOURCE = 'collection_entry_count';
const COLLECTIONS_PATH = '/api/game-collections';

/**
 * How many entries a user's collection may hold (#1933): a quota resource
 * counting, at `User` scope, their entries that aren't removed. Past a hard
 * quota every write that would add one, or bring a removed one back, answers
 * 402 and changes nothing. No row means no quota.
 *
 * Each test gives its own user a quota of their own. A default quota would
 * limit every other suite's collections as well.
 */
describe('collection quota (#1933)', () => {
  const baseUrl = requireBaseUrl(process.env);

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

  const add = (owner: AuthenticatedActor, platformGameId: string, body: Record<string, unknown> = {}) =>
    request(baseUrl)
      .post(COLLECTIONS_PATH)
      .set(owner.headers)
      .send({ platformGameId, medium: GameMedium.Physical, ...body });

  const removeEntry = (owner: AuthenticatedActor, entryId: string) =>
    request(baseUrl).delete(`${COLLECTIONS_PATH}/${entryId}`).set(owner.headers);

  const addCopy = (owner: AuthenticatedActor, entryId: string) =>
    request(baseUrl).post(copiesPath(entryId)).set(owner.headers).send({});

  const removeCopy = (owner: AuthenticatedActor, entryId: string, copyId: string) =>
    request(baseUrl)
      .delete(`${copiesPath(entryId)}/${copyId}`)
      .set(owner.headers);

  const newPlatformGame = async () => (await arrangePlatformGame(db.client)).platformGameId;

  const addedEntry = async (owner: AuthenticatedActor, platformGameId: string): Promise<string> =>
    readCollectionEnvelope(await add(owner, platformGameId).expect(201), `POST ${COLLECTIONS_PATH}`).collection.id;

  /** A quota of `limit` collection entries for one user, a hard one unless told. */
  const setQuota = (userId: string, limit: number, { softOverage = false }: { softOverage?: boolean } = {}) =>
    db.client.quota.create({
      data: { scope: QuotaScope.User, scopeId: userId, resource: RESOURCE, limit: BigInt(limit), softOverage },
    });

  const liveOf = (owner: SessionActor) =>
    db.client.gameCollection.count({ where: { userId: owner.user.id, deletedAt: null } });

  const onlyCopyOf = async (entryId: string) =>
    (await db.client.collectionCopy.findFirstOrThrow({ where: { entryId }, select: { id: true } })).id;

  /** Everything a write of the entry could change. */
  const stateOf = (entryId: string) =>
    db.client.gameCollection.findUniqueOrThrow({
      where: { id: entryId },
      include: { copies: { orderBy: { id: 'asc' }, include: { revisions: { orderBy: { id: 'asc' } } } } },
    });

  it('refuses a new entry past the limit with 402, naming the quota, and writes nothing', async () => {
    const owner = await actors.user();
    await setQuota(owner.user.id, 1);
    await addedEntry(owner, await newPlatformGame());

    const refused = await add(owner, await newPlatformGame(), { rating: 7 }).expect(402);

    expect(refused.body).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      message: 'The limit on entries in this collection has been reached.',
      resource: RESOURCE,
      scope: QuotaScope.User,
      limit: '1',
      currentUsage: '1',
      attemptedAmount: '1',
    });
    expect(await db.client.gameCollection.count({ where: { userId: owner.user.id } })).toBe(1);
  });

  it('counts one game on two platforms as two entries', async () => {
    const owner = await actors.user();
    await setQuota(owner.user.id, 2);
    const first = await arrangePlatformGame(db.client);
    const second = await arrangePlatformGame(db.client, { gameId: first.gameId });

    await addedEntry(owner, first.platformGameId);
    await addedEntry(owner, second.platformGameId);

    const refused = await add(owner, await newPlatformGame()).expect(402);
    expect(refused.body).toMatchObject({ limit: '2', currentUsage: '2' });
  });

  it('frees a place when an entry is removed', async () => {
    const owner = await actors.user();
    await setQuota(owner.user.id, 1);
    const entryId = await addedEntry(owner, await newPlatformGame());
    const wanted = await newPlatformGame();
    // Full before the removal, so the 201 after it is the place it freed.
    await add(owner, wanted).expect(402);

    await removeEntry(owner, entryId).expect(200);

    await addedEntry(owner, wanted);
  });

  /**
   * Every way back into a collection for a removed entry. Each case arranges
   * the entry and answers the request that would bring it back. The collection
   * is then filled, and the request sent.
   */
  describe('a removed entry at the limit', () => {
    type Comeback = (owner: SessionActor) => Promise<{ entryId: string; send: () => request.Test }>;

    const cases: [string, Comeback][] = [
      [
        'adding the game again',
        async (owner) => {
          const platformGameId = await newPlatformGame();
          const entryId = await addedEntry(owner, platformGameId);
          await removeEntry(owner, entryId).expect(200);

          return { entryId, send: () => add(owner, platformGameId, { favorite: true }) };
        },
      ],
      [
        'adding a copy',
        async (owner) => {
          const entryId = await addedEntry(owner, await newPlatformGame());
          await removeEntry(owner, entryId).expect(200);

          return { entryId, send: () => addCopy(owner, entryId) };
        },
      ],
      [
        'restoring a copy',
        async (owner) => {
          const entryId = await addedEntry(owner, await newPlatformGame());
          const copyId = await onlyCopyOf(entryId);
          await removeCopy(owner, entryId, copyId).expect(200);
          const revisionsPath = `${copiesPath(entryId)}/${copyId}/revisions`;
          // What the copy said before its removal.
          const [owned] = listRevisionsEnvelope(
            await request(baseUrl).get(revisionsPath).set(owner.headers).expect(200),
            'GET /api/game-collections/:id/copies/:copyId/revisions',
          );

          return {
            entryId,
            send: () => request(baseUrl).post(`${revisionsPath}/${owned.id}/restore`).set(owner.headers),
          };
        },
      ],
      [
        'undoing a take-back',
        async (owner) => {
          const entryId = await addedEntry(owner, await newPlatformGame());
          const takenBack = await onlyCopyOf(entryId);
          const { id: other } = copyEnvelope(await addCopy(owner, entryId).expect(201), 'POST …/copies');
          const retractionPath = `${copiesPath(entryId)}/${takenBack}/retraction`;
          await request(baseUrl).post(retractionPath).set(owner.headers).expect(200);
          await removeCopy(owner, entryId, other).expect(200);

          return { entryId, send: () => request(baseUrl).delete(retractionPath).set(owner.headers) };
        },
      ],
    ];

    it.each(cases)('stays removed: %s answers 402 and changes nothing', async (_name, arrange) => {
      const owner = await actors.user();
      const { entryId, send } = await arrange(owner);
      await setQuota(owner.user.id, 1);
      const filler = await addedEntry(owner, await newPlatformGame());
      const before = await stateOf(entryId);
      expect(before.deletedAt).not.toBeNull();

      const refused = await send();

      expect(refused.status).toBe(402);
      expect(refused.body).toMatchObject({ code: 'QUOTA_EXCEEDED', resource: RESOURCE, limit: '1' });
      expect(await stateOf(entryId)).toEqual(before);

      // The same request brings the entry back once there is room, so it was
      // the quota that refused it.
      await removeEntry(owner, filler).expect(200);
      expect((await send()).ok).toBe(true);
      expect((await stateOf(entryId)).deletedAt).toBeNull();
    });
  });

  it('lets a user over a lowered limit edit, rate, add again and add a copy to what they own', async () => {
    const owner = await actors.user();
    const platformGameId = await newPlatformGame();
    const entryId = await addedEntry(owner, platformGameId);
    await arrangeCollectionEntry(db.client, owner.user.id, Reach.Private);
    await setQuota(owner.user.id, 1);

    await request(baseUrl)
      .patch(`${COLLECTIONS_PATH}/${entryId}`)
      .set(owner.headers)
      .send({ comment: 'Still mine', rating: 8 })
      .expect(200);
    await request(baseUrl)
      .post(`${COLLECTIONS_PATH}/${entryId}/ratings`)
      .set(owner.headers)
      .send({ occurredOn: '2015', rating: 5 })
      .expect(201);
    await add(owner, platformGameId, { favorite: true }).expect(201);
    await addCopy(owner, entryId).expect(201);

    expect(await stateOf(entryId)).toMatchObject({ comment: 'Still mine', favorite: true, rating: 8 });
    expect(await db.client.collectionCopy.count({ where: { entryId } })).toBe(2);
  });

  /**
   * Two first adds in flight with one place left. The barrier holds the
   * owner's quota lock, so both are queued on it before either can count, and
   * only the lock decides who takes the last place.
   */
  describe('two adds for one place', () => {
    const raceForOnePlace = async (platformGameIds: readonly [string, string]) => {
      const owner = await actors.user();
      await setQuota(owner.user.id, 1);

      return withBarrier(async (barrier) => {
        const { holder } = barrier;

        await holder.begin();
        await holder.query(quotaLockStatement.text, [quotaAdvisoryKey(RESOURCE, QuotaScope.User, owner.user.id)]);

        // supertest sends nothing until asked, so `then` sends both now.
        const inFlight = platformGameIds.map((id) => add(owner, id).then((response) => response));

        const queued = await expectBackendsQueuedBehind(barrier, {
          heldBy: holder.pid,
          count: 2,
          description: "both adds, at the quota's advisory lock",
        });

        await holder.commit();

        return { owner, queries: queued.map(({ query }) => query), settled: await Promise.all(inFlight) };
      });
    };

    it('adds one of two different games and refuses the other', async () => {
      const { owner, queries, settled } = await raceForOnePlace([await newPlatformGame(), await newPlatformGame()]);

      expect(queries).toEqual([quotaLockStatement.text, quotaLockStatement.text]);
      expect(settled.map(({ status }) => status).sort()).toEqual([201, 402]);
      expect(await liveOf(owner)).toBe(1);
    });

    // The add refused lost the last place to an add of the same game, so the
    // game is in the collection. It runs once more and finds the entry.
    it('answers both adds of one game with its entry', async () => {
      const platformGameId = await newPlatformGame();

      const { owner, settled } = await raceForOnePlace([platformGameId, platformGameId]);

      expect(settled.map(({ status }) => status)).toEqual([201, 201]);
      const [first, second] = settled.map(
        (response) => readCollectionEnvelope(response, `POST ${COLLECTIONS_PATH} (twice at once)`).collection,
      );
      expect(second.id).toBe(first.id);
      expect(await liveOf(owner)).toBe(1);
      expect(await db.client.collectionCopy.count({ where: { entryId: first.id } })).toBe(1);
    });
  });

  /**
   * The deletion of an account holds its user's row, then waits for the user's
   * entries. An add it holds up must not hold the quota's lock meanwhile: an
   * entry coming back would wait for that lock, holding its own row, and the
   * three would deadlock.
   */
  it("holds no quota lock while its owner's account deletion holds up a new entry", async () => {
    const owner = await actors.user();
    await setQuota(owner.user.id, 5);
    const wanted = await newPlatformGame();

    await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner.user.id]);

      // supertest sends nothing until asked, so `then` sends it now.
      const heldUp = add(owner, wanted).then((response) => response);
      await expectLockWaiter(barrier, { heldBy: holder.pid, description: "the add, at its owner's row" });

      const [lock] = await holder.query<{ free: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS free', [
        quotaAdvisoryKey(RESOURCE, QuotaScope.User, owner.user.id),
      ]);
      expect(lock?.free).toBe(true);

      await holder.commit();
      expect((await heldUp).status).toBe(201);
    });
  });

  it('lets an entry past a soft quota through, new or coming back', async () => {
    const owner = await actors.user();
    const platformGameId = await newPlatformGame();
    const entryId = await addedEntry(owner, platformGameId);
    await removeEntry(owner, entryId).expect(200);
    await setQuota(owner.user.id, 0, { softOverage: true });

    await add(owner, platformGameId).expect(201);
    await addedEntry(owner, await newPlatformGame());

    expect(await liveOf(owner)).toBe(2);
  });

  it('limits nobody without a quota', async () => {
    const owner = await actors.user();

    for (let added = 0; added < 3; added++) {
      await addedEntry(owner, await newPlatformGame());
    }

    expect(await liveOf(owner)).toBe(3);
  });
});
