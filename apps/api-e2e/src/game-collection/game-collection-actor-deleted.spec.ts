import { GameMedium } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { arrangePlatformGame } from '../list/list-fixtures';
import { answerOnceActorIsDeleted } from '../support/actor-deleted';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

describe('a game added by someone whose account is deleted while the add waits (#1824)', () => {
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

  // The entry has two foreign keys that can fail, and only its platform
  // game's is a game not found.
  it('answers 401 ACCOUNT_DELETED, not that the platform game is missing', async () => {
    const owner = await actors.user();
    const { platformGameId } = await arrangePlatformGame(db.client);

    const response = await answerOnceActorIsDeleted({
      lock: { sql: 'SELECT id FROM users WHERE id = $1 FOR UPDATE', params: [owner.user.id] },
      send: () =>
        request(baseUrl)
          .post('/api/game-collections')
          .set(owner.headers)
          .send({ platformGameId, medium: GameMedium.Physical }),
      userId: owner.user.id,
    });

    expectErrorEnvelope(response, { status: 401, code: 'ACCOUNT_DELETED' });
    expect(await db.client.gameCollection.count({ where: { platformGameId } })).toBe(0);
  });
});
