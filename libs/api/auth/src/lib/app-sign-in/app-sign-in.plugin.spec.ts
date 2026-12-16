import { uniqueViolationWithoutMeta } from '@bge/database/testing';
import { betterAuth } from 'better-auth';
import { anonymous, bearer } from 'better-auth/plugins';
import Keyv from 'keyv';
import type { CompleteAuthStorage } from '../auth-storage';
import { memoryAuthStorage } from '../memory-auth-storage.fixture';
import { createAppSignInStore } from './app-sign-in-store';
import { APP_SIGN_IN_PATHS, appSignIn } from './app-sign-in.plugin';

const ORIGIN = 'http://localhost:3000';

/** The example pair from RFC 7636, Appendix B. */
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

/**
 * An instance with the plugin and one social provider whose authorization URL
 * is built locally, so a sign-in can start and a provider-leg error can come
 * back without a provider to talk to. Its records live in a secondary storage,
 * in memory here and Redis in the api, so better-auth keeps the OAuth state
 * there and signs a `state` cookie, as it does in the api.
 */
function createInstance(
  options: {
    readonly errorURL?: string;
    readonly freshAge?: number;
    readonly providerIds?: readonly string[];
    readonly storage?: CompleteAuthStorage;
  } = {},
) {
  return betterAuth({
    telemetry: { enabled: false },
    logger: { disabled: true },
    secret: 'a-test-secret-that-is-long-enough-for-better-auth',
    baseURL: `${ORIGIN}/api/auth`,
    basePath: '/api/auth',
    advanced: { cookiePrefix: 'bge_auth_' },
    ...(options.errorURL === undefined ? {} : { onAPIError: { errorURL: options.errorURL } }),
    secondaryStorage: options.storage ?? memoryAuthStorage(new Keyv({ throwOnErrors: true })),
    socialProviders: {
      github: { clientId: 'client-id', clientSecret: 'client-secret' },
      gitlab: { clientId: 'client-id', clientSecret: 'client-secret' },
    },
    session: { freshAge: options.freshAge ?? 60 * 60 * 24 },
    // The bearer plugin, as in the api, so a native app's session token
    // reaches the link ticket route (#1049).
    plugins: [
      appSignIn({ render: (key) => `rendered:${key}`, issuer: ORIGIN, providerIds: options.providerIds }),
      bearer(),
      // As in the api, so a user can be anonymous (#1049).
      anonymous(),
    ],
  });
}

type Instance = ReturnType<typeof createInstance>;

/** A browser's GET, with no redirect followed. */
const get = (auth: Instance, path: string, cookie?: string): Promise<Response> =>
  auth.handler(new Request(`${ORIGIN}${path}`, { headers: cookie === undefined ? {} : { cookie } }));

const startPath = (params: Record<string, string>): string =>
  `/api/auth${APP_SIGN_IN_PATHS.start}?${new URLSearchParams(params).toString()}`;

const VALID_START = {
  provider: 'github',
  redirect_uri: 'bge://oauth',
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
  state: 'app-state',
};

/** A registered user and a session of theirs, as a native app holds one after app sign-in (#1049). */
async function signedInApp(auth: Instance, email = 'linking-user@example.test') {
  const context = await auth.$context;
  const user = await context.internalAdapter.createUser(
    { email, name: email.split('@')[0], emailVerified: true },
    { method: 'admin' },
  );
  const session = await context.internalAdapter.createSession(user.id);

  return { context, user, session, headers: { authorization: `Bearer ${session.token}` } };
}

/**
 * Moves a session's sign-in back by `ms`, in the secondary storage it lives
 * in: better-auth's `updateSession` keeps `createdAt` as it was.
 */
async function backdateSession(auth: Instance, token: string, ms: number): Promise<void> {
  const storage = (await auth.$context).secondaryStorage;
  const stored = storage === undefined ? null : await storage.get(token);
  if (storage === undefined || typeof stored !== 'string') {
    throw new Error('the session is not in the secondary storage');
  }

  const record = JSON.parse(stored) as { session: { createdAt: string } };
  record.session.createdAt = new Date(new Date(record.session.createdAt).getTime() - ms).toISOString();
  await storage.set(token, JSON.stringify(record));
}

