import { createActors, prepareSignup, rawGet, SIGN_UP_EMAIL_PATH } from '@bge/testing-e2e';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { API_CONFIGURED_SERVER_NAME, requireBaseUrl } from '../support/e2e-env';
import { connect, openSocket } from '../support/socket';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

const REFUSED_CODE = 'ORIGIN_NOT_ALLOWED';
const UNTRUSTED_ORIGIN = 'https://untrusted.e2e.invalid';
const POLLING_HANDSHAKE = '/socket.io/?EIO=4&transport=polling';
const WEBSOCKET_HANDSHAKE = '/socket.io/?EIO=4&transport=websocket';

/** One of the api's own routes, and one better-auth answers ahead of Nest. */
const ROUTES = ['/api/games', '/api/auth/get-session'];

/**
 * Which other origins' pages may use the api, on the shipped bundle (#1507).
 * Express answers CORS and engine.io answers the handshakes, both by the list
 * sign-in trusts, and only a running server shows that nothing else on the
 * listener adds an answer of its own.
 */
describe('the allowed origins (#1507)', () => {
  const baseUrl = requireBaseUrl(process.env);

  const TRUSTED_ORIGINS: [string, string][] = [
    ["the server's own origin", baseUrl],
    ['an origin TRUSTED_ORIGINS lists', `https://${API_CONFIGURED_SERVER_NAME}`],
    ['an origin a wildcard in TRUSTED_ORIGINS matches', `https://pr-12.preview.${API_CONFIGURED_SERVER_NAME}`],
  ];

  describe.each(ROUTES)('%s', (route) => {
    const preflight = (origin: string) =>
      request(baseUrl)
        .options(route)
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'PATCH')
        .set('Access-Control-Request-Headers', 'content-type,x-api-key');

    it.each(TRUSTED_ORIGINS)('allows a preflight from %s, with credentials', async (_, origin) => {
      const { headers, status } = await preflight(origin);

      expect(status).toBe(204);
      expect(headers['access-control-allow-origin']).toBe(origin);
      expect(headers['access-control-allow-credentials']).toBe('true');
      expect(headers['access-control-allow-methods']).toContain('PATCH');
    });

    it('allows the API key header (#1506)', async () => {
      const { headers } = await preflight(baseUrl);

      expect(headers['access-control-allow-headers'].toLowerCase()).toContain('x-api-key');
    });

    it.each(TRUSTED_ORIGINS)('lets a page at %s read the answer', async (_, origin) => {
      const { headers } = await request(baseUrl).get(route).set('Origin', origin);

      expect(headers['access-control-allow-origin']).toBe(origin);
      expect(headers['access-control-expose-headers']).toBe(
        'Date,Retry-After,X-Retry-After,Accept-Ranges,Content-Range,ETag',
      );
    });

    it.each([UNTRUSTED_ORIGIN, 'null'])('names no allowed origin to a page at %s', async (origin) => {
      const answers = await Promise.all([preflight(origin), request(baseUrl).get(route).set('Origin', origin)]);

      for (const { headers } of answers) {
        expect(headers).not.toHaveProperty('access-control-allow-origin');
        expect(headers.vary).toContain('Origin');
      }
    });
  });

  // better-auth exposes its token header on these answers, beside the api's own.
  it('lets a page read the time and its token from the answer that starts a session (#202)', async () => {
    const { headers, status } = await request(baseUrl)
      .post(SIGN_UP_EMAIL_PATH)
      .set('Origin', `https://${API_CONFIGURED_SERVER_NAME}`)
      .send(prepareSignup().body);

    expect(status).toBe(200);
    expect(headers['access-control-expose-headers']).toBe(
      'Date, Retry-After, X-Retry-After, Accept-Ranges, Content-Range, ETag, set-auth-token',
    );
  });

  describe('a Socket.IO handshake', () => {
    let db: TestDatabase;
    let socket: Socket | undefined;

    beforeAll(() => {
      db = createTestDatabase();
    });

    afterEach(() => {
      socket?.disconnect();
      socket = undefined;
    });

    afterAll(async () => {
      await db.close();
    });

    it.each([
      ...TRUSTED_ORIGINS.map(([name, origin]): [string, Record<string, string>] => [name, { Origin: origin }]),
      ['the official native app, which sends no Origin', {}],
      // A browser's same-origin polling handshake sends only this (#1507).
      ["a page that sent only the server's Referer", { Referer: `${baseUrl}/games` }],
      // Its cookie would still be refused, as ws-credentials.spec.ts shows (#1507).
      ['a page that sent only an untrusted Referer', { Referer: `${UNTRUSTED_ORIGIN}/` }],
    ])('opens over polling for %s', async (_, headers) => {
      const answer = await rawGet(`${baseUrl}${POLLING_HANDSHAKE}`, headers);

      expect(answer.status).toBe(200);
      expect(answer.body).toContain('"sid"');
      expect(answer.headers['access-control-allow-origin']).toBe('Origin' in headers ? headers.Origin : undefined);
    });

    it.each([UNTRUSTED_ORIGIN, 'null'])('is refused over polling from %s', async (origin) => {
      const answer = await rawGet(`${baseUrl}${POLLING_HANDSHAKE}`, { Origin: origin });

      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.body).message).toContain(REFUSED_CODE);
      expect(answer.body).not.toContain(UNTRUSTED_ORIGIN);
      expect(answer.headers).not.toHaveProperty('access-control-allow-origin');
    });

    // engine.io answers every refused upgrade 400, so the code identifies this one (#1507).
    it('is refused over websocket from an untrusted origin', async () => {
      const answer = await rawGet(`${baseUrl}${WEBSOCKET_HANDSHAKE}`, {
        Origin: UNTRUSTED_ORIGIN,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      });

      expect(answer.status).toBe(400);
      expect(answer.body).toContain(REFUSED_CODE);
    });

    it('opens over websocket from another trusted origin', async () => {
      const { credentials } = await createActors({ baseUrl, prisma: db.client }).user();
      socket = openSocket(baseUrl, 'live', credentials, { origin: `https://${API_CONFIGURED_SERVER_NAME}` });

      await connect(socket);

      expect(socket.connected).toBe(true);
    });

    it('is refused for its Host first, when that is untrusted too', async () => {
      const answer = await rawGet(`${baseUrl}${POLLING_HANDSHAKE}`, { Host: 'evil.example', Origin: UNTRUSTED_ORIGIN });

      expect(answer.status).toBe(403);
      expect(answer.body).toContain('HOST_NOT_ALLOWED');
      expect(answer.body).not.toContain(REFUSED_CODE);
    });
  });
});
