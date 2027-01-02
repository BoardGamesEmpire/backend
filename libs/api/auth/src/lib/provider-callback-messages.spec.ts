import type { I18nPath } from '@bge/i18n';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware, getOAuthState } from 'better-auth/api';
import Keyv from 'keyv';
import { memoryAuthStorage } from './memory-auth-storage.fixture';
import { createProviderCallbackMessages, providerRefusalMessage } from './provider-callback-messages';

const ORIGIN = 'http://localhost:3000';

const render = (key: I18nPath): string => `rendered:${key}`;

/**
 * A real better-auth instance with the hook as its after hook, as
 * `authFactory` runs it, and a social provider whose authorization URL is
 * built locally: a sign-in can start, and a provider's answer can come back
 * to the callback, without a provider to talk to.
 */
function createInstance(options: { readonly warn?: jest.Mock } = {}) {
  const messages = createProviderCallbackMessages({ render, readOAuthState: getOAuthState });

  return betterAuth({
    telemetry: { enabled: false },
    logger: options.warn === undefined ? { disabled: true } : { level: 'warn', log: options.warn },
    secret: 'a-test-secret-that-is-long-enough-for-better-auth',
    baseURL: `${ORIGIN}/api/auth`,
    basePath: '/api/auth',
    secondaryStorage: memoryAuthStorage(new Keyv({ throwOnErrors: true })),
    emailAndPassword: { enabled: true },
    socialProviders: { github: { clientId: 'client-id', clientSecret: 'client-secret' } },
    hooks: {
      after: createAuthMiddleware(async (context) => messages.afterRoute(context)),
    },
  });
}

type Instance = ReturnType<typeof createInstance>;

const cookiesOf = (response: Response): string =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');