/** A POST to the link ticket route, with `body` sent as JSON unless a string is given. */
const postLinkTicket = (auth: Instance, headers: Record<string, string>, body: unknown): Promise<Response> =>
  auth.handler(
    new Request(`${ORIGIN}/api/auth${APP_SIGN_IN_PATHS.linkTicket}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  );

/** Where a redirect sends the browser. */
const locationOf = (response: Response): URL => new URL(response.headers.get('location') ?? '', ORIGIN);

/** Each `Set-Cookie` as the `name=value` a `Cookie` header sends back. */
const cookiesOf = (response: Response): string =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');

describe('appSignIn', () => {
  describe('start', () => {
    // A bad return address goes to the server's error page, since nothing can
    // go back to the app; then the request; then the provider (#1019).
    it('checks the return address, then the request, then the provider (#1019)', async () => {
      const auth = createInstance();
      const bad = { ...VALID_START, provider: 'nope', code_challenge_method: 'plain' };

      const addressRefused = await get(auth, startPath({ ...bad, redirect_uri: 'https://attacker.example/cb' }));
      expect(addressRefused.status).toBe(302);
      expect(locationOf(addressRefused).href).toBe(
        `${ORIGIN}/api/auth/error?error=APP_SIGN_IN_RETURN_ADDRESS_REFUSED&error_description=rendered%3Aerrors.auth.app_sign_in_return_address_refused`,
      );
      expect(addressRefused.headers.getSetCookie()).toEqual([]);

      const requestRefused = await get(auth, startPath(bad));
      expect(requestRefused.headers.get('location')).toBe(
        `bge://oauth?error=APP_SIGN_IN_REQUEST_INVALID&error_description=rendered%3Aerrors.auth.app_sign_in_request_invalid&state=app-state&iss=${encodeURIComponent(ORIGIN)}`,
      );

      const providerRefused = await get(auth, startPath({ ...VALID_START, provider: 'nope' }));
      expect(providerRefused.headers.get('location')).toBe(
        `bge://oauth?error=oauth_provider_not_found&error_description=rendered%3Aerrors.auth.app_sign_in_provider_not_found&state=app-state&iss=${encodeURIComponent(ORIGIN)}`,
      );
      expect(providerRefused.headers.getSetCookie()).toEqual([]);
    });

    // A value sent twice is a malformed request, not a choice between two,
    // and a `state` the app can't get back whole is refused rather than cut
    // (#1019).
    it('refuses a missing or repeated return address, an overlong state and a missing provider (#1019)', async () => {
      const auth = createInstance();
      const errorOf = (response: Response) => locationOf(response).searchParams.get('error');

      const { redirect_uri: _omitted, ...withoutAddress } = VALID_START;
      expect(errorOf(await get(auth, startPath(withoutAddress)))).toBe('APP_SIGN_IN_RETURN_ADDRESS_REFUSED');
      const repeated = `${startPath(VALID_START)}&redirect_uri=bge%3A%2F%2Foauth`;
      expect(errorOf(await get(auth, repeated))).toBe('APP_SIGN_IN_RETURN_ADDRESS_REFUSED');

      const overlong = await get(auth, startPath({ ...VALID_START, state: 's'.repeat(1025) }));
      const refused = new URL(overlong.headers.get('location') ?? '');
      expect(refused.searchParams.get('error')).toBe('APP_SIGN_IN_REQUEST_INVALID');
      expect(refused.searchParams.has('state')).toBe(false);

      const { provider: _none, ...withoutProvider } = VALID_START;
      expect(errorOf(await get(auth, startPath(withoutProvider)))).toBe('oauth_provider_not_found');
    });

    // better-auth's callback sends its errors to `onAPIError.errorURL` when
    // one is set, so app sign-in's go there too, not to a page of their own.
    it('sends a refused return address to the error page better-auth’s callback uses (#1019)', async () => {
      const auth = createInstance({ errorURL: 'https://client.example/sign-in-error' });

      const response = await get(auth, startPath({ ...VALID_START, redirect_uri: 'https://attacker.example/cb' }));

      const page = locationOf(response);
      expect(`${page.origin}${page.pathname}`).toBe('https://client.example/sign-in-error');
      expect(page.searchParams.get('error')).toBe('APP_SIGN_IN_RETURN_ADDRESS_REFUSED');
    });

    // The flow is stored, then the storage fails before the provider's
    // address is built: the app is told, with a code and a message, and the
    // flow is removed rather than left to expire (#1019).
    it('tells the app, and leaves no flow behind, when the sign-in can’t start (#1019)', async () => {
      const base = memoryAuthStorage(new Keyv({ throwOnErrors: true }));
      const flowKeys: string[] = [];
      const storage: CompleteAuthStorage = {
        ...base,
        async set(key, value, ttl) {
          if (flowKeys.length > 0) {
            throw new Error('the verification store is unreachable');
          }

          await base.set(key, value, ttl);
          if (key.includes('app-sign-in-flow:')) {
            flowKeys.push(key);
          }
        },
      };
      const auth = createInstance({ storage });

      const response = await get(auth, startPath(VALID_START));

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(
        `bge://oauth?error=APP_SIGN_IN_UNAVAILABLE&error_description=rendered%3Aerrors.auth.app_sign_in_unavailable&state=app-state&iss=${encodeURIComponent(ORIGIN)}`,
      );
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(flowKeys).toHaveLength(1);
      await expect(base.get(flowKeys[0])).resolves.toBeUndefined();
    });

    // better-auth checks its state cookie on the callback, so it has to land
    // in the browser that goes to the provider (#1019).
    it('starts the provider sign-in in the browser, with better-auth’s state cookie and no caching (#1019)', async () => {
      const auth = createInstance();

      const response = await get(auth, startPath(VALID_START));

      expect(response.status).toBe(302);
      const authorization = locationOf(response);
      expect(authorization.origin).toBe('https://github.com');
      expect(authorization.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/auth/callback/github`);
      expect(authorization.searchParams.get('state')).toEqual(expect.any(String));
      expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^bge_auth_\.state=/)]);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('pragma')).toBe('no-cache');
    });
  });

  describe('link ticket', () => {
    const VALID_MINT = { provider: 'github', code_challenge: CHALLENGE };

    // The order a client meets them in: no session, a request it can't read,
    // a session too old to link from, then the provider (#1049).
    it('refuses no session with 401, a malformed body with APP_SIGN_IN_REQUEST_INVALID, a stale session with PROVIDER_LINK_NEEDS_RECENT_SIGN_IN and an unknown provider with oauth_provider_not_found, in that order (#1049)', async () => {
      const auth = createInstance();
      const { session, headers } = await signedInApp(auth);

      expect((await postLinkTicket(auth, {}, VALID_MINT)).status).toBe(401);

      for (const body of [
        { code_challenge: CHALLENGE },
        { provider: 'github', code_challenge: 'plain-challenge' },
        '{"provider":',
      ]) {
        const malformed = await postLinkTicket(auth, headers, body);
        expect(malformed.status).toBe(400);
        await expect(malformed.json()).resolves.toEqual({
          code: 'APP_SIGN_IN_REQUEST_INVALID',
          message: 'rendered:errors.auth.app_sign_in_request_invalid',
        });
      }

      const unknownProvider = await postLinkTicket(auth, headers, { ...VALID_MINT, provider: 'nope' });
      expect(unknownProvider.status).toBe(404);
      await expect(unknownProvider.json()).resolves.toEqual({
        code: 'oauth_provider_not_found',
        message: 'rendered:errors.auth.app_sign_in_provider_not_found',
      });

      // Exactly freshAge old counts as stale, by better-auth's rule.
      await backdateSession(auth, session.token, 60 * 60 * 24 * 1000);
      for (const body of [VALID_MINT, { ...VALID_MINT, provider: 'nope' }]) {
        const stale = await postLinkTicket(auth, headers, body);
        expect(stale.status).toBe(403);
        await expect(stale.json()).resolves.toEqual({
          code: 'PROVIDER_LINK_NEEDS_RECENT_SIGN_IN',
          message: 'rendered:errors.auth.provider_link_needs_recent_sign_in',
        });
      }
    });

    it('mints a link ticket bound to the session’s user and id, the provider and the challenge (#1049)', async () => {
      const auth = createInstance();
      const { context, user, session, headers } = await signedInApp(auth);

      const response = await postLinkTicket(auth, headers, VALID_MINT);

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const { ticket } = (await response.json()) as { ticket: string };
      await expect(createAppSignInStore(context.internalAdapter).redeemLinkTicket(ticket)).resolves.toEqual({
        userId: user.id,
        sessionId: session.id,
        providerId: 'github',
        codeChallenge: CHALLENGE,
      });
    });

    // genericOAuth retries a failed startup discovery only for a request
    // that names the provider in a body it parsed or the query; `start` does
    // (#1049).
    it('mints a link ticket for a configured provider that isn’t built yet, as one whose discovery failed at startup (#1049)', async () => {
      const auth = createInstance({ providerIds: ['github', 'discovering'] });
      const { context, headers } = await signedInApp(auth);

      const response = await postLinkTicket(auth, headers, { ...VALID_MINT, provider: 'discovering' });

      expect(response.status).toBe(200);
      const { ticket } = (await response.json()) as { ticket: string };
      await expect(createAppSignInStore(context.internalAdapter).redeemLinkTicket(ticket)).resolves.toMatchObject({
        providerId: 'discovering',
      });
      expect((await postLinkTicket(auth, headers, { ...VALID_MINT, provider: 'nope' })).status).toBe(404);
    });

    // Linking never registers an anonymous user, so a link ticket isn't
    // minted for one, however fresh the session (#1049).
    it('refuses an anonymous user with PROVIDER_LINK_NEEDS_REGISTRATION (#1049)', async () => {
      const auth = createInstance();
      const context = await auth.$context;
      const user = await context.internalAdapter.createUser(
        { email: 'temp@anonymous.example.test', name: 'Anonymous', emailVerified: false, isAnonymous: true },
        { method: 'anonymous' },
      );
      const session = await context.internalAdapter.createSession(user.id);

      const response = await postLinkTicket(auth, { authorization: `Bearer ${session.token}` }, VALID_MINT);

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({
        code: 'PROVIDER_LINK_NEEDS_REGISTRATION',
        message: 'rendered:errors.auth.provider_link_needs_registration',
      });
    });

    it('mints from any session when freshAge is 0 (#1049)', async () => {
      const auth = createInstance({ freshAge: 0 });
      const { session, headers } = await signedInApp(auth);
      await backdateSession(auth, session.token, 1000 * 60 ** 3);

      expect((await postLinkTicket(auth, headers, VALID_MINT)).status).toBe(200);
    });

    it('answers 503 APP_SIGN_IN_UNAVAILABLE when the link ticket can’t be stored (#1049)', async () => {
      const base = memoryAuthStorage(new Keyv({ throwOnErrors: true }));
      const storage: CompleteAuthStorage = {
        ...base,
        async set(key, value, ttl) {
          if (key.includes('app-link-ticket:')) {
            throw new Error('the verification store is unreachable');
          }

          await base.set(key, value, ttl);
        },
      };
      const auth = createInstance({ storage });
      const { headers } = await signedInApp(auth);

      const response = await postLinkTicket(auth, headers, VALID_MINT);

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        code: 'APP_SIGN_IN_UNAVAILABLE',
        message: 'rendered:errors.auth.app_sign_in_unavailable',
      });
    });
  });

  describe('start with a link ticket', () => {
    const refusedWith = (code: string, description: string) =>
      `bge://oauth?error=${code}&error_description=rendered%3A${description}&state=app-state&iss=${encodeURIComponent(ORIGIN)}`;
    const TICKET_REFUSED = refusedWith(
      'APP_SIGN_IN_LINK_TICKET_INVALID',
      'errors.auth.app_sign_in_link_ticket_invalid',
    );

    /** A new signed-in user's link ticket, for github and the test challenge unless `overrides` says otherwise. */
    const minted = async (auth: Instance, overrides: { codeChallenge?: string; providerId?: string } = {}) => {
      const signedIn = await signedInApp(auth);
      const store = createAppSignInStore(signedIn.context.internalAdapter);
      const linkTicket = await store.issueLinkTicket({
        userId: signedIn.user.id,
        sessionId: signedIn.session.id,
        providerId: overrides.providerId ?? 'github',
        codeChallenge: overrides.codeChallenge ?? CHALLENGE,
      });

      return { ...signedIn, store, linkTicket };
    };

    // Used up as it is read, whatever the outcome, so a refused one can't be
    // tried again (#1049).
    it('uses a link ticket up, and refuses it with APP_SIGN_IN_LINK_TICKET_INVALID when unknown, used, for another provider or another challenge, or its user is gone (#1049)', async () => {
      const auth = createInstance();

      const unknown = await get(auth, startPath({ ...VALID_START, ticket: 'x'.repeat(32) }));
      expect(unknown.headers.get('location')).toBe(TICKET_REFUSED);

      for (const overrides of [{ providerId: 'gitlab' }, { codeChallenge: 'A'.repeat(43) }]) {
        const { store, linkTicket } = await minted(auth, overrides);
        const refused = await get(auth, startPath({ ...VALID_START, ticket: linkTicket }));
        expect(refused.headers.get('location')).toBe(TICKET_REFUSED);
        expect(refused.headers.getSetCookie()).toEqual([]);
        await expect(store.redeemLinkTicket(linkTicket)).resolves.toBeNull();
      }

      const gone = await minted(auth);
      await gone.context.internalAdapter.deleteUser(gone.user.id);
      expect((await get(auth, startPath({ ...VALID_START, ticket: gone.linkTicket }))).headers.get('location')).toBe(
        TICKET_REFUSED,
      );

      const { linkTicket } = await minted(auth);
      const first = await get(auth, startPath({ ...VALID_START, ticket: linkTicket }));
      expect(locationOf(first).origin).toBe('https://github.com');
      const again = await get(auth, startPath({ ...VALID_START, ticket: linkTicket }));
      expect(again.headers.get('location')).toBe(TICKET_REFUSED);
    });

    it('refuses a repeated or overlong link ticket without reading the store (#1049)', async () => {
      const auth = createInstance();
      const { store, linkTicket } = await minted(auth);

      const repeated = await get(auth, `${startPath({ ...VALID_START, ticket: linkTicket })}&ticket=${linkTicket}`);
      expect(repeated.headers.get('location')).toBe(
        refusedWith('APP_SIGN_IN_REQUEST_INVALID', 'errors.auth.app_sign_in_request_invalid'),
      );

      const overlong = await get(auth, startPath({ ...VALID_START, ticket: 't'.repeat(65) }));
      expect(overlong.headers.get('location')).toBe(TICKET_REFUSED);

      // Neither request used the real link ticket up.
      await expect(store.redeemLinkTicket(linkTicket)).resolves.not.toBeNull();
    });

    // better-auth's callback link branch checks the link from `link`, and the
    // account create hook holds it back for the app to confirm. Its session
    // check needs an encrypted token whose key isn't exported, so the
    // session's id rides the server context for the linking gate (#1049).
    it('starts a link: a link flow, the flow and session ids in the server context, and link in the state, with no encrypted session token (#1049)', async () => {
      const base = memoryAuthStorage(new Keyv({ throwOnErrors: true }));
      const written = new Map<string, string>();
      const storage: CompleteAuthStorage = {
        ...base,
        async set(key, value, ttl) {
          written.set(key, String(value));
          await base.set(key, value, ttl);
        },
      };
      const auth = createInstance({ storage });
      const { user, session, linkTicket, store } = await minted(auth);

      const response = await get(auth, startPath({ ...VALID_START, ticket: linkTicket }));

      expect(locationOf(response).origin).toBe('https://github.com');
      const stateValue = [...written.values()]
        .map((value) => JSON.parse(value) as Record<string, unknown>)
        .map((record) => (typeof record['value'] === 'string' ? JSON.parse(record['value']) : record))
        .find((record: Record<string, unknown>) => 'oauthState' in record);
      expect(stateValue).toMatchObject({
        link: { userId: user.id, email: user.email },
        serverContext: { appSignInFlow: expect.any(String), appLinkSession: session.id, appLinkProvider: 'github' },
      });
      expect(stateValue.link).not.toHaveProperty('encryptedSessionToken');

      const flow = await store.takeFlow(stateValue.serverContext.appSignInFlow);
      expect(flow).toMatchObject({ kind: 'link', codeChallenge: CHALLENGE, state: 'app-state' });
    });

    it('starts a sign-in with no link and no session id when no link ticket is sent (#1049)', async () => {
      const base = memoryAuthStorage(new Keyv({ throwOnErrors: true }));
      const written: string[] = [];
      const storage: CompleteAuthStorage = {
        ...base,
        async set(key, value, ttl) {
          written.push(String(value));
          await base.set(key, value, ttl);
        },
      };
      const auth = createInstance({ storage });

      await get(auth, startPath(VALID_START));

      const all = written.join('\n');
      expect(all).not.toContain('appLinkSession');
      expect(all).not.toContain('appLinkProvider');
      expect(all).not.toContain('\\"link\\"');
    });
  });

  describe('link', () => {
    const ACCOUNT = { providerId: 'github', accountId: 'gh-1', scope: 'read:user' };

    /** A POST to the link route, with `body` as JSON. */
    const postLink = (auth: Instance, headers: Record<string, string>, body: unknown): Promise<Response> =>
      auth.handler(
        new Request(`${ORIGIN}/api/auth${APP_SIGN_IN_PATHS.link}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        }),
      );

    /** A signed-in app and a link code the callback issued for its session. */
    const pendingLink = async (auth: Instance, email?: string) => {
      const signedIn = await signedInApp(auth, email);
      const store = createAppSignInStore(signedIn.context.internalAdapter);
      const code = await store.issueLinkCode({
        userId: signedIn.user.id,
        sessionId: signedIn.session.id,
        codeChallenge: CHALLENGE,
        account: ACCOUNT,
      });

      return { ...signedIn, store, code };
    };

    const accountsOf = async (auth: Instance, userId: string) =>
      (await (await auth.$context).internalAdapter.findAccounts(userId)).map((account) => account.accountId);

    // The account is written only now, from the app that holds the verifier
    // and the session that minted the link ticket (#1049).
    it('writes the pending link’s account when the app confirms with the code, its verifier and the minting session (#1049)', async () => {
      const auth = createInstance();
      const { user, headers, code } = await pendingLink(auth);

      const response = await postLink(auth, headers, { code, code_verifier: VERIFIER });

      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toEqual({ providerId: 'github' });
      await expect(accountsOf(auth, user.id)).resolves.toEqual(['gh-1']);
      // No provider token: a pending link never keeps one, and the next
      // sign-in through the provider stores them.
      const [written] = await (await auth.$context).internalAdapter.findAccounts(user.id);
      expect(written).toMatchObject({ scope: 'read:user' });
      expect(written.accessToken ?? null).toBeNull();

      const again = await postLink(auth, headers, { code, code_verifier: VERIFIER });
      expect(again.status).toBe(400);
      await expect(again.json()).resolves.toMatchObject({ code: 'APP_SIGN_IN_CODE_INVALID' });
    });

    // One code for every refusal; each uses the code up (#1049).
    it('refuses a wrong verifier, another session of the same user and another user, with APP_SIGN_IN_CODE_INVALID, linking nothing (#1049)', async () => {
      const auth = createInstance();
      const refusal = {
        code: 'APP_SIGN_IN_CODE_INVALID',
        message: 'rendered:errors.auth.app_sign_in_link_code_invalid',
      };

      const wrongVerifier = await pendingLink(auth, 'wrong-verifier@example.test');
      const first = await postLink(auth, wrongVerifier.headers, {
        code: wrongVerifier.code,
        code_verifier: 'w'.repeat(43),
      });
      expect(first.status).toBe(400);
      await expect(first.json()).resolves.toEqual(refusal);
      const used = await postLink(auth, wrongVerifier.headers, { code: wrongVerifier.code, code_verifier: VERIFIER });
      await expect(used.json()).resolves.toEqual(refusal);

      const otherSession = await pendingLink(auth, 'other-session@example.test');
      const newer = await otherSession.context.internalAdapter.createSession(otherSession.user.id);
      const fromNewer = await postLink(
        auth,
        { authorization: `Bearer ${newer.token}` },
        { code: otherSession.code, code_verifier: VERIFIER },
      );
      await expect(fromNewer.json()).resolves.toEqual(refusal);

      const victim = await pendingLink(auth, 'pending-for@example.test');
      const someoneElse = await signedInApp(auth, 'someone-else@example.test');
      const fromSomeoneElse = await postLink(auth, someoneElse.headers, { code: victim.code, code_verifier: VERIFIER });
      await expect(fromSomeoneElse.json()).resolves.toEqual(refusal);

      for (const { user } of [wrongVerifier, otherSession, victim, someoneElse]) {
        await expect(accountsOf(auth, user.id)).resolves.toEqual([]);
      }
    });

    it('refuses no session with 401 and a body it can’t read with APP_SIGN_IN_REQUEST_INVALID, keeping the code (#1049)', async () => {
      const auth = createInstance();
      const { headers, code } = await pendingLink(auth);

      expect((await postLink(auth, {}, { code, code_verifier: VERIFIER })).status).toBe(401);
      const malformed = await postLink(auth, headers, { code });
      expect(malformed.status).toBe(400);
      await expect(malformed.json()).resolves.toMatchObject({ code: 'APP_SIGN_IN_REQUEST_INVALID' });

      expect((await postLink(auth, headers, { code, code_verifier: VERIFIER })).status).toBe(200);
    });

    // Someone else linked the identity between the callback's check and the
    // app's confirmation (#1049).
    it('answers 409 account_already_linked_to_different_user when another user linked the identity since (#1049)', async () => {
      const auth = createInstance();
      const { user, headers, code, context } = await pendingLink(auth);
      const other = await signedInApp(auth, 'linked-first@example.test');
      await context.internalAdapter.createAccount({ ...ACCOUNT, userId: other.user.id });

      const response = await postLink(auth, headers, { code, code_verifier: VERIFIER });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        code: 'account_already_linked_to_different_user',
        message: 'rendered:errors.auth.app_sign_in_link_taken',
      });
      await expect(accountsOf(auth, user.id)).resolves.toEqual([]);
    });

    // The read found nothing, but another write landed before this one: the
    // unique key on (provider, account id) refuses it, and a second read
    // finds whose it is (#1049).
    it('answers 409 account_already_linked_to_different_user when another user’s write wins a race on the identity (#1049)', async () => {
      const auth = createInstance();
      const { user, headers, code, context } = await pendingLink(auth);
      const other = await signedInApp(auth, 'raced-in@example.test');
      const create = context.internalAdapter.createAccount.bind(context.internalAdapter);
      jest.spyOn(context.internalAdapter, 'createAccount').mockImplementationOnce(async () => {
        await create({ ...ACCOUNT, userId: other.user.id });
        throw uniqueViolationWithoutMeta();
      });

      const response = await postLink(auth, headers, { code, code_verifier: VERIFIER });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        code: 'account_already_linked_to_different_user',
        message: 'rendered:errors.auth.app_sign_in_link_taken',
      });
      await expect(accountsOf(auth, user.id)).resolves.toEqual([]);
    });

    // Two confirmations for the same user, or a sign-in's write, can race on
    // the identity: the loser takes the update path the read would have
    // found, rather than calling its own user someone else (#1049).
    it('answers 200 and updates the row when the same user’s write wins a race on the identity (#1049)', async () => {
      const auth = createInstance();
      const { user, headers, code, context } = await pendingLink(auth);
      const create = context.internalAdapter.createAccount.bind(context.internalAdapter);
      jest.spyOn(context.internalAdapter, 'createAccount').mockImplementationOnce(async () => {
        await create({ ...ACCOUNT, accessToken: 'raced-access', scope: 'user:email', userId: user.id });
        throw uniqueViolationWithoutMeta();
      });

      const response = await postLink(auth, headers, { code, code_verifier: VERIFIER });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ providerId: 'github' });
      const accounts = await context.internalAdapter.findAccounts(user.id);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toMatchObject({
        accountId: 'gh-1',
        accessToken: 'raced-access',
        scope: 'user:email,read:user',
      });
    });

    // The user unlinked the provider between the read and the update:
    // better-auth answers null, and nothing was written (#1049).
    it('answers 503 APP_SIGN_IN_UNAVAILABLE when the user’s row is gone before the update (#1049)', async () => {
      const auth = createInstance();
      const { user, headers, code, context } = await pendingLink(auth);
      await context.internalAdapter.createAccount({ ...ACCOUNT, userId: user.id });
      // Typed as never null, but the Prisma adapter answers null for a missing row.
      jest.spyOn(context.internalAdapter, 'updateAccount').mockResolvedValueOnce(null as never);

      const response = await postLink(auth, headers, { code, code_verifier: VERIFIER });

      expect(response.status).toBe(503);
      await expect(response.json()).resolves.toEqual({
        code: 'APP_SIGN_IN_UNAVAILABLE',
        message: 'rendered:errors.auth.app_sign_in_link_unavailable',
      });
    });

    // As better-auth's own link branch does, the row's scopes grow by the new
    // ones. Its tokens stay: a pending link holds none, so an older one can't
    // overwrite a newer flow's (#1049).
    it('answers 200 without a second row when the identity is already the user’s, growing its scopes and keeping its tokens (#1049)', async () => {
      const auth = createInstance();
      const { user, headers, code, context } = await pendingLink(auth);
      await context.internalAdapter.createAccount({
        ...ACCOUNT,
        accessToken: 'older-access',
        refreshToken: 'older-refresh',
        scope: 'user:email',
        userId: user.id,
      });

      const response = await postLink(auth, headers, { code, code_verifier: VERIFIER });

      expect(response.status).toBe(200);
      const accounts = await context.internalAdapter.findAccounts(user.id);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toMatchObject({
        accessToken: 'older-access',
        refreshToken: 'older-refresh',
        scope: 'user:email,read:user',
      });
    });
  });

  describe('return', () => {
    /** Starts a sign-in, then cancels it at the provider: where the callback sends the browser. */
    const cancelledAtProvider = async (auth: Instance, error: string, description?: string): Promise<URL> => {
      const start = await get(auth, startPath(VALID_START));
      const state = locationOf(start).searchParams.get('state') ?? '';
      const params = new URLSearchParams({ error, state });
      if (description !== undefined) {
        params.set('error_description', description);
      }

      const callback = await get(auth, `/api/auth/callback/github?${params.toString()}`, cookiesOf(start));

      return locationOf(callback);
    };

    // The provider's text is passed through to the app, so it is bounded.
    it('carries a provider error to the app, cut to its limits, with the app’s state and the issuer (#1019)', async () => {
      const auth = createInstance();
      const returnPage = await cancelledAtProvider(auth, 'e'.repeat(200), 'd'.repeat(2000));
      expect(returnPage.pathname).toBe(`/api/auth${APP_SIGN_IN_PATHS.return}`);

      const response = await get(auth, `${returnPage.pathname}${returnPage.search}`);

      expect(response.headers.get('cache-control')).toBe('no-store');
      const app = new URL(response.headers.get('location') ?? '');
      expect(`${app.protocol}//${app.host}`).toBe('bge://oauth');
      expect(app.searchParams.get('error')).toBe('e'.repeat(128));
      expect(app.searchParams.get('error_description')).toBe('d'.repeat(1024));
      expect(app.searchParams.get('state')).toBe('app-state');
      expect(app.searchParams.get('iss')).toBe(ORIGIN);
      expect(app.searchParams.has('code')).toBe(false);
    });

    // Some providers send a bare `error` (#1019, client#583).
    it('passes a provider error with no description on without one (#1019)', async () => {
      const auth = createInstance();
      const returnPage = await cancelledAtProvider(auth, 'access_denied');

      const response = await get(auth, `${returnPage.pathname}${returnPage.search}`);

      const app = new URL(response.headers.get('location') ?? '');
      expect(app.searchParams.get('error')).toBe('access_denied');
      expect(app.searchParams.has('error_description')).toBe(false);
      expect(app.searchParams.get('state')).toBe('app-state');
    });

    // The page never issues a code: a sign-in that reaches it without the
    // callback handing it over is refused, and the flow is used up (#1019).
    it('refuses a visit with no provider error, then the used flow, then no flow at all (#1019)', async () => {
      const auth = createInstance();
      const returnPage = await cancelledAtProvider(auth, 'access_denied');
      const flowOnly = `${returnPage.pathname}?flow=${returnPage.searchParams.get('flow') ?? ''}`;
      const errorPage = `${ORIGIN}/api/auth/error?error=APP_SIGN_IN_FLOW_INVALID&error_description=rendered%3Aerrors.auth.app_sign_in_flow_invalid`;

      const withoutError = await get(auth, flowOnly);
      expect(withoutError.headers.get('location')).toBe(
        `bge://oauth?error=APP_SIGN_IN_FLOW_INVALID&error_description=rendered%3Aerrors.auth.app_sign_in_flow_invalid&state=app-state&iss=${encodeURIComponent(ORIGIN)}`,
      );

      const used = await get(auth, flowOnly);
      expect(locationOf(used).href).toBe(errorPage);

      const noFlow = await get(auth, returnPage.pathname);
      expect(locationOf(noFlow).href).toBe(errorPage);
    });
  });

  describe('token', () => {
    /** A POST to the token route, with `body` sent as it is. */
    const postToken = (auth: Instance, contentType: string, body: string): Promise<Response> =>
      auth.handler(
        new Request(`${ORIGIN}/api/auth${APP_SIGN_IN_PATHS.token}`, {
          method: 'POST',
          headers: { 'content-type': contentType },
          body,
        }),
      );

    /** The app's exchange of `code` with the verifier its challenge came from. */
    const exchange = (auth: Instance, code: string): Promise<Response> =>
      postToken(auth, 'application/json', JSON.stringify({ code, code_verifier: VERIFIER }));

    /** A user, and a code issued for them that the app hasn't exchanged yet. */
    const issuedCode = async (auth: Instance) => {
      const context = await auth.$context;
      const user = await context.internalAdapter.createUser(
        { email: 'app-user@example.test', name: 'app-user', emailVerified: true },
        { method: 'admin' },
      );
      const code = await createAppSignInStore(context.internalAdapter).issueCode({
        userId: user.id,
        codeChallenge: CHALLENGE,
      });

      return { user, code };
    };

    // A body the server can't read never reaches the store, so the app can
    // send a proper one after, and it gets this server's code and message,
    // not the body parser's (#1019).
    it.each([
      ['malformed JSON', 'application/json', () => '{"code":'],
      ['a JSON array', 'application/json', () => '[]'],
      ['a form', 'application/x-www-form-urlencoded', (code: string) => `code=${code}&code_verifier=${VERIFIER}`],
      ['text', 'text/plain', (code: string) => JSON.stringify({ code, code_verifier: VERIFIER })],
    ])('answers %s with APP_SIGN_IN_REQUEST_INVALID and keeps the code (#1019)', async (_case, contentType, body) => {
      const auth = createInstance();
      const { user, code } = await issuedCode(auth);

      const unreadable = await postToken(auth, contentType, body(code));

      expect(unreadable.status).toBe(400);
      await expect(unreadable.json()).resolves.toEqual({
        code: 'APP_SIGN_IN_REQUEST_INVALID',
        message: 'rendered:errors.auth.app_sign_in_request_invalid',
      });
      const proper = await exchange(auth, code);
      expect(proper.status).toBe(200);
      await expect(proper.json()).resolves.toMatchObject({ user: { id: user.id } });
    });

    // One code for every refusal, so the answer doesn't say which part was
    // wrong; the wrong verifier still uses the code up (#1019).
    it('refuses an unknown code, and a wrong verifier, which uses the code up (#1019)', async () => {
      const auth = createInstance();
      const { code } = await issuedCode(auth);
      const refusal = { code: 'APP_SIGN_IN_CODE_INVALID', message: 'rendered:errors.auth.app_sign_in_code_invalid' };

      const unknown = await exchange(auth, 'x'.repeat(32));
      expect(unknown.status).toBe(400);
      await expect(unknown.json()).resolves.toEqual(refusal);

      const wrongVerifier = await postToken(
        auth,
        'application/json',
        JSON.stringify({ code, code_verifier: 'w'.repeat(43) }),
      );
      expect(wrongVerifier.status).toBe(400);
      await expect(wrongVerifier.json()).resolves.toEqual(refusal);

      await expect((await exchange(auth, code)).json()).resolves.toEqual(refusal);
    });

    // A call from the server passes its body already parsed (#1019).
    it('reads the body a server-side call passes, and refuses one that is no object (#1019)', async () => {
      const auth = createInstance();
      const { user, code } = await issuedCode(auth);

      await expect(auth.api.appSignInToken({ body: 'not an object' })).rejects.toMatchObject({
        body: { code: 'APP_SIGN_IN_REQUEST_INVALID' },
      });
      await expect(auth.api.appSignInToken({ body: { code, code_verifier: VERIFIER } })).resolves.toMatchObject({
        token: expect.any(String),
        user: { id: user.id },
      });
    });

    // A user can be deleted while their code waits. In the api, provisioning
    // gives every user preference, profile and role rows that a delete doesn't
    // cascade to, and writes them after the callback answers. An end-to-end
    // test would have to wait for those and delete them first, which ties it
    // to provisioning's tables; here better-auth's own adapter deletes the user.
    it('refuses the code of a user deleted after it was issued (#1019)', async () => {
      const auth = createInstance();
      const context = await auth.$context;
      const user = await context.internalAdapter.createUser(
        { email: 'deleted-later@example.test', name: 'deleted-later', emailVerified: true },
        { method: 'admin' },
      );
      const store = createAppSignInStore(context.internalAdapter);
      const exchangedFirst = await store.issueCode({ userId: user.id, codeChallenge: CHALLENGE });
      const exchangedAfter = await store.issueCode({ userId: user.id, codeChallenge: CHALLENGE });

      // While the user exists, a code is exchanged for a session.
      const control = await exchange(auth, exchangedFirst);
      expect(control.status).toBe(200);
      await expect(control.json()).resolves.toMatchObject({ token: expect.any(String), user: { id: user.id } });

      await context.internalAdapter.deleteUser(user.id);
      const response = await exchange(auth, exchangedAfter);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        code: 'APP_SIGN_IN_CODE_INVALID',
        message: 'rendered:errors.auth.app_sign_in_code_invalid',
      });
    });
  });

  // better-auth's own sign-in limit, which matches only paths starting with
  // `/sign-in` (#1019).
  it('limits start, token, link ticket and link to three requests in ten seconds, and nothing else (#1019, #1049)', () => {
    const rules = appSignIn({ render: (key) => key, issuer: ORIGIN }).rateLimit;
    const ruleFor = (path: string) => rules.find((rule) => rule.pathMatcher(path));

    expect(ruleFor('/app-sign-in/start')).toMatchObject({ window: 10, max: 3 });
    expect(ruleFor('/app-sign-in/token')).toMatchObject({ window: 10, max: 3 });
    expect(ruleFor('/app-sign-in/link-ticket')).toMatchObject({ window: 10, max: 3 });
    expect(ruleFor('/app-sign-in/link')).toMatchObject({ window: 10, max: 3 });
    for (const path of ['/app-sign-in/return', '/app-sign-in/start/x', '/app-sign-in', '/sign-in/social']) {
      expect(ruleFor(path)).toBeUndefined();
    }
  });
});
