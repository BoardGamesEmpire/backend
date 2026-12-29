import type { AuditContextService } from '@bge/actor-context';
import type { I18nTranslations } from '@bge/i18n';
import { CodedHttpException, translateException } from '@bge/i18n';
import type { UserSession } from '@thallesp/nestjs-better-auth';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { admin } from 'better-auth/plugins/admin';
import type { I18nService } from 'nestjs-i18n';
import { createHmac } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { authFactory } from './auth-factory';
import { AuthService } from './auth.service';
import { AUTH_COOKIE_PREFIX } from './constants';

const TRUSTED = 'https://app.example';
const UNTRUSTED = 'https://evil.example';
const SESSION_COOKIE = `${AUTH_COOKIE_PREFIX}.session_token=the-token.signature`;

/** The secret every real better-auth instance here signs with, and the specs sign their session cookies with. */
const TEST_SECRET = 'a-test-secret-that-is-long-enough-for-better-auth';

/** A real better-auth instance, so the origins are matched as better-auth matches them over HTTP. */
const serviceWith = (advanced: { disableCSRFCheck?: boolean; disableOriginCheck: boolean }) =>
  new AuthService(
    betterAuth({
      telemetry: { enabled: false },
      secret: TEST_SECRET,
      baseURL: 'http://localhost:3000',
      trustedOrigins: [TRUSTED, 'https://*.preview.example'],
      advanced,
    }) as unknown as ReturnType<typeof authFactory>,
  );

/** better-auth's API stubbed, for the methods that only hand a request on to it. */
const serviceOver = (api: Partial<Record<'createApiKey' | 'getSession' | 'verifyApiKey', jest.Mock>>) =>
  new AuthService({ api } as unknown as ReturnType<typeof authFactory>);