/** Starts a web sign-in: its state, and the browser's cookie that binds it. */
async function startSignIn(auth: Instance, errorCallbackURL = '/sign-in-failed', callbackURL = '/home') {
  const response = await auth.handler(
    new Request(`${ORIGIN}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({ provider: 'github', callbackURL, errorCallbackURL }),
    }),
  );
  const { url } = (await response.json()) as { url: string };

  return { state: new URL(url).searchParams.get('state') ?? '', cookie: cookiesOf(response) };
}

/** Starts a link from a signed-in user's sign-in methods: its state, and the browser's cookies. */
async function startLink(auth: Instance) {
  const post = (path: string, body: Record<string, string>, cookie = '') =>
    auth.handler(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, cookie },
        body: JSON.stringify(body),
      }),
    );
  const session = cookiesOf(
    await post('/sign-up/email', { name: 'Ada', email: 'ada@example.test', password: 'a-long-password' }),
  );
  const response = await post(
    '/link-social',
    { provider: 'github', callbackURL: '/sign-in-methods', errorCallbackURL: '/link-failed' },
    session,
  );
  const { url } = (await response.json()) as { url: string };

  return { state: new URL(url).searchParams.get('state') ?? '', session, cookie: cookiesOf(response) };
}

const callback = (auth: Instance, query: Record<string, string>, cookie = ''): Promise<Response> =>
  auth.handler(
    new Request(`${ORIGIN}/api/auth/callback/github?${new URLSearchParams(query).toString()}`, {
      headers: { cookie },
    }),
  );

/** Runs the hook on a link's callback that answers with the link's own `callbackURL`. */
const answerLink = (options: {
  readonly callbackURL: string;
  readonly query: Record<string, string>;
  readonly redirect: (url: string) => unknown;
}): Promise<void> =>
  createProviderCallbackMessages({
    render,
    readOAuthState: async () => ({ link: { userId: 'u1' }, callbackURL: options.callbackURL }),
  }).afterRoute({
    path: '/callback/:id',
    method: 'GET',
    query: { state: 'abc', ...options.query },
    context: {
      returned: new APIError('FOUND', undefined, { location: options.callbackURL }),
      newSession: null,
      logger: { warn: jest.fn() },
    },
    redirect: options.redirect,
  });

const locationOf = (response: Response): string => response.headers.get('location') ?? '';

const queryOf = (response: Response): Record<string, string> =>
  Object.fromEntries(new URL(locationOf(response), ORIGIN).searchParams);

describe('providerRefusalMessage', () => {
  it.each([
    ['no_code', 'errors.auth.sign_in_provider_flow_expired'],
    ['invalid_code', 'errors.auth.sign_in_provider_retry'],
    ['unable_to_get_user_info', 'errors.auth.sign_in_provider_answer_unusable'],
    ['access_denied', 'errors.auth.sign_in_provider_cancelled'],
    ['account_already_linked_to_different_user', 'errors.auth.provider_link_taken'],
    ['unable_to_link_account', 'errors.auth.sign_in_provider_unavailable'],
    ['account_not_linked', 'errors.auth.sign_in_provider_not_linked'],
    ['email_not_verified', 'errors.auth.sign_in_email_unconfirmed'],
    ['signup_disabled', 'errors.auth.registration_disabled'],
    ['BANNED_USER', 'errors.auth.user_banned'],
    ['validation_failed', 'errors.auth.sign_in_provider_unavailable'],
    ['temporarily_unavailable', 'errors.auth.sign_in_provider_unavailable'],
  ])('gives %s its group message (#1056)', (code, key) => {
    expect(providerRefusalMessage(code)).toBe(key);
  });

  // On a sign-in it is a database error or an orphaned account; on a link,
  // the link's own failure, which the person can retry (#1056).
  it('tells a link, not a sign-in, to link unable_to_link_account again (#1056)', () => {
    expect(providerRefusalMessage('unable_to_link_account', 'link')).toBe('errors.auth.provider_link_failed');
  });

  // The person linking is already signed in, so no link is told it wasn't
  // signed in, or to sign in again (#2121).
  it.each([
    ['no_code', 'errors.auth.provider_link_flow_expired'],
    ['invalid_code', 'errors.auth.provider_link_retry'],
    ['unable_to_get_user_info', 'errors.auth.provider_link_answer_unusable'],
    ['invalid_scope', 'errors.auth.provider_link_answer_unusable'],
    ['access_denied', 'errors.auth.provider_link_cancelled'],
    ['account_already_linked_to_different_user', 'errors.auth.provider_link_taken'],
    ['validation_failed', 'errors.auth.provider_link_unavailable'],
    ['temporarily_unavailable', 'errors.auth.provider_link_unavailable'],
    ['email_does_not_match', 'errors.auth.provider_link_failed'],
    ['account_not_linked', 'errors.auth.provider_link_failed'],
    ['login_required', 'errors.auth.provider_link_failed'],
    ['something_new', 'errors.auth.provider_link_failed'],
    ['toString', 'errors.auth.provider_link_failed'],
    ['__proto__', 'errors.auth.provider_link_failed'],
  ])('gives %s on a link its link message (#2121)', (code, key) => {
    expect(providerRefusalMessage(code, 'link')).toBe(key);
  });

  // better-auth refuses these before it knows whether the flow is a link or a
  // sign-in, so the message has to be true of both (#2121).
  it.each([
    ['state_mismatch', 'errors.auth.provider_flow_expired'],
    ['state_not_found', 'errors.auth.provider_flow_expired'],
    ['state_invalid', 'errors.auth.provider_flow_expired'],
    ['invalid_callback_request', 'errors.auth.provider_flow_expired'],
    ['internal_server_error', 'errors.auth.provider_flow_unavailable'],
  ])('gives %s one message for a link and a sign-in alike (#2121)', (code, key) => {
    expect(providerRefusalMessage(code, 'link')).toBe(key);
    expect(providerRefusalMessage(code, 'sign-in')).toBe(key);
  });

  // Every code gets a message, including one nobody has seen yet (#1056).
  it.each(['login_required', 'something_new', 'toString', '__proto__'])(
    'falls back for a code it does not know: %s (#1056)',
    (code) => {
      expect(providerRefusalMessage(code)).toBe('errors.auth.sign_in_provider_failed');
    },
  );
});

describe('createProviderCallbackMessages', () => {
  describe('better-auth refusals with no message', () => {
    it('adds one to a refusal sent to the error address, keeping the code (#1056)', async () => {
      const auth = createInstance();
      const { state, cookie } = await startSignIn(auth);

      const response = await callback(auth, { state }, cookie);

      expect(response.status).toBe(302);
      expect(locationOf(response).startsWith('/sign-in-failed?')).toBe(true);
      expect(queryOf(response)).toEqual({
        error: 'no_code',
        error_description: 'rendered:errors.auth.sign_in_provider_flow_expired',
      });
    });

    // With no state there is no error address: better-auth sends the browser
    // to its own error page, which shows the message (#1050).
    it('adds one to a refusal sent to the server error page (#1050)', async () => {
      const auth = createInstance();

      const response = await callback(auth, { code: 'abc' });

      expect(new URL(locationOf(response)).pathname).toBe('/api/auth/error');
      expect(queryOf(response)).toEqual({
        error: 'state_not_found',
        error_description: 'rendered:errors.auth.provider_flow_expired',
      });
    });

    // The browser binding is gone, as when the state cookie outlives its five
    // minutes (#1050).
    it('tells a sign-in that outlived its state cookie to start again (#1050)', async () => {
      const auth = createInstance();
      const { state } = await startSignIn(auth);

      const response = await callback(auth, { state, code: 'abc' });

      expect(queryOf(response)).toEqual({
        error: 'state_mismatch',
        error_description: 'rendered:errors.auth.provider_flow_expired',
      });
    });
  });

  // Run through better-auth, so what it knows of the flow at each refusal is
  // its own answer and not this spec's (#2121).
  describe('a link a signed-in user started (#2121)', () => {
    // Its state cookie lasts five minutes. Without it better-auth refuses
    // before it hands on the flow, so nothing says this was a link.
    it('does not tell a link that outlived its state cookie to sign in again', async () => {
      const auth = createInstance();
      const { state, session } = await startLink(auth);

      const response = await callback(auth, { state, code: 'abc' }, session);

      expect(locationOf(response).startsWith('/link-failed?')).toBe(true);
      expect(queryOf(response)).toEqual({
        error: 'state_mismatch',
        error_description: 'rendered:errors.auth.provider_flow_expired',
      });
    });

    it('describes a link the provider refused as a link, and logs it as one', async () => {
      const warn = jest.fn();
      const auth = createInstance({ warn });
      const { state, session, cookie } = await startLink(auth);

      const response = await callback(auth, { state, error: 'access_denied' }, `${session}; ${cookie}`);

      expect(queryOf(response)).toEqual({
        error: 'access_denied',
        error_description: 'rendered:errors.auth.provider_link_cancelled',
      });
      expect(warn).toHaveBeenCalledWith(
        'warn',
        'A sign-in provider refused a link',
        expect.objectContaining({ providerId: 'github', code: 'access_denied' }),
      );
    });
  });

  describe("a provider's own refusal", () => {
    it("replaces the provider's words with this server's, and logs them (#1056)", async () => {
      const warn = jest.fn();
      const auth = createInstance({ warn });
      const { state, cookie } = await startSignIn(auth);

      const response = await callback(
        auth,
        { state, error: 'access_denied', error_description: 'Der Benutzer hat abgelehnt' },
        cookie,
      );

      expect(queryOf(response)).toEqual({
        error: 'access_denied',
        error_description: 'rendered:errors.auth.sign_in_provider_cancelled',
      });
      expect(warn).toHaveBeenCalledWith('warn', 'A sign-in provider refused a sign-in', {
        providerId: 'github',
        code: 'access_denied',
        providerDescription: 'Der Benutzer hat abgelehnt',
      });
    });

    // Anyone holding a state can send the callback any `error` and
    // description: they go to the log as fields, cut short (#1056).
    it('logs what the provider sent as fields, cut short (#1056)', async () => {
      const warn = jest.fn();
      const auth = createInstance({ warn });
      const { state, cookie } = await startSignIn(auth);

      await callback(auth, { state, error: `e${'x'.repeat(999)}`, error_description: 'y'.repeat(5000) }, cookie);

      const [, message, fields] = warn.mock.calls[0] as [string, string, Record<string, string>];
      expect(message).toBe('A sign-in provider refused a sign-in');
      expect(fields['code']).toHaveLength(257);
      expect(fields['providerDescription']).toHaveLength(257);
    });

    // better-auth appends its refusal after the client's own query, which
    // may carry an `error` and a description of the client's (#1056).
    it("reads the refusal's code, not one the client's error address carries (#1056)", async () => {
      const warn = jest.fn();
      const auth = createInstance({ warn });
      const { state, cookie } = await startSignIn(auth, '/fail?error=provider&error_description=ours');

      const response = await callback(
        auth,
        { state, error: 'access_denied', error_description: 'Der Benutzer hat abgelehnt' },
        cookie,
      );

      expect(locationOf(response)).toBe(
        '/fail?error=provider&error_description=ours&error=access_denied' +
          '&error_description=rendered%3Aerrors.auth.sign_in_provider_cancelled',
      );
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('gives a provider code it does not know the fallback message (#1056)', async () => {
      const auth = createInstance();
      const { state, cookie } = await startSignIn(auth);

      const response = await callback(auth, { state, error: 'login_required' }, cookie);

      expect(queryOf(response)).toEqual({
        error: 'login_required',
        error_description: 'rendered:errors.auth.sign_in_provider_failed',
      });
    });

    // The provider's `error` came back, but the state check refused first: the
    // refusal is better-auth's, and its code is the one described.
    it("describes the state's refusal when it comes before the provider's (#1056)", async () => {
      const auth = createInstance();
      const { state } = await startSignIn(auth);

      const response = await callback(auth, { state, error: 'access_denied' });

      expect(queryOf(response)).toEqual({
        error: 'state_mismatch',
        error_description: 'rendered:errors.auth.provider_flow_expired',
      });
    });
  });

  // A gate refuses inside the callback, which turns its code and message into
  // the redirect's `error` and `error_description` (#1016).
  it("keeps a message this server's gate already gave (#1016)", async () => {
    const messages = createProviderCallbackMessages({ render, readOAuthState: async () => null });
    const location = '/sign-in-failed?error=SIGN_IN_PROVIDER_EMAIL_UNVERIFIED&error_description=Confirm+it';
    const redirect = jest.fn();

    await messages.afterRoute({
      path: '/callback/:id',
      method: 'GET',
      params: { id: 'github' },
      query: { state: 'abc', code: 'xyz' },
      context: {
        returned: new APIError('FOUND', undefined, { location }),
        newSession: null,
        logger: { warn: jest.fn() },
      },
      redirect,
    });

    expect(redirect).not.toHaveBeenCalled();
  });

  // better-auth's own description for its code, and a plugin's, is fixed
  // English: the admin plugin's ban among them (#1056).
  it.each([
    ['BANNED_USER', 'You+have+been+banned+from+this+application', 'errors.auth.user_banned'],
    ['validation_failed', 'User+validation+failed', 'errors.auth.sign_in_provider_unavailable'],
    ['account_ownership_conflict', 'Account+is+already+linked', 'errors.auth.sign_in_provider_failed'],
  ])('replaces better-auth\u2019s English for %s (#1056)', async (code, english, key) => {
    const messages = createProviderCallbackMessages({ render, readOAuthState: async () => null });
    const redirect = jest.fn((url: string) => url);

    await expect(
      messages.afterRoute({
        path: '/callback/:id',
        method: 'GET',
        query: { state: 'abc', code: 'xyz' },
        context: {
          returned: new APIError('FOUND', undefined, {
            location: `/sign-in-failed?error=${code}&error_description=${english}`,
          }),
          newSession: null,
          logger: { warn: jest.fn() },
        },
        redirect,
      }),
    ).rejects.toEqual(expect.any(String));

    expect(redirect).toHaveBeenCalledWith(`/sign-in-failed?error=${code}&error_description=rendered%3A${key}`);
  });

  // The same code means a different thing on a link (#1056).
  it.each([
    ['a link', { link: { userId: 'u1' }, callbackURL: '/settings' }, 'errors.auth.provider_link_failed'],
    ['a sign-in', { callbackURL: '/home' }, 'errors.auth.sign_in_provider_unavailable'],
  ])('describes unable_to_link_account on %s (#1056)', async (_flow, state, key) => {
    const messages = createProviderCallbackMessages({ render, readOAuthState: async () => state });
    const redirect = jest.fn((url: string) => url);

    await expect(
      messages.afterRoute({
        path: '/callback/:id',
        method: 'GET',
        query: { state: 'abc', code: 'xyz' },
        context: {
          returned: new APIError('FOUND', undefined, { location: '/failed?error=unable_to_link_account' }),
          newSession: null,
          logger: { warn: jest.fn() },
        },
        redirect,
      }),
    ).rejects.toEqual(expect.any(String));

    expect(redirect).toHaveBeenCalledWith(`/failed?error=unable_to_link_account&error_description=rendered%3A${key}`);
  });

  // The person linking is already signed in: a provider's refusal, or a code
  // nobody has seen yet, reads as a link that didn't go through (#2121).
  it.each([
    ['access_denied', 'errors.auth.provider_link_cancelled'],
    ['something_new', 'errors.auth.provider_link_failed'],
  ])('describes %s on a link as a link (#2121)', async (code, key) => {
    const messages = createProviderCallbackMessages({
      render,
      readOAuthState: async () => ({ link: { userId: 'u1' }, callbackURL: '/settings' }),
    });
    const redirect = jest.fn((url: string) => url);

    await expect(
      messages.afterRoute({
        path: '/callback/:id',
        method: 'GET',
        query: { state: 'abc', error: code },
        context: {
          returned: new APIError('FOUND', undefined, { location: `/failed?error=${code}` }),
          newSession: null,
          logger: { warn: jest.fn() },
        },
        redirect,
      }),
    ).rejects.toEqual(expect.any(String));

    expect(redirect).toHaveBeenCalledWith(`/failed?error=${code}&error_description=rendered%3A${key}`);
  });

  // The client's own query is kept as written, as better-auth's
  // appendQueryParams keeps it: a signed address must survive (#1056).
  it("keeps the client's query byte for byte (#1056)", async () => {
    const auth = createInstance();
    const { state, cookie } = await startSignIn(auth, '/fail?sig=abc~def&next=/x%20y&flag');

    const response = await callback(auth, { state }, cookie);

    expect(locationOf(response)).toBe(
      '/fail?sig=abc~def&next=/x%20y&flag&error=no_code' +
        '&error_description=rendered%3Aerrors.auth.sign_in_provider_flow_expired',
    );
  });

  // Only the query changes. A path the URL parser would normalize, as here
  // to a protocol-relative `//elsewhere.example`, is kept as written (#1056).
  it.each([
    ['/sign-in-failed?error=no_code', '/sign-in-failed'],
    ['/a/..//elsewhere.example?error=no_code#top', '/a/..//elsewhere.example'],
    ['https://client.example/fail?x=1&error=no_code', 'https://client.example/fail'],
  ])('changes only the query of %s (#1056)', async (location, address) => {
    const messages = createProviderCallbackMessages({ render, readOAuthState: async () => null });
    const redirect = jest.fn((url: string) => url);

    await expect(
      messages.afterRoute({
        path: '/callback/:id',
        method: 'GET',
        query: {},
        context: {
          returned: new APIError('FOUND', undefined, { location }),
          newSession: null,
          logger: { warn: jest.fn() },
        },
        redirect,
      }),
    ).rejects.toEqual(expect.any(String));

    const sent = String(redirect.mock.calls[0]?.[0]);
    expect(sent.startsWith(`${address}?`)).toBe(true);
    expect(sent.endsWith(location.includes('#') ? '#top' : '')).toBe(true);
    expect(new URLSearchParams(sent.slice(address.length + 1).split('#')[0]).get('error_description')).toBe(
      'rendered:errors.auth.sign_in_provider_flow_expired',
    );
  });

  // A link that went through creates no session, and is sent to the flow's
  // own `callbackURL`, which the client chose and may carry an `error` of its
  // own: it's no refusal (#1056).
  it('leaves a link that went through alone (#1056)', async () => {
    const redirect = jest.fn();

    await answerLink({ callbackURL: '/settings?error=none&tab=links', query: { code: 'xyz' }, redirect });

    expect(redirect).not.toHaveBeenCalled();
  });

  // A client's success address can be the very address its refusal comes out
  // as. Neither of these went through, so both get a message (#1056).
  describe('a refusal whose address is also the success address', () => {
    it('describes a refused sign-in: one that went through has a session (#1056)', async () => {
      const auth = createInstance();
      const { state, cookie } = await startSignIn(auth, '/fail', '/fail?error=no_code');

      const response = await callback(auth, { state }, cookie);

      expect(locationOf(response)).toBe(
        '/fail?error=no_code&error_description=rendered%3Aerrors.auth.sign_in_provider_flow_expired',
      );
    });

    it("describes a link the provider refused: the callback carries the provider's error (#1056)", async () => {
      const redirect = jest.fn((url: string) => url);

      await expect(
        answerLink({ callbackURL: '/fail?error=access_denied', query: { error: 'access_denied' }, redirect }),
      ).rejects.toEqual(expect.any(String));

      expect(redirect).toHaveBeenCalledWith(
        '/fail?error=access_denied&error_description=rendered%3Aerrors.auth.provider_link_cancelled',
      );
    });
  });

  it('leaves a POST answer alone: better-auth sends it back as a GET (#1056)', async () => {
    const auth = createInstance();
    const { state } = await startSignIn(auth);

    const response = await auth.handler(
      new Request(`${ORIGIN}/api/auth/callback/github`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ state, error: 'access_denied' }).toString(),
      }),
    );

    const location = new URL(locationOf(response));
    expect(location.pathname).toBe('/api/auth/callback/github');
    expect(location.searchParams.has('error_description')).toBe(false);
  });

  it('leaves other routes alone (#1056)', async () => {
    const auth = createInstance();

    const response = await auth.handler(new Request(`${ORIGIN}/api/auth/error?error=state_mismatch`));

    expect(response.status).toBe(200);
  });
});
