import { GameMedium, ProductKind, Reach } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { arrangePlatformGame } from '../list/list-fixtures';
import { requireBaseUrl } from '../support/e2e-env';
import { expectLockWaiter, withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { ownerRowCopies, readCollectionEnvelope } from './game-collection-wire';

/**
 * Two first adds of one game, raced (#1231). Neither finds an entry to lock,
 * so both insert one, and the entry's unique identity lets only the first
 * stand. The second insert waits for the first to commit, then fails; the
 * add then runs its transaction once more, finds the entry the other made,
 * still owned, and adds no copy. A repeated add adds no second copy under a race.
 * When both adds sent one key, the second run finds the other's copy under it
 * and answers as a replay, writing none of the fields it names (#1613).
 *
 * The barrier stands in for the add that inserts first: it holds the entry
 * and its copy uncommitted, and the add under test runs over its route.
 */
describe('a first add racing another of the same game (#1231)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const COLLECTIONS_PATH = '/api/game-collections';

  /** Generous for the reason `household-write-tombstone.spec.ts` gives: a cold request clears several guards first. */
  const REQUEST_REACHES_LOCK_MS = 20_000;

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  /** What both adds name: a platform game, or a product (#1573). */
  type Target = { readonly platformGameId: string } | { readonly productId: string };

  const add = (owner: AuthenticatedActor, target: Target, body: Record<string, unknown> = {}) =>
    request(baseUrl)
      .post(COLLECTIONS_PATH)
      .set(owner.headers)
      .send({ ...target, medium: GameMedium.Physical, ...body });

  /**
   * Fires a request that is expected to block, and keeps hold of it
   * safely. Same shape as the helper in `event-collection-removal.spec.ts`.
   */
  const fire = (send: () => request.Test) => {
    let outcome: string | undefined;
    const settled = send().then(
      (response) => {
        outcome = `HTTP ${response.status}`;

        return response;
      },
      (error: unknown) => {
        outcome = `it failed: ${error instanceof Error ? error.message : String(error)}`;
        throw error;
      },
    );

    settled.catch(() => undefined);

    return { settled, settledEarly: () => outcome };
  };

  /**
   * The add of `target` with `body`, run over its route against one
   * the barrier holds uncommitted: an entry with the rating `inserted` names,
   * and its copy under the key it names. Answers once the barrier's commits.
   */
  const addBehindBarrier = async (
    owner: AuthenticatedActor,
    target: Target,
    inserted: { readonly clientRequestId?: string; readonly rating?: number } = {},
    body: Record<string, unknown> = {},
  ) => {
    // Warms the owner's session and the route, so the add under test reaches
    // its insert well inside the barrier's wait.
    const { platformGameId: warming } = await arrangePlatformGame(db.client);
    await add(owner, { platformGameId: warming }).expect(201);

    const entryId = `e2e-race-${randomUUID()}`;
    const raced = await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query(
        `INSERT INTO game_collections (id, user_id, platform_game_id, product_id, medium, reach, rating, updated_at)
         VALUES ($1, $2, $3, $4, 'Physical', 'Private', $5, now())`,
        [
          entryId,
          owner.user.id,
          'platformGameId' in target ? target.platformGameId : null,
          'productId' in target ? target.productId : null,
          inserted.rating ?? null,
        ],
      );
      await holder.query(
        'INSERT INTO collection_copies (id, entry_id, client_request_id, updated_at) VALUES ($1, $2, $3, now())',
        [`e2e-race-copy-${randomUUID()}`, entryId, inserted.clientRequestId ?? null],
      );

      // Deliberately not awaited: it is supposed to be stuck.
      const adding = fire(() => add(owner, target, body));

      const waiting = await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: 'the add of what another add is inserting',
        timeoutMs: REQUEST_REACHES_LOCK_MS,
        exclude: [barrier.waiter.pid, barrier.observer.pid],
        settledEarly: adding.settledEarly,
      });
      expect(waiting.query).toMatch(/INSERT INTO [^(]*game_collections/);

      // Committed before anything else is asked of the database: the add
      // waits inside an interactive transaction on the default 5s budget.
      await holder.commit();

      return adding.settled;
    });

    return { entryId, raced };
  };

  it('ends with one entry and one copy, and answers the entry the other add made', async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);

    const { entryId, raced } = await addBehindBarrier(owner, { platformGameId });

    expect(raced.status).toBe(201);
    expect(readCollectionEnvelope(raced, `POST ${COLLECTIONS_PATH} behind the barrier`).collection).toMatchObject({
      id: entryId,
      quantity: 1,
    });
    expect(await db.client.gameCollection.count({ where: { userId: owner.user.id, platformGameId } })).toBe(1);
    expect(await db.client.collectionCopy.count({ where: { entryId } })).toBe(1);
  });

  // A product has an identity of its own, so its race is told by another
  // unique (#1573).
  it('ends with one entry and one copy of a product too', async () => {
    const owner = await actors.user();
    const { id: productId } = await db.client.product.create({
      data: { createdById: owner.user.id, kind: ProductKind.Book, reach: Reach.Private, title: 'e2e raced product' },
      select: { id: true },
    });

    const { entryId, raced } = await addBehindBarrier(owner, { productId });

    expect(raced.status).toBe(201);
    expect(readCollectionEnvelope(raced, `POST ${COLLECTIONS_PATH} behind the barrier`).collection).toMatchObject({
      id: entryId,
      quantity: 1,
    });
    expect(await db.client.gameCollection.count({ where: { userId: owner.user.id, productId } })).toBe(1);
    expect(await db.client.collectionCopy.count({ where: { entryId } })).toBe(1);
  });

  it('two keyed first adds in flight leave one entry and one copy, and the second answers it (#1613)', async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);
    const clientRequestId = 'e2e-raced-add-key';

    const { entryId, raced } = await addBehindBarrier(
      owner,
      { platformGameId },
      { clientRequestId, rating: 8 },
      { copy: { clientRequestId }, rating: 5 },
    );

    expect(raced.status).toBe(201);
    const description = `POST ${COLLECTIONS_PATH} with a key, behind the barrier`;
    const { collection } = readCollectionEnvelope(raced, description);
    expect(collection).toMatchObject({ id: entryId, quantity: 1, rating: 8 });
    expect(ownerRowCopies(collection, description)).toEqual([expect.objectContaining({ clientRequestId })]);
    expect(await db.client.gameCollection.count({ where: { userId: owner.user.id, platformGameId } })).toBe(1);
    expect(await db.client.collectionCopy.count({ where: { entryId } })).toBe(1);
    // The barrier's entry was inserted with its rating and no history, so a
    // change here would be the add's.
    expect(await db.client.collectionRatingChange.count({ where: { entryId } })).toBe(0);
  });
});
