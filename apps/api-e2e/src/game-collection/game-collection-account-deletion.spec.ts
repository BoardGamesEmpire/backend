import { GameMedium } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangePlatformGame } from '../list/list-fixtures';
import { requireBaseUrl } from '../support/e2e-env';
import { expectLockWaiter, expectNotBlocked, withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { readCollectionEnvelope } from './game-collection-wire';

const COLLECTIONS_PATH = '/api/game-collections';

/**
 * A collection write beside the deletion of its user's account (#1933). The
 * deletion locks the user's row, then reaches their entries through the
 * foreign key. A write that held the entry and then waited for the user would
 * deadlock with it, and a deletion that loses leaves the account half removed.
 *
 * The barrier stands in for the deletion, and takes its two locks one at a
 * time, with the write under way between them.
 */
describe("a collection write beside its user's account deletion", () => {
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

  const add = (owner: AuthenticatedActor, platformGameId: string) =>
    request(baseUrl).post(COLLECTIONS_PATH).set(owner.headers).send({ platformGameId, medium: GameMedium.Physical });

  const remove = (owner: AuthenticatedActor, entryId: string) =>
    request(baseUrl).delete(`${COLLECTIONS_PATH}/${entryId}`).set(owner.headers);

  type Write = (owner: AuthenticatedActor, entryId: string, platformGameId: string) => request.Test;

  const cases: [string, { removedFirst: boolean; write: Write }][] = [
    ['adding a removed game again', { removedFirst: true, write: (owner, _id, gameId) => add(owner, gameId) }],
    [
      'adding a copy',
      {
        removedFirst: true,
        write: (owner, id) => request(baseUrl).post(`${COLLECTIONS_PATH}/${id}/copies`).set(owner.headers).send({}),
      },
    ],
    ['removing an entry', { removedFirst: false, write: (owner, id) => remove(owner, id) }],
  ];

  it.each(cases)('waits for it holding no lock on the entry: %s', async (_name, { removedFirst, write }) => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);
    const { id } = readCollectionEnvelope(
      await add(owner, platformGameId).expect(201),
      `POST ${COLLECTIONS_PATH}`,
    ).collection;

    if (removedFirst) {
      await remove(owner, id).expect(200);
    }

    await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [owner.user.id]);

      // supertest sends nothing until asked, so `then` sends it now.
      const heldUp = write(owner, id, platformGameId).then((response) => response);
      await expectLockWaiter(barrier, { heldBy: holder.pid, description: "the write, at its user's row" });

      // What the deletion's cascade does next.
      await expectNotBlocked(barrier, holder.issue('DELETE FROM game_collections WHERE user_id = $1', [owner.user.id]));

      // The account stays, so the write goes on as if nothing had happened.
      await holder.rollback();
      expect((await heldUp).ok).toBe(true);
    });
  });
});
