import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { request as httpRequest } from 'node:http';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * One error envelope from every producer (#1260): the global filter's markers,
 * validation, coded throws, a pipe, the Host check that answers before Nest
 * sees the request, `/api/auth`'s own answers, and what the framework writes
 * itself: an unmatched route's 404, body-parser's 413, and the 400s for
 * malformed JSON and a path Express can't decode, and a middleware's refusal
 * of a NUL in a path (#527, #634, #1261, #1504). Each case is a producer, so a
 * new one that skips the envelope shows up here as one failing case.
 *
 * The throttler's 429 is pinned where a tier is tripped on purpose,
 * `feedback/feedback-throttle.spec.ts`: tripping one here would spend a
 * budget other specs share.
 */
describe('every HTTP error leaves in one envelope (#1260)', () => {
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

  it('a 404 rendered from a catalog key, which names no code', async () => {
    const user = await actors.user();

    const response = await request(baseUrl).get('/api/languages/clmissinglanguage0000000000').set(user.headers);

    expectErrorEnvelope(response, { status: 404, code: null });
  });

  it("a validation 400, whose message lists each field's problem", async () => {
    const response = await request(baseUrl).get('/api/languages').query({ limit: 'abc' });

    expectErrorEnvelope(response, { status: 400, code: null });
    expect(Array.isArray(response.body.message)).toBe(true);
  });

  it('a coded 401 from the guard, for a request with no credential', async () => {
    const response = await request(baseUrl).get('/api/game-collections');

    expectErrorEnvelope(response, { status: 401, code: 'UNAUTHORIZED' });
  });

  it('a coded 400 from a pipe, before any handler runs (#1606)', async () => {
    const user = await actors.user();

    const response = await request(baseUrl).get('/api/games/import/not-a-uuid').set(user.headers);

    expectErrorEnvelope(response, { status: 400, code: 'IMPORT_BATCH_ID_INVALID' });
  });

  it('a coded 404 for a collection entry the user cannot see (#634)', async () => {
    const user = await actors.user();

    const response = await request(baseUrl)
      .delete('/api/game-collections/clmissingentry000000000000')
      .set(user.headers);

    expectErrorEnvelope(response, { status: 404, code: 'COLLECTION_ENTRY_NOT_FOUND' });
  });

  // An id holding a `/` matches no route, so a client must not read this 404
  // as a statement about the row (#634).
  it('a coded 404 for a request no route matches, in place of Nest\'s "Cannot DELETE …" (#634, #527)', async () => {
    const user = await actors.user();

    const response = await request(baseUrl).delete('/api/game-collections/abc123/entries').set(user.headers);

    expectErrorEnvelope(response, { status: 404, code: 'ROUTE_NOT_FOUND' });
    expect(JSON.stringify(response.body)).not.toContain('/api/game-collections');
  });

  it('a coded 413 for a body over the limit, which body-parser refuses before any route runs (#527)', async () => {
    const user = await actors.user();

    const response = await request(baseUrl)
      .post('/api/languages')
      .set(user.headers)
      .set('content-type', 'application/json')
      .send(JSON.stringify({ name: 'x'.repeat(300 * 1024) }));

    expectErrorEnvelope(response, { status: 413, code: 'REQUEST_TOO_LARGE' });
  });

  it("a coded 400 for malformed JSON, with none of the parser's text (#1261)", async () => {
    const user = await actors.user();

    const response = await request(baseUrl)
      .post('/api/languages')
      .set(user.headers)
      .set('content-type', 'application/json')
      .send('{"name":"Klingon",}');

    expectErrorEnvelope(response, { status: 400, code: 'REQUEST_UNREADABLE' });
    expect(response.text).not.toContain('position');
  });

  it('a coded 400 for a path Express cannot decode, with none of the path (#1261)', async () => {
    const response = await request(baseUrl).get('/api/languages/%FF');

    expectErrorEnvelope(response, { status: 400, code: 'REQUEST_PATH_UNREADABLE' });
    expect(response.text).not.toContain('%FF');
  });

  // Postgres refuses a NUL in a query's text, which would fail as a 500. The
  // household route is the case a pipe could not reach: its liveness guard looks
  // the household up by the path parameter before any pipe runs (#1504, #1205).
  it('a coded 400 for a NUL in a path, on a route whose guard queries with the parameter (#1504)', async () => {
    const owner = await actors.user();
    const { household } = await actors.householdWithMembers({ owner });

    const response = await request(baseUrl).get(`/api/households/${household.id}%00/invites`).set(owner.headers);

    expectErrorEnvelope(response, { status: 400, code: 'REQUEST_PATH_UNREADABLE' });
  });

  it('a coded 400 for a NUL in a path, for a signed-in user (#1504)', async () => {
    const user = await actors.user();

    const response = await request(baseUrl).get('/api/api-keys/abc%00def').set(user.headers);

    expectErrorEnvelope(response, { status: 400, code: 'REQUEST_PATH_UNREADABLE' });
  });

  // 400, not 401: the middleware answers before the guards.
  it('a coded 400 for a NUL in a path, with no credential (#1504)', async () => {
    const response = await request(baseUrl).get('/api/events/%00');

    expectErrorEnvelope(response, { status: 400, code: 'REQUEST_PATH_UNREADABLE' });
  });

  it('the Host check, which answers before Nest sees the request', async () => {
    const response = await request(baseUrl).get('/api/games').set('Host', 'evil.example');

    expectErrorEnvelope(response, { status: 421, code: 'HOST_NOT_ALLOWED' });
  });

  it("an answer of /api/auth's own, which better-auth never sees", async () => {
    const { hostname, port } = new URL(baseUrl);

    // A body declaring more than the 64 KiB limit is refused before it is
    // read, so only the headers are sent.
    const response = await new Promise<{ body: unknown; status: number }>((resolve, reject) => {
      const sent = httpRequest({
        hostname,
        port,
        path: '/api/auth/sign-in/email',
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': 64 * 1024 + 1 },
      });
      sent.on('error', () => undefined);
      sent.on('response', (answer) => {
        let text = '';
        answer.setEncoding('utf8');
        answer.on('data', (chunk: string) => (text += chunk));
        answer.on('end', () => {
          resolve({ status: answer.statusCode ?? 0, body: JSON.parse(text) });
          sent.destroy();
        });
        answer.on('error', reject);
      });
      sent.flushHeaders();
    });

    expectErrorEnvelope(response, { status: 413, code: 'REQUEST_TOO_LARGE' });
  });
});
