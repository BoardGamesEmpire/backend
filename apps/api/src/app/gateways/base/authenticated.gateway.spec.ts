import type { AuthService } from '@bge/auth';
import { databaseUnreachable } from '@bge/database/testing';
import type { I18nTranslations, LocaleResolutionService } from '@bge/i18n';
import { CodedHttpException, t } from '@bge/i18n';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { I18nService } from 'nestjs-i18n';
import type { Namespace, Socket } from 'socket.io';
import { WsConnectionRefusal } from '../filters';
import { AuthenticatedGateway } from './authenticated.gateway';
import type { WsFrameScope } from './ws-frame-scope';
import { WsTranslator } from './ws-translator';

class TestGateway extends AuthenticatedGateway {
  protected readonly logger = new Logger(TestGateway.name);
}

class OtherTestGateway extends AuthenticatedGateway {
  protected readonly logger = new Logger(OtherTestGateway.name);
}

type Middleware = (client: Socket, next: (error?: Error) => void) => void;

/** A namespace that records the middleware gateways register on it, and ignores their listeners. */
function fakeNamespace(): { middleware: Middleware[]; namespace: Namespace } {
  const middleware: Middleware[] = [];
  const namespace = { use: (fn: Middleware) => middleware.push(fn), on: jest.fn() } as unknown as Namespace;

  return { namespace, middleware };
}

/** Runs a connection through every middleware, in order, until one refuses it. */
async function handshake(middleware: Middleware[], client: Socket): Promise<Error | undefined> {
  for (const fn of middleware) {
    const refusal = await new Promise<Error | undefined>((next) => fn(client, next));
    if (refusal) {
      return refusal;
    }
  }

  return undefined;
}

const frameScope = { bind: jest.fn() } as unknown as WsFrameScope;

const connection = ({
  token = 'token-1',
  acceptLanguage,
  headers = {},
}: { acceptLanguage?: string; headers?: Record<string, string>; token?: string | null } = {}): Socket =>
  ({
    id: 'socket-1',
    handshake: {
      auth: token === null ? {} : { token },
      headers: { ...(acceptLanguage && { 'accept-language': acceptLanguage }), ...headers },
    },
    conn: { once: jest.fn(), off: jest.fn() },
    data: {},
    join: jest.fn(),
    onAny: jest.fn(),
  }) as unknown as Socket;

const COOKIE = 'bge_auth_.session_token=cookie-token.signature';
const TRUSTED_ORIGIN = 'https://app.example';

/**
 * An auth service whose every credential looks up `session`, and which
 * trusts a cookie from {@link TRUSTED_ORIGIN} alone.
 */
const authServiceFor = (session: unknown, valid = true) =>
  ({
    getSessionFromHeaders: jest.fn().mockResolvedValue(session),
    isValidSession: () => valid,
    isTrustedCookieRequest: jest.fn(async ({ origin }: { origin?: string }) => origin === TRUSTED_ORIGIN),
  }) as unknown as AuthService;

const liveSession = {
  user: { id: 'user-1', isAnonymous: false },
  session: { id: 'session-1', createdAt: new Date(0), expiresAt: new Date(Date.now() + 60 * 60_000) },
};

