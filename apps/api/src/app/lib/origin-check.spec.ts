import { API_KEY_HEADER } from '@bge/actor-context-transport';
import { markOperationalRequest } from '@bge/health';
import type { I18nPath } from '@bge/i18n';
import { TUS_REQUEST_HEADERS, TUS_UPLOAD_PATH } from '@bge/media';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { IncomingMessage } from 'node:http';
import request from 'supertest';
import type { AllowRequest } from './origin-check';
import { allOf, createOriginCheck } from './origin-check';

const TRUSTED = 'https://app.example';
const UNTRUSTED = 'https://evil.example';
const REFUSAL = 'ORIGIN_NOT_ALLOWED: rendered:errors.origin.not_allowed';

describe('createOriginCheck (#1507)', () => {
  const warn = jest.fn();
  const error = jest.fn();
  const isTrustedOrigin = jest.fn();
  const isTrustedHandshake = jest.fn();

  beforeEach(() => {
    jest.resetAllMocks();
    isTrustedOrigin.mockImplementation(async (origin: string) => origin === TRUSTED);
    isTrustedHandshake.mockImplementation(
      async ({ origin }: IncomingMessage['headers']) => origin === undefined || origin === TRUSTED,
    );
  });

  const check = () =>
    createOriginCheck({
      auth: { isTrustedHandshake, isTrustedOrigin },
      logger: { error, warn },
      render: (key: I18nPath) => `rendered:${key}`,
    });

  describe('cors', () => {
    /** An Express app with the options applied as Nest's `enableCors` applies them, and one route. */
    const appWith = () => {
      const adapter = new ExpressAdapter();
      adapter.enableCors(check().cors);
      adapter.get('/games', (_req: unknown, res: { json: (body: unknown) => void }) => res.json({ ok: true }));

      return adapter.getInstance();
    };

    const preflight = (origin: string) =>
      request(appWith())
        .options('/games')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'PATCH')
        .set('Access-Control-Request-Headers', API_KEY_HEADER);

    it('allows a preflight from a trusted origin, with credentials, an API key and every method the api has', async () => {
      const { headers, status } = await preflight(TRUSTED);

      expect(status).toBe(204);
      expect(headers).toMatchObject({
        'access-control-allow-origin': TRUSTED,
        'access-control-allow-credentials': 'true',
        'access-control-allow-headers': `Content-Type,Authorization,X-Requested-With,Accept,Range,If-Range,${API_KEY_HEADER}`,
        'access-control-allow-methods': 'GET,PATCH,POST,PUT,DELETE,OPTIONS,HEAD',
      });
    });

    it('answers a preflight from an untrusted origin itself, naming no allowed origin', async () => {
      const { headers, status } = await preflight(UNTRUSTED);

      expect(status).toBe(204);
      expect(headers).not.toHaveProperty('access-control-allow-origin');
      expect(headers.vary).toContain('Origin');
    });

    it('lets a trusted page read when the answer was made and how long a rate limit lasts (#202)', async () => {
      const { headers } = await request(appWith()).get('/games').set('Origin', TRUSTED);

      expect(headers['access-control-allow-origin']).toBe(TRUSTED);
      expect(headers['access-control-expose-headers']).toBe(
        'Date,Retry-After,X-Retry-After,Accept-Ranges,Content-Range,ETag',
      );
    });

    // A cache that kept this answer without `Vary` could serve it to a trusted
    // page, which would then be refused its own data (#1507).
    it('marks an answer to a request with no Origin as varying by it, and looks nothing up', async () => {
      const { headers, status } = await request(appWith()).get('/games');

      expect(status).toBe(200);
      expect(headers.vary).toContain('Origin');
      expect(headers).not.toHaveProperty('access-control-allow-origin');
      expect(isTrustedOrigin).not.toHaveBeenCalled();
    });

    it('treats an origin it could not look up as untrusted, and still answers the request', async () => {
      isTrustedOrigin.mockRejectedValue(new Error('no auth context'));

      const { headers, status } = await request(appWith()).get('/games').set('Origin', TRUSTED);

      expect(status).toBe(200);
      expect(headers).not.toHaveProperty('access-control-allow-origin');
      expect(error).toHaveBeenCalledTimes(1);
    });
  });

  describe('httpCors', () => {
    /** An Express app as main.ts builds it: the listener's mark first, then `httpCors`. */
    const appOn = (listener: 'public' | 'operational') => {
      const adapter = new ExpressAdapter();
      adapter.use((req: IncomingMessage, _res: unknown, next: () => void) => {
        if (listener === 'operational') {
          markOperationalRequest(req);
        }

        next();
      });
      adapter.enableCors(check().httpCors);
      adapter.get('/metrics', (_req: unknown, res: { json: (body: unknown) => void }) => res.json({ ok: true }));
      return adapter.getInstance();
    };

    it('lets a trusted page read the public listener', async () => {
      const { headers } = await request(appOn('public')).get('/metrics').set('Origin', TRUSTED);

      expect(headers['access-control-allow-origin']).toBe(TRUSTED);
    });

    it("lets a trusted page's preflight send tus's headers on the upload route, and only there (#62)", async () => {
      const allowedOn = async (path: string) => {
        const { headers, status } = await request(appOn('public'))
          .options(path)
          .set('Origin', TRUSTED)
          .set('Access-Control-Request-Method', 'PATCH');

        expect(status).toBe(204);
        expect(headers['access-control-allow-origin']).toBe(TRUSTED);
        return headers['access-control-allow-headers'].split(',');
      };

      expect(await allowedOn(`${TUS_UPLOAD_PATH}/upload1`)).toEqual(
        expect.arrayContaining([API_KEY_HEADER, ...TUS_REQUEST_HEADERS]),
      );
      expect(await allowedOn('/metrics')).not.toContain('Upload-Offset');
    });

    // `createTusDiscovery` follows this middleware and answers it (#62).
    it.each([
      ['a trusted page', TRUSTED, TRUSTED],
      ['an untrusted page', UNTRUSTED, undefined],
    ])('passes tus discovery from %s on, with its CORS answer set', async (_, origin, allowed) => {
      const app = appOn('public');
      app.use((_req: unknown, res: { status: (code: number) => { end: () => void } }) => res.status(299).end());

      const { headers, status } = await request(app).options(TUS_UPLOAD_PATH).set('Origin', origin);

      expect(status).toBe(299);
      expect(headers['access-control-allow-origin']).toBe(allowed);
    });

    // A TRUSTED_ORIGINS entry grants the public api, not metrics or the API
    // document, and the operational port doesn't wait on better-auth (#1507).
    it('gives no page, trusted or not, CORS on the operational listener, and looks nothing up', async () => {
      const { headers, status } = await request(appOn('operational')).get('/metrics').set('Origin', TRUSTED);

      expect(status).toBe(200);
      expect(headers).not.toHaveProperty('access-control-allow-origin');
      expect(headers).not.toHaveProperty('access-control-allow-credentials');
      expect(isTrustedOrigin).not.toHaveBeenCalled();
    });
  });

  describe('allowRequest', () => {
    /** The answer engine.io gets, once, for a handshake with these headers. */
    const answerTo = async (headers: IncomingMessage['headers'], { allowRequest } = check()) => {
      const callback = jest.fn();
      await new Promise<void>((resolve) => {
        callback.mockImplementation(() => resolve());
        allowRequest({ headers } as IncomingMessage, callback);
      });
      // A second answer would come in a later microtask (#1507).
      await new Promise((resolve) => setImmediate(resolve));
      expect(callback).toHaveBeenCalledTimes(1);

      return callback.mock.calls[0];
    };

    it.each([
      ['a trusted Origin', { origin: TRUSTED }],
      ['no Origin, as the official native app sends it', {}],
    ])('lets a handshake with %s through', async (_, headers) => {
      expect(await answerTo(headers)).toEqual([undefined, true]);
      expect(warn).not.toHaveBeenCalled();
    });

    it('refuses an untrusted Origin with the code and message', async () => {
      expect(await answerTo({ origin: UNTRUSTED })).toEqual([REFUSAL, false]);
    });

    it('refuses a handshake it could not look up, rather than leaving it unanswered', async () => {
      isTrustedHandshake.mockRejectedValue(new Error('no auth context'));

      expect(await answerTo({ origin: TRUSTED })).toEqual([REFUSAL, false]);
      expect(error).toHaveBeenCalledTimes(1);
    });

    // The origin may well be listed already, so the line that says to add it
    // would send the operator after the wrong fault (#1507).
    it("doesn't log a handshake it could not look up as a refused origin (#1507)", async () => {
      isTrustedHandshake.mockRejectedValue(new Error('no auth context'));

      await answerTo({ origin: TRUSTED });

      expect(warn).not.toHaveBeenCalled();
    });

    it('logs a refused origin once, so the operator can see what to add', async () => {
      const originCheck = check();

      await answerTo({ origin: UNTRUSTED }, originCheck);
      await answerTo({ origin: UNTRUSTED }, originCheck);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        `Refused a socket from a page at '${UNTRUSTED}'. If that page is yours, add its address to TRUSTED_ORIGINS`,
      );
    });

    it('cuts a long origin short in the log', async () => {
      await answerTo({ origin: `https://${'a'.repeat(5000)}.example` });

      expect(warn.mock.calls[0][0].length).toBeLessThan(400);
    });
  });

  // better-auth keeps a failed start, so every request that carries an Origin
  // fails the same way until the api restarts (#1507).
  it('logs lookups that keep failing once an hour, over HTTP and Socket.IO together (#1507)', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(0);
    isTrustedOrigin.mockRejectedValue(new Error('no auth context'));
    isTrustedHandshake.mockRejectedValue(new Error('no auth context'));
    const { allowRequest, cors } = check();
    const origin = cors.origin as (origin: string, callback: () => void) => void;
    const failOnce = async () => {
      await new Promise<void>((resolve) => origin(TRUSTED, resolve));
      await new Promise<void>((resolve) =>
        allowRequest({ headers: { origin: TRUSTED } } as IncomingMessage, () => resolve()),
      );
    };

    await failOnce();
    await failOnce();
    expect(error).toHaveBeenCalledTimes(1);

    now.mockReturnValue(60 * 60 * 1000);
    await failOnce();
    expect(error).toHaveBeenCalledTimes(2);

    now.mockRestore();
  });
});

describe('allOf (#1507)', () => {
  const passing: AllowRequest = (_req, callback) => callback(undefined, true);
  const refusing =
    (message: string): AllowRequest =>
    (_req, callback) =>
      callback(message, false);
  const req = { headers: {} } as IncomingMessage;

  it('passes a handshake every check passes', () => {
    const callback = jest.fn();

    allOf(passing, passing)(req, callback);

    expect(callback.mock.calls).toEqual([[undefined, true]]);
  });

  it("answers with the first refusal, and doesn't ask the checks after it", () => {
    const callback = jest.fn();
    const last = jest.fn();

    allOf(passing, refusing('first'), last)(req, callback);

    expect(callback.mock.calls).toEqual([['first', false]]);
    expect(last).not.toHaveBeenCalled();
  });
});
