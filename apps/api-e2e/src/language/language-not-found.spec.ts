import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

describe('a language that does not exist', () => {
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

  it('names the id in its message as written (#1603)', async () => {
    const actor = await actors.user();
    const id = '$t(errors.game.not_found)';

    const { body } = await request(baseUrl)
      .get(`/api/languages/${encodeURIComponent(id)}`)
      .set(actor.headers)
      .expect(404);

    expect(body).toEqual({
      statusCode: 404,
      error: 'Not Found',
      message: `Language with id ${id} not found`,
    });
  });
});