describe('AuthenticatedGateway', () => {
  let resolve: jest.Mock;
  let translator: WsTranslator;

  beforeEach(() => {
    resolve = jest.fn().mockResolvedValue('fr');
    // Names the key and the locale it was asked for, so a test reads both.
    const i18n = { translate: (key: string, { lang }: { lang: string }) => `${lang}:${key}` };
    translator = new WsTranslator(
      { resolve } as unknown as LocaleResolutionService,
      i18n as unknown as I18nService<I18nTranslations>,
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['an error', new Error('connect ECONNREFUSED redis:6379')],
    ['an HTTP exception with no catalog key', new ServiceUnavailableException('connect ECONNREFUSED redis:6379')],
  ])('refuses a connection whose session cannot be looked up, by %s, with a 500, and logs why', async (_, outage) => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const authService = { getSessionFromHeaders: jest.fn().mockRejectedValue(outage) } as unknown as AuthService;
    const { namespace, middleware } = fakeNamespace();

    new TestGateway(authService, frameScope, translator).afterInit(namespace);
    const refusal = await handshake(middleware, connection({ acceptLanguage: 'fr' }));

    // The client reads the message and `data` on `connect_error`; neither
    // names the cause. Like the HTTP 500's, its copy comes from the catalog,
    // in the handshake's locale (#527).
    expect(refusal).toBeInstanceOf(WsConnectionRefusal);
    expect(refusal).toMatchObject({
      message: 'fr:errors.request.failed',
      data: { statusCode: 500, error: 'Internal Server Error', message: 'fr:errors.request.failed' },
    });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ acceptLanguage: 'fr' }));
    expect(logged).toHaveBeenCalledWith(`WS connection failed: socketId=socket-1: ${outage.message}`, outage.stack);
  });

  it('refuses a handshake during a database outage 503 DATABASE_UNAVAILABLE (#1172)', async () => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const outage = databaseUnreachable();
    const authService = { getSessionFromHeaders: jest.fn().mockRejectedValue(outage) } as unknown as AuthService;
    const { namespace, middleware } = fakeNamespace();

    new TestGateway(authService, frameScope, translator).afterInit(namespace);
    const refusal = await handshake(middleware, connection({ acceptLanguage: 'fr' }));

    expect(refusal).toBeInstanceOf(WsConnectionRefusal);
    expect(refusal).toMatchObject({ message: 'fr:errors.database.unavailable' });
    expect((refusal as WsConnectionRefusal).data).toEqual({
      statusCode: 503,
      error: 'Service Unavailable',
      message: 'fr:errors.database.unavailable',
      code: 'DATABASE_UNAVAILABLE',
    });
    expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ acceptLanguage: 'fr' }));
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('socket-1'), outage.stack);
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('code=P1001'), outage.stack);
  });

  // The predicate reads an error's `cause`, so an HTTP exception carrying a
  // driver error keeps its own answer, as it does over HTTP (#1172).
  it('keeps the status of an HTTP exception whose cause is a database outage (#1172)', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const refused = new CodedHttpException(503, 'SESSION_UNAVAILABLE', t('errors.auth.session_unavailable'), {
      cause: { code: '57P01' },
    });
    const authService = { getSessionFromHeaders: jest.fn().mockRejectedValue(refused) } as unknown as AuthService;
    const { namespace, middleware } = fakeNamespace();

    new TestGateway(authService, frameScope, translator).afterInit(namespace);
    const refusal = await handshake(middleware, connection({ acceptLanguage: 'fr' }));

    expect((refusal as WsConnectionRefusal).data).toMatchObject({ code: 'SESSION_UNAVAILABLE' });
  });

  it("looks up a connection's session once, however many gateways share its namespace", async () => {
    const getSessionFromHeaders = jest.fn().mockResolvedValue(null);
    const authService = { getSessionFromHeaders, isValidSession: () => false } as unknown as AuthService;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { namespace, middleware } = fakeNamespace();

    new TestGateway(authService, frameScope, translator).afterInit(namespace);
    new OtherTestGateway(authService, frameScope, translator).afterInit(namespace);
    await handshake(middleware, connection());

    expect(getSessionFromHeaders).toHaveBeenCalledTimes(1);
  });

  describe('the credential', () => {
    beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));

    it("looks up the token's session from the token alone, and checks no origin", async () => {
      const authService = authServiceFor(liveSession);
      const { namespace, middleware } = fakeNamespace();
      const client = connection({
        headers: { authorization: 'Bearer other-token', cookie: COOKIE, origin: 'https://evil.example' },
      });

      new TestGateway(authService, frameScope, translator).afterInit(namespace);

      await expect(handshake(middleware, client)).resolves.toBeUndefined();
      expect(authService.getSessionFromHeaders).toHaveBeenCalledWith({ authorization: 'Bearer token-1' });
      expect(authService.isTrustedCookieRequest).not.toHaveBeenCalled();
      expect(client.data).toMatchObject({ userId: 'user-1' });
    });

    it('connects with the Authorization header alone when no token is sent, and checks no origin', async () => {
      const authService = authServiceFor(liveSession);
      const { namespace, middleware } = fakeNamespace();
      const client = connection({ token: null, headers: { authorization: 'Bearer header-token', cookie: COOKIE } });

      new TestGateway(authService, frameScope, translator).afterInit(namespace);

      await expect(handshake(middleware, client)).resolves.toBeUndefined();
      expect(authService.getSessionFromHeaders).toHaveBeenCalledWith({ authorization: 'Bearer header-token' });
      expect(authService.isTrustedCookieRequest).not.toHaveBeenCalled();
    });

    it('connects with the cookie alone from a trusted origin', async () => {
      const authService = authServiceFor(liveSession);
      const { namespace, middleware } = fakeNamespace();
      const client = connection({ token: null, headers: { cookie: COOKIE, origin: TRUSTED_ORIGIN } });

      new TestGateway(authService, frameScope, translator).afterInit(namespace);

      await expect(handshake(middleware, client)).resolves.toBeUndefined();
      expect(authService.isTrustedCookieRequest).toHaveBeenCalledWith(client.handshake.headers);
      expect(authService.getSessionFromHeaders).toHaveBeenCalledWith({ cookie: COOKIE });
      expect(client.data).toMatchObject({ userId: 'user-1' });
    });

    it.each([
      ['an untrusted origin', { origin: 'https://evil.example' }],
      ['no origin', {}],
    ])('refuses a cookie from %s with a 403, before looking its session up', async (_, origin) => {
      const authService = authServiceFor(liveSession);
      const { namespace, middleware } = fakeNamespace();
      const client = connection({ token: null, acceptLanguage: 'fr', headers: { cookie: COOKIE, ...origin } });

      new TestGateway(authService, frameScope, translator).afterInit(namespace);
      const refusal = await handshake(middleware, client);

      expect(refusal).toBeInstanceOf(WsConnectionRefusal);
      expect(refusal).toMatchObject({
        message: 'fr:errors.auth.untrusted_origin',
        data: { statusCode: 403, message: 'fr:errors.auth.untrusted_origin' },
      });
      expect(authService.getSessionFromHeaders).not.toHaveBeenCalled();
      expect(client.data).toEqual({});
    });
  });

  describe('the locale', () => {
    it("stores the connection's locale, from its user's preference and the handshake's Accept-Language", async () => {
      const authService = authServiceFor(liveSession);
      const { namespace, middleware } = fakeNamespace();
      const client = connection({ acceptLanguage: 'fr-CA,fr;q=0.9' });

      new TestGateway(authService, frameScope, translator).afterInit(namespace);

      await expect(handshake(middleware, client)).resolves.toBeUndefined();
      expect(resolve).toHaveBeenCalledWith({ userId: 'user-1', acceptLanguage: 'fr-CA,fr;q=0.9' });
      expect(client.data).toMatchObject({ userId: 'user-1', locale: 'fr' });
    });

    it('connects in the fallback locale when its locale cannot be resolved, and logs why', async () => {
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      resolve.mockRejectedValue(new Error('supported locales not loaded'));
      const authService = authServiceFor(liveSession);
      const { namespace, middleware } = fakeNamespace();
      const client = connection();

      new TestGateway(authService, frameScope, translator).afterInit(namespace);

      await expect(handshake(middleware, client)).resolves.toBeUndefined();
      expect(client.data).toMatchObject({ locale: 'en' });
      // One argument: nestjs-pino drops a second one at warn, so the error's
      // message rides in the line (#1426).
      expect(warned.mock.calls).toEqual([
        ["WS locale resolution failed; continuing with 'en': socketId=socket-1: supported locales not loaded"],
      ]);
    });
  });

  describe('an incoming packet', () => {
    // socket.io calls the listener for every packet, before any guard, and a
    // binary packet can name one attachment many times, so serializing its
    // payload could exhaust the heap (#608). The client picks the event name
    // too, so the line keeps only its first 64 characters.
    it("logs an incoming packet's event name, cut to 64 characters, and never reads its payload (#608)", async () => {
      const debugged = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const authService = authServiceFor(liveSession);
      const { namespace, middleware } = fakeNamespace();
      const client = connection();

      new TestGateway(authService, frameScope, translator).afterInit(namespace);
      await handshake(middleware, client);

      const [[listener]] = jest.mocked(client.onAny).mock.calls;
      const untouchable = new Proxy(
        {},
        {
          get: () => {
            throw new Error('the payload was read');
          },
        },
      );
      listener(`${'a'.repeat(64)}${'b'.repeat(1000)}`, untouchable, untouchable);

      expect(debugged.mock.calls).toEqual([[`WebSocket packet: event=${'a'.repeat(64)}`]]);
    });
  });

  describe('a refusal', () => {
    beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));

    it.each([
      [
        'no token',
        connection({ token: null, acceptLanguage: 'fr' }),
        authServiceFor(null),
        401,
        'errors.auth.no_token',
      ],
      [
        'an expired or invalid session',
        connection({ acceptLanguage: 'fr' }),
        authServiceFor(null, false),
        401,
        'errors.auth.session_invalid',
      ],
      [
        'a session with no user',
        connection({ acceptLanguage: 'fr' }),
        authServiceFor({ session: {} }),
        403,
        'errors.auth.session_unresolved',
      ],
      [
        'an anonymous session',
        connection({ acceptLanguage: 'fr' }),
        authServiceFor({ user: { id: 'anon-1', isAnonymous: true }, session: {} }),
        403,
        'errors.auth.anonymous_not_permitted',
      ],
      [
        'an impersonated session',
        connection({ acceptLanguage: 'fr' }),
        authServiceFor({ user: { id: 'target-1' }, session: { impersonatedBy: 'admin-1' } }),
        403,
        'errors.auth.impersonated_session',
      ],
      [
        'an HTTP exception whose body is a catalog key',
        connection({ acceptLanguage: 'fr' }),
        {
          getSessionFromHeaders: jest
            .fn()
            .mockRejectedValue(new ServiceUnavailableException(t('errors.auth.session_unavailable'))),
        } as unknown as AuthService,
        503,
        'errors.auth.session_unavailable',
      ],
      [
        // `AuthService` answers a session store it cannot read with a 503
        // rather than a missing session (#640).
        'a session store that cannot be read',
        connection({ acceptLanguage: 'fr' }),
        {
          getSessionFromHeaders: jest
            .fn()
            .mockRejectedValue(
              new CodedHttpException(503, 'SESSION_UNAVAILABLE', t('errors.auth.session_unavailable')),
            ),
        } as unknown as AuthService,
        503,
        'errors.auth.session_unavailable',
      ],
    ])(
      "names why for %s, in the handshake's Accept-Language and no stored preference",
      async (_, client, authService, statusCode, key) => {
        const { namespace, middleware } = fakeNamespace();

        new TestGateway(authService, frameScope, translator).afterInit(namespace);
        const refusal = await handshake(middleware, client);

        expect(refusal).toBeInstanceOf(WsConnectionRefusal);
        expect(refusal).toMatchObject({
          message: `fr:${key}`,
          data: { statusCode, message: `fr:${key}` },
        });
        expect(resolve).toHaveBeenCalledWith({ acceptLanguage: 'fr' });
      },
    );

    // The rooms are joined past the last refusal, so a socket the handshake
    // turns away is never in its user's or its session's room (#1533).
    it('joins no room for a session it refuses (#1533)', async () => {
      const authService = authServiceFor({
        user: { id: 'target-1' },
        session: { id: 'session-1', impersonatedBy: 'admin-1' },
      });
      const { namespace, middleware } = fakeNamespace();
      const client = connection();

      new TestGateway(authService, frameScope, translator).afterInit(namespace);

      expect(await handshake(middleware, client)).toBeInstanceOf(WsConnectionRefusal);
      expect(client.join).not.toHaveBeenCalled();
    });

    it("carries a structured exception's code beside its rendered message, as over HTTP (#640)", async () => {
      const { namespace, middleware } = fakeNamespace();
      const authService = {
        getSessionFromHeaders: jest
          .fn()
          .mockRejectedValue(new CodedHttpException(503, 'SESSION_UNAVAILABLE', t('errors.auth.session_unavailable'))),
      } as unknown as AuthService;

      new TestGateway(authService, frameScope, translator).afterInit(namespace);
      const refusal = await handshake(middleware, connection({ acceptLanguage: 'fr' }));

      expect((refusal as WsConnectionRefusal).data).toEqual({
        statusCode: 503,
        error: 'Service Unavailable',
        message: 'fr:errors.auth.session_unavailable',
        code: 'SESSION_UNAVAILABLE',
      });
    });

    it('is still sent, with its status, when its copy cannot be rendered, and logs why', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const malformed = new Error('cannot switch from implicit to explicit numbering');
      const i18n = {
        translate: () => {
          throw malformed;
        },
      };
      const broken = new WsTranslator(
        { resolve } as unknown as LocaleResolutionService,
        i18n as unknown as I18nService<I18nTranslations>,
      );
      const { namespace, middleware } = fakeNamespace();

      new TestGateway(authServiceFor(null), frameScope, broken).afterInit(namespace);
      const refusal = await handshake(middleware, connection({ token: null }));

      expect(refusal).toMatchObject({
        message: 'errors.auth.no_token',
        data: { statusCode: 401, message: 'errors.auth.no_token' },
      });
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('errors.auth.no_token'), malformed.stack);
    }, 1_000);
  });
});