describe('AuthService', () => {
  describe('getSessionFromHeaders', () => {
    it("hands better-auth the request's headers as fetch headers, every value of a repeated one included", async () => {
      const session = { session: { id: 'session-1' }, user: { id: 'user-1' } };
      const getSession = jest.fn().mockResolvedValue(session);

      await expect(
        serviceOver({ getSession }).getSessionFromHeaders({
          cookie: SESSION_COOKIE,
          'x-forwarded-for': ['203.0.113.7', '10.0.0.1'],
          'x-absent': undefined,
        }),
      ).resolves.toBe(session);

      const { headers } = getSession.mock.calls[0][0];
      expect(headers).toBeInstanceOf(Headers);
      expect(headers.get('cookie')).toBe(SESSION_COOKIE);
      expect(headers.get('x-forwarded-for')).toBe('203.0.113.7, 10.0.0.1');
      expect(headers.has('x-absent')).toBe(false);
    });

    it('asks better-auth not to refresh the session when told to (#1537)', async () => {
      // A periodic sweep looks every connection's session up. better-auth
      // would extend each one older than `updateAge`, so a connection kept
      // alive by the sweep alone would never expire.
      const getSession = jest.fn().mockResolvedValue(null);

      await serviceOver({ getSession }).getSessionFromHeaders({ cookie: SESSION_COOKIE }, { disableRefresh: true });

      expect(getSession).toHaveBeenCalledWith(
        expect.objectContaining({ headers: expect.any(Headers), query: { disableRefresh: true } }),
      );
    });

    it('asks better-auth to read the session store, not the cookie cache, when told to (#1537)', async () => {
      // The sweep re-validates sessions against the store: a cached copy
      // would still hold a session ended since the cookie was set. The app's
      // better-auth sets no cookie cache today, so this pins what is passed
      // rather than a read that would differ.
      const getSession = jest.fn().mockResolvedValue(null);

      await serviceOver({ getSession }).getSessionFromHeaders(
        { cookie: SESSION_COOKIE },
        { disableRefresh: true, disableCookieCache: true },
      );

      expect(getSession).toHaveBeenCalledWith(
        expect.objectContaining({ query: { disableRefresh: true, disableCookieCache: true } }),
      );
    });

    it('reads the cookie cache as before when not told (#1537)', async () => {
      const getSession = jest.fn().mockResolvedValue(null);
      const service = serviceOver({ getSession });

      await service.getSessionFromHeaders({ cookie: SESSION_COOKIE });
      await service.getSessionFromHeaders({ cookie: SESSION_COOKIE }, { disableRefresh: true });
      await service.getSessionFromHeaders({ cookie: SESSION_COOKIE }, { disableCookieCache: false });

      for (const [argument] of getSession.mock.calls) {
        expect(argument).not.toHaveProperty('query.disableCookieCache', true);
      }
    });

    it('refreshes as before when not told (#1537)', async () => {
      const getSession = jest.fn().mockResolvedValue(null);
      const service = serviceOver({ getSession });

      await service.getSessionFromHeaders({ cookie: SESSION_COOKIE });
      await service.getSessionFromHeaders({ cookie: SESSION_COOKIE }, {});
      await service.getSessionFromHeaders({ cookie: SESSION_COOKIE }, { disableRefresh: false });

      for (const [argument] of getSession.mock.calls) {
        expect(argument).not.toHaveProperty('query.disableRefresh', true);
      }
    });

    describe('against a real better-auth instance (#1537)', () => {
      /**
       * A session due for refresh: it ends two `updateAge`s sooner than a
       * freshly extended one would. better-auth takes the seeded expiry only
       * when told to override every field.
       */
      const sessionDueForRefresh = async () => {
        const auth = betterAuth({
          telemetry: { enabled: false },
          logger: { disabled: true },
          secret: TEST_SECRET,
          baseURL: 'http://localhost:3000',
          database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
        });
        const context = await auth.$context;
        const user = await context.internalAdapter.createUser(
          { email: 'bob@example.test', name: 'bob', emailVerified: false },
          { method: 'email-password' },
        );
        const expiresAt = new Date(
          Date.now() + (context.sessionConfig.expiresIn - 2 * context.sessionConfig.updateAge) * 1000,
        );
        const created = await context.internalAdapter.createSession(user.id, false, { expiresAt }, true);
        const signature = createHmac('sha256', TEST_SECRET).update(created.token).digest('base64');

        return {
          context,
          expiresAt,
          headers: {
            cookie: `${context.authCookies.sessionToken.name}=${encodeURIComponent(`${created.token}.${signature}`)}`,
          },
          service: new AuthService(auth as unknown as ReturnType<typeof authFactory>),
          token: created.token,
        };
      };

      it('leaves a session due for refresh unextended when told not to (#1537)', async () => {
        const { context, expiresAt, headers, service, token } = await sessionDueForRefresh();

        const found = await service.getSessionFromHeaders(headers, { disableRefresh: true });

        expect(found?.session.expiresAt).toEqual(expiresAt);
        expect((await context.internalAdapter.findSession(token))?.session.expiresAt).toEqual(expiresAt);
      });

      it('extends a session due for refresh when not told (#1537)', async () => {
        const { context, expiresAt, headers, service, token } = await sessionDueForRefresh();

        await service.getSessionFromHeaders(headers);

        const stored = (await context.internalAdapter.findSession(token))?.session.expiresAt;
        expect(stored?.getTime()).toBeGreaterThan(expiresAt.getTime());
      });
    });

    it('answers 503 in plain language when the session store cannot be read, rather than signing the caller out (#640)', async () => {
      // A failed Redis read used to resolve as a miss, so a signed-in caller
      // read as signed out. It now reaches better-auth, which answers with a
      // bare 500.
      const auth = betterAuth({
        telemetry: { enabled: false },
        logger: { disabled: true },
        secret: TEST_SECRET,
        baseURL: 'http://localhost:3000',
        secondaryStorage: {
          get: () => Promise.reject(new Error('Connection is closed.')),
          set: async () => undefined,
          delete: async () => undefined,
          // Required of a storage since better-auth 1.7, and not reached by a
          // session read (#1016).
          getAndDelete: async () => undefined,
          increment: async () => 1,
        },
      });
      const name = (await auth.$context).authCookies.sessionToken.name;
      const signature = createHmac('sha256', TEST_SECRET).update('the-token').digest('base64');
      const service = new AuthService(auth as unknown as ReturnType<typeof authFactory>);

      const failure = await service
        .getSessionFromHeaders({ cookie: `${name}=${encodeURIComponent(`the-token.${signature}`)}` })
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(CodedHttpException);
      expect((failure as CodedHttpException).getStatus()).toBe(503);
      expect((failure as CodedHttpException).code).toBe('SESSION_UNAVAILABLE');
      // What a client receives over HTTP: the edge renders the message and
      // keeps the code beside it, in the error envelope (#1260).
      const i18n = { translate: (key: string) => `rendered:${key}` } as unknown as I18nService<I18nTranslations>;
      const auditContext = { getLocale: () => 'en' } as unknown as AuditContextService;
      expect(translateException(failure as CodedHttpException, i18n, auditContext).getResponse()).toEqual({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'SESSION_UNAVAILABLE',
        message: 'rendered:errors.auth.session_unavailable',
      });
    });

    it('lets any other failure through as it was thrown (#640)', async () => {
      const failure = new Error('not a store failure');
      const auth = { api: { getSession: () => Promise.reject(failure) } };
      const service = new AuthService(auth as unknown as ReturnType<typeof authFactory>);

      await expect(service.getSessionFromHeaders({})).rejects.toBe(failure);
    });
  });

  describe('isValidSession', () => {
    const service = serviceOver({});
    const sessionExpiring = (expiresAt: Date) => ({ session: { expiresAt }, user: {} }) as unknown as UserSession;

    it('accepts a session that has not expired', () => {
      expect(service.isValidSession(sessionExpiring(new Date(Date.now() + 60_000)))).toBe(true);
    });

    it.each<[string, UserSession | null]>([
      ['no result', null],
      ['a result with no session in it', { user: {} } as unknown as UserSession],
      ['a session that has expired', sessionExpiring(new Date(Date.now() - 60_000))],
    ])('refuses %s', (_, session) => {
      expect(service.isValidSession(session)).toBe(false);
    });
  });

  describe('isTrustedCookieRequest', () => {
    const service = serviceWith({ disableOriginCheck: false });

    it.each<[string, IncomingHttpHeaders]>([
      ['a trusted Origin', { origin: TRUSTED }],
      ['an Origin a trusted pattern matches', { origin: 'https://pr-12.preview.example' }],
      ["the server's own Origin", { origin: 'http://localhost:3000' }],
      // A browser's same-origin GET, socket.io's polling handshake among them, sends no Origin.
      ['a trusted Referer, when no Origin was sent', { referer: `${TRUSTED}/games?page=2` }],
      // Under helmet's `Referrer-Policy: no-referrer`, the server's own page submits a form like this.
      ["the `null` Origin of the server's own page (#1948)", { origin: 'null', 'sec-fetch-site': 'same-origin' }],
    ])('accepts %s', async (_, headers) => {
      await expect(service.isTrustedCookieRequest(headers)).resolves.toBe(true);
    });

    it.each<[string, IncomingHttpHeaders]>([
      ['an untrusted Origin', { origin: UNTRUSTED }],
      ['a trusted one over the wrong scheme', { origin: 'http://app.example' }],
      ['an untrusted Origin, whatever the Referer says', { origin: UNTRUSTED, referer: `${TRUSTED}/` }],
      ['an untrusted Referer', { referer: `${UNTRUSTED}/` }],
      ['neither an Origin nor a Referer', {}],
      ['an empty Origin', { origin: '' }],
      ['the opaque `null` Origin', { origin: 'null' }],
      // Another app on the server's host, on a port of its own.
      ['the `null` Origin of a page on the same site (#1948)', { origin: 'null', 'sec-fetch-site': 'same-site' }],
      // A sandboxed frame, even one on the server's own page.
      ['the `null` Origin of a sandboxed frame (#1948)', { origin: 'null', 'sec-fetch-site': 'cross-site' }],
      ['an untrusted Origin, whatever Sec-Fetch-Site says', { origin: UNTRUSTED, 'sec-fetch-site': 'same-origin' }],
    ])('refuses %s', async (_, headers) => {
      await expect(service.isTrustedCookieRequest(headers)).resolves.toBe(false);
    });

    it.each([
      ['the origin check', { disableOriginCheck: true }],
      ['the CSRF check', { disableOriginCheck: false, disableCSRFCheck: true }],
    ])('accepts any request, one with no origin included, when %s is disabled', async (_, advanced) => {
      const unchecked = serviceWith(advanced);

      await expect(unchecked.isTrustedCookieRequest({ origin: UNTRUSTED })).resolves.toBe(true);
      await expect(unchecked.isTrustedCookieRequest({})).resolves.toBe(true);
    });
  });

  describe('isTrustedOrigin', () => {
    const service = serviceWith({ disableOriginCheck: false });

    it.each([
      ['a trusted origin', TRUSTED],
      ['an origin a trusted pattern matches', 'https://pr-12.preview.example'],
      ["the server's own origin", 'http://localhost:3000'],
    ])('accepts %s (#1507)', async (_, origin) => {
      await expect(service.isTrustedOrigin(origin)).resolves.toBe(true);
    });

    it.each([
      ['an untrusted origin', UNTRUSTED],
      ['a trusted host over the wrong scheme', 'http://app.example'],
      ['the opaque `null` origin', 'null'],
      ['an empty origin', ''],
    ])('refuses %s (#1507)', async (_, origin) => {
      await expect(service.isTrustedOrigin(origin)).resolves.toBe(false);
    });

    // CORS reads this answer, and DISABLE_ORIGIN_CHECK must not let every
    // site read the api's answers (#1507).
    it('still refuses an untrusted origin when the origin check is disabled (#1507)', async () => {
      const unchecked = serviceWith({ disableOriginCheck: true, disableCSRFCheck: true });

      await expect(unchecked.isTrustedOrigin(UNTRUSTED)).resolves.toBe(false);
    });
  });

  describe('isTrustedHandshake', () => {
    const service = serviceWith({ disableOriginCheck: false });

    it.each<[string, IncomingHttpHeaders]>([
      ['a trusted Origin', { origin: TRUSTED }],
      ['no Origin, as the official native app sends it', {}],
      // The cookie check that follows reads the Referer. A handshake that
      // brings a token instead has nothing a page could borrow (#1507).
      ['no Origin beside an untrusted Referer', { referer: `${UNTRUSTED}/` }],
    ])('accepts a handshake with %s (#1507)', async (_, headers) => {
      await expect(service.isTrustedHandshake(headers)).resolves.toBe(true);
    });

    it.each<[string, IncomingHttpHeaders]>([
      ['an untrusted Origin', { origin: UNTRUSTED }],
      ['an untrusted Origin beside a trusted Referer', { origin: UNTRUSTED, referer: `${TRUSTED}/` }],
      ['the opaque `null` Origin', { origin: 'null' }],
    ])('refuses a handshake with %s (#1507)', async (_, headers) => {
      await expect(service.isTrustedHandshake(headers)).resolves.toBe(false);
    });

    it.each([
      ['the origin check', { disableOriginCheck: true }],
      ['the CSRF check', { disableOriginCheck: false, disableCSRFCheck: true }],
    ])('accepts any handshake when %s is disabled (#1507)', async (_, advanced) => {
      await expect(serviceWith(advanced).isTrustedHandshake({ origin: UNTRUSTED })).resolves.toBe(true);
    });
  });

  describe('isTrustedReturnAddress', () => {
    const service = serviceWith({ disableOriginCheck: false });

    it.each([
      ['an address at a trusted origin', `${TRUSTED}/settings/upstream-accounts?tab=steam`],
      ['an address at an origin a trusted pattern matches', 'https://pr-12.preview.example/settings'],
      ["an address at the server's own origin", 'http://localhost:3000/settings'],
    ])('accepts %s (#935)', async (_, url) => {
      await expect(service.isTrustedReturnAddress(url)).resolves.toBe(true);
    });

    it.each([
      ['an address at an untrusted origin', `${UNTRUSTED}/settings`],
      ['a trusted host over the wrong scheme', 'http://app.example/settings'],
      ['a trusted origin as the userinfo of an untrusted one', `https://app.example@evil.example/settings`],
      // A route that redirects there afterwards needs an absolute address.
      ['a relative path', '/settings/upstream-accounts'],
      ['a protocol-relative address', '//evil.example/settings'],
    ])('refuses %s (#935)', async (_, url) => {
      await expect(service.isTrustedReturnAddress(url)).resolves.toBe(false);
    });

    // Turning the origin check off lets requests in from anywhere; it must not
    // let a redirect go anywhere (#935).
    it('still refuses an untrusted address when the origin check is disabled (#935)', async () => {
      const unchecked = serviceWith({ disableOriginCheck: true, disableCSRFCheck: true });

      await expect(unchecked.isTrustedReturnAddress(`${UNTRUSTED}/settings`)).resolves.toBe(false);
      await expect(unchecked.isTrustedReturnAddress(`${TRUSTED}/settings`)).resolves.toBe(true);
    });
  });

  describe('verifyApiKey', () => {
    it("resolves a valid key to its id and its owner's user id", async () => {
      const verifyApiKey = jest
        .fn()
        .mockResolvedValue({ valid: true, error: null, key: { id: 'key-1', referenceId: 'user-1' } });

      await expect(serviceOver({ verifyApiKey }).verifyApiKey('the-key')).resolves.toEqual({
        id: 'key-1',
        userId: 'user-1',
      });
      expect(verifyApiKey).toHaveBeenCalledWith({ body: { key: 'the-key' } });
    });

    it.each([
      ['a key better-auth refuses', { valid: false, error: { code: 'KEY_NOT_FOUND' }, key: null }],
      ['a valid result that carries no key', { valid: true, error: null, key: null }],
    ])('resolves %s to null', async (_, result) => {
      const verifyApiKey = jest.fn().mockResolvedValue(result);

      await expect(serviceOver({ verifyApiKey }).verifyApiKey('the-key')).resolves.toBeNull();
    });
  });

  describe('createApiKey', () => {
    const EXPIRES_AT = new Date('2027-02-21T00:00:00.000Z');

    /** What better-auth answers a server-side create with: the stored row, plus the secret once. */
    const created = (overrides: Record<string, unknown> = {}) => ({
      id: 'key-1',
      key: 'the-secret',
      start: 'the-se',
      name: 'CI',
      referenceId: 'user-1',
      enabled: true,
      expiresAt: EXPIRES_AT,
      createdAt: new Date('2026-11-23T00:00:00.000Z'),
      updatedAt: new Date('2026-11-23T00:00:00.000Z'),
      ...overrides,
    });

    // With no headers, better-auth takes the owner from `body.userId`; with
    // headers it would take the signed-in user's session instead (#1418).
    it('creates the key server-side: the owner in the body, no headers (#1418)', async () => {
      const createApiKey = jest.fn().mockResolvedValue(created());

      await serviceOver({ createApiKey }).createApiKey({ userId: 'user-1', name: 'CI', expiresInSeconds: 86_400 });

      expect(createApiKey).toHaveBeenCalledWith({ body: { userId: 'user-1', name: 'CI', expiresIn: 86_400 } });
      expect(createApiKey.mock.calls[0][0]).not.toHaveProperty('headers');
    });

    it('answers the id, the secret once, its start and its expiry (#1418)', async () => {
      const createApiKey = jest.fn().mockResolvedValue(created());

      await expect(
        serviceOver({ createApiKey }).createApiKey({ userId: 'user-1', name: 'CI', expiresInSeconds: 86_400 }),
      ).resolves.toEqual({ id: 'key-1', key: 'the-secret', start: 'the-se', expiresAt: EXPIRES_AT });
    });

    it('answers a null start as null (#1418)', async () => {
      const createApiKey = jest.fn().mockResolvedValue(created({ start: null }));

      await expect(
        serviceOver({ createApiKey }).createApiKey({ userId: 'user-1', name: 'CI', expiresInSeconds: 86_400 }),
      ).resolves.toMatchObject({ start: null });
    });

    // Every key is given an expiry, so a key better-auth stored without one
    // would never expire: refused loudly rather than answered (#1418).
    it('throws when better-auth stored the key without an expiry (#1418)', async () => {
      const createApiKey = jest.fn().mockResolvedValue(created({ expiresAt: null }));

      await expect(
        serviceOver({ createApiKey }).createApiKey({ userId: 'user-1', name: 'CI', expiresInSeconds: 86_400 }),
      ).rejects.toThrow('key-1');
    });
  });

  describe('findUserById', () => {
    /** A real instance over the memory adapter, with one field better-auth must never return. */
    const serviceOverMemory = () => {
      const auth = betterAuth({
        telemetry: { enabled: false },
        secret: TEST_SECRET,
        baseURL: 'http://localhost:3000',
        database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
        user: { additionalFields: { privateNote: { type: 'string', required: false, returned: false } } },
        plugins: [admin()],
      });

      return { auth, service: new AuthService(auth as unknown as ReturnType<typeof authFactory>) };
    };

    it("returns the user as a session carries it: the admin plugin's ban included, unreturned fields left out", async () => {
      const { auth, service } = serviceOverMemory();
      const context = await auth.$context;
      // better-auth 1.7 asks where a user came from, to run its optional
      // `validateUserInfo` gate, which this instance leaves unset (#1016).
      const created = await context.internalAdapter.createUser(
        {
          email: 'alice@example.test',
          name: 'alice',
          emailVerified: false,
          privateNote: 'not for the wire',
        },
        { method: 'email-password' },
      );

      const found = await service.findUserById(created.id);

      expect(found).toMatchObject({ id: created.id, email: 'alice@example.test', name: 'alice', banned: false });
      expect(found).not.toHaveProperty('privateNote');
    });

    it('returns null for an id no user has', async () => {
      const { service } = serviceOverMemory();

      await expect(service.findUserById('no-such-user')).resolves.toBeNull();
    });
  });

  describe('hasSessionCredential', () => {
    const service = serviceOver({});

    it.each<[string, IncomingHttpHeaders]>([
      ['a session cookie among others', { cookie: `theme=dark; ${SESSION_COOKIE}` }],
      ['a Bearer Authorization header', { authorization: 'Bearer the-token' }],
    ])('finds %s', (_, headers) => {
      expect(service.hasSessionCredential(headers)).toBe(true);
    });

    it.each<[string, IncomingHttpHeaders]>([
      ['cookies that hold no session cookie', { cookie: 'theme=dark; lb=2' }],
      ['an Authorization header of another scheme', { authorization: 'Basic dXNlcjpwYXNz' }],
      ['a request with neither', {}],
    ])('finds none in %s', (_, headers) => {
      expect(service.hasSessionCredential(headers)).toBe(false);
    });
  });
});
