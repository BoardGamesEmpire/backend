import { APP_SIGN_IN_FLOW_INVALID, APP_SIGN_IN_UNAVAILABLE } from './app-sign-in-codes';
import type { AppSignInHandOff } from './app-sign-in-hand-off';
import { APP_SIGN_IN_FLOW_KEY, handOffAppSignIn } from './app-sign-in-hand-off';
import type { AppSignInStore } from './app-sign-in-store';
import { createAppSignInStore } from './app-sign-in-store';
import { memoryVerificationStore } from './verification-store.fixture';

const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const ISSUER = 'https://bge.example';
const CREDENTIAL_COOKIES = ['bge.session_token', 'bge.session_data', 'bge.dont_remember', 'bge.account_data'];
const CREATED = { session: { token: 'callback-session-token' }, user: { id: 'user-b' } };

/**
 * The callback's response headers, with a bearer token as a hook before this
 * one could add, so the strip is shown to take it too.
 */
function callbackHeaders(): Headers {
  const headers = new Headers({
    location: '/api/auth/app-sign-in/return?flow=whatever',
    'set-auth-token': 'callback-session-token.signature',
    'access-control-expose-headers': 'set-auth-token',
  });
  headers.append('set-cookie', 'bge.state=; Max-Age=0; Path=/');
  headers.append('set-cookie', 'bge.session_token=callback-session-token.signature; Max-Age=604800; Path=/; HttpOnly');

  return headers;
}

async function setUp(overrides: { kind?: 'link'; store?: (store: AppSignInStore) => AppSignInStore } = {}) {
  const { store: verifications, records } = memoryVerificationStore();
  const store = createAppSignInStore(verifications);
  const flowId = await store.openFlow({
    returnAddress: new URL('bge://oauth/server-7'),
    codeChallenge: CHALLENGE,
    state: 'a&b',
    ...(overrides.kind === undefined ? {} : { kind: overrides.kind }),
  });
  const deleteSession = jest.fn<Promise<void>, [string]>().mockResolvedValue(undefined);
  const forgetNewSession = jest.fn<void, []>();
  const logger = { error: jest.fn() };
  const headers = callbackHeaders();

  const handOff = (input: Partial<AppSignInHandOff> = {}) =>
    handOffAppSignIn({
      oauthState: {
        callbackURL: '/api/auth/app-sign-in/return?flow=' + flowId,
        serverContext: { [APP_SIGN_IN_FLOW_KEY]: flowId },
      },
      created: CREATED,
      callbackLocation: '/api/auth/app-sign-in/return?flow=' + flowId,
      responseHeaders: headers,
      forgetNewSession,
      holdBackFailed: false,
      credentialCookies: CREDENTIAL_COOKIES,
      store: overrides.store?.(store) ?? store,
      deleteSession,
      logger,
      issuer: ISSUER,
      errorPage: (code) => `${ISSUER}/api/auth/error?error=${code}`,
      message: (code) => `message for ${code}`,
      ...input,
    });

  return { store, records, flowId, deleteSession, forgetNewSession, logger, headers, handOff };
}

describe('handOffAppSignIn', () => {
  // The callback's session goes to the app, through a code, and never to the
  // browser: the browser is sent straight to the app (#1019).
  it('sends the browser to the app with a code, the app’s state and the issuer (#1019)', async () => {
    const { store, handOff } = await setUp();

    const target = await handOff();

    const url = new URL(target as string);
    expect(`${url.protocol}//${url.host}${url.pathname}`).toBe('bge://oauth/server-7');
    expect([...url.searchParams.keys()]).toEqual(['code', 'state', 'iss']);
    expect(url.searchParams.get('state')).toBe('a&b');
    expect(url.searchParams.get('iss')).toBe(ISSUER);
    await expect(store.redeemCode(url.searchParams.get('code') as string)).resolves.toEqual({
      userId: 'user-b',
      codeChallenge: CHALLENGE,
    });
  });

  it('strips the session credentials, deletes the callback’s session and uses the flow up (#1019)', async () => {
    const { store, flowId, deleteSession, headers, handOff } = await setUp();

    await handOff();

    expect(headers.getSetCookie()).toEqual(['bge.state=; Max-Age=0; Path=/']);
    expect(headers.has('set-auth-token')).toBe(false);
    expect(deleteSession).toHaveBeenCalledWith('callback-session-token');
    await expect(store.takeFlow(flowId)).resolves.toBeNull();
  });

  // The hooks after this one react to a new session: the anonymous plugin
  // would delete the browser's guest as upgraded, and the last-login-method
  // plugin would set its cookie. Forgetting it, with the credentials gone,
  // leaves them nothing to react to.
  it('tells the hooks after it that the callback created no session (#1019)', async () => {
    const { forgetNewSession, handOff } = await setUp();

    await handOff();

    expect(forgetNewSession).toHaveBeenCalledTimes(1);
  });

  // A hook before this one, or the callback, refused the sign-in after the
  // session was created: the refusal stands, and the app gets no code. The
  // flow stays for a refusal that sends the browser to the return page.
  it.each([
    ['an error response', undefined],
    ['a redirect elsewhere', '/api/auth/error?error=REFUSED'],
    ['the return page with an error', '/api/auth/app-sign-in/return?flow=FLOW&error=REFUSED'],
  ])('mints nothing, and leaves no session, when the sign-in was refused with %s (#1019)', async (_case, location) => {
    const { store, flowId, records, deleteSession, forgetNewSession, headers, handOff } = await setUp();
    const recordsBefore = records.size;

    await expect(handOff({ callbackLocation: location?.replace('FLOW', flowId) })).resolves.toBeUndefined();

    expect(records.size).toBe(recordsBefore);
    expect(headers.getSetCookie()).toEqual(['bge.state=; Max-Age=0; Path=/']);
    expect(headers.has('set-auth-token')).toBe(false);
    expect(forgetNewSession).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledWith('callback-session-token');
    await expect(store.takeFlow(flowId)).resolves.not.toBeNull();
  });

  // The flow's id rides better-auth's server context, which a client can't
  // write. `callbackURL` is the client's to choose, and a relative path passes
  // better-auth's origin check, so it never identifies a flow.
  it.each([
    ['no OAuth state', null],
    ['a server context without the flow', 'empty'],
    ['a flow id that isn’t a string', 'number'],
  ] as const)('changes nothing for %s, even when callbackURL names the return page (#1019)', async (_case, kind) => {
    const { store, flowId, deleteSession, forgetNewSession, headers, handOff } = await setUp();
    const before = [...headers.entries()];
    const callbackURL = '/api/auth/app-sign-in/return?flow=' + flowId;
    const oauthState =
      kind === null ? null : { callbackURL, serverContext: kind === 'empty' ? {} : { [APP_SIGN_IN_FLOW_KEY]: 7 } };

    await expect(handOff({ oauthState })).resolves.toBeUndefined();

    expect([...headers.entries()]).toEqual(before);
    expect(forgetNewSession).not.toHaveBeenCalled();
    expect(deleteSession).not.toHaveBeenCalled();
    await expect(store.takeFlow(flowId)).resolves.not.toBeNull();
  });

  // An error redirect creates no session; the return page carries it to the app.
  it('changes nothing when the callback created no session (#1019)', async () => {
    const { store, flowId, deleteSession, headers, handOff } = await setUp();
    const before = [...headers.entries()];

    await expect(handOff({ created: null })).resolves.toBeUndefined();

    expect([...headers.entries()]).toEqual(before);
    expect(deleteSession).not.toHaveBeenCalled();
    await expect(store.takeFlow(flowId)).resolves.not.toBeNull();
  });

  it('sends the browser to the error page, and mints nothing, when the flow is gone (#1019)', async () => {
    const { store, flowId, records, deleteSession, headers, handOff } = await setUp();
    await store.takeFlow(flowId);

    await expect(handOff()).resolves.toBe(`${ISSUER}/api/auth/error?error=${APP_SIGN_IN_FLOW_INVALID}`);

    expect(records.size).toBe(0);
    expect(headers.getSetCookie()).toEqual(['bge.state=; Max-Age=0; Path=/']);
    expect(deleteSession).toHaveBeenCalledWith('callback-session-token');
  });

  // The storage failing between the callback and the code: the flow is used
  // up, so the app is told to start over rather than left waiting, and still
  // no credential reaches the browser and the session is gone. An end-to-end
  // test can't make Redis fail at that moment.
  it('sends the app APP_SIGN_IN_UNAVAILABLE, leaving no credential or session, when the code can’t be stored (#1019)', async () => {
    const failure = new Error('the verification store is unreachable');
    const { deleteSession, headers, logger, handOff } = await setUp({
      store: (store) => ({ ...store, issueCode: () => Promise.reject(failure) }),
    });

    const url = new URL((await handOff()) as string);

    expect(`${url.protocol}//${url.host}${url.pathname}`).toBe('bge://oauth/server-7');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      error: APP_SIGN_IN_UNAVAILABLE,
      error_description: `message for ${APP_SIGN_IN_UNAVAILABLE}`,
      state: 'a&b',
      iss: ISSUER,
    });
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), failure);
    expect(headers.getSetCookie()).toEqual(['bge.state=; Max-Age=0; Path=/']);
    expect(headers.has('set-auth-token')).toBe(false);
    expect(deleteSession).toHaveBeenCalledWith('callback-session-token');
  });

  // Without the flow there is no app address, so the error page answers.
  it('sends the browser to the error page with APP_SIGN_IN_UNAVAILABLE when the flow can’t be read (#1019)', async () => {
    const failure = new Error('the verification store is unreachable');
    const { deleteSession, logger, handOff } = await setUp({
      store: (store) => ({ ...store, takeFlow: () => Promise.reject(failure) }),
    });

    await expect(handOff()).resolves.toBe(`${ISSUER}/api/auth/error?error=${APP_SIGN_IN_UNAVAILABLE}`);

    expect(logger.error).toHaveBeenCalledWith(expect.any(String), failure);
    expect(deleteSession).toHaveBeenCalledWith('callback-session-token');
  });

  // Deleting the session is best effort: its failure is logged, and neither
  // replaces the request's own outcome nor stops the app getting its code.
  it('logs a session it couldn’t delete, and still hands the code over (#1019)', async () => {
    const { deleteSession, logger, handOff } = await setUp();
    deleteSession.mockRejectedValue(new Error('the session store is unreachable'));

    const target = await handOff();

    expect(new URL(target as string).searchParams.get('code')).toEqual(expect.any(String));
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('still answers the app when storing the code and deleting the session both fail (#1019)', async () => {
    const { deleteSession, logger, handOff } = await setUp({
      store: (store) => ({
        ...store,
        issueCode: () => Promise.reject(new Error('the verification store is unreachable')),
      }),
    });
    deleteSession.mockRejectedValue(new Error('the session store is unreachable'));

    const url = new URL((await handOff()) as string);

    expect(url.searchParams.get('error')).toBe(APP_SIGN_IN_UNAVAILABLE);
    expect(logger.error).toHaveBeenCalledTimes(2);
  });

  describe('a link (#1049)', () => {
    const LINK = { userId: 'user-a', email: 'a@example.test' };

    /** The callback's input for a link that went through: no session, and the browser sent to the return page. */
    const linked = (flowId: string): Partial<AppSignInHandOff> => ({
      oauthState: {
        callbackURL: '/api/auth/app-sign-in/return?flow=' + flowId,
        link: LINK,
        serverContext: { [APP_SIGN_IN_FLOW_KEY]: flowId },
      },
      created: null,
    });

    // With no pending link, better-auth's link branch only refreshed an
    // identity already linked to this user: nothing to confirm (#1049).
    it('sends the browser to the app with the app’s state and the issuer, and no code, when the identity was already linked (#1049)', async () => {
      const { store, records, flowId, deleteSession, forgetNewSession, handOff } = await setUp({ kind: 'link' });

      const target = await handOff(linked(flowId));

      const url = new URL(target as string);
      expect(`${url.protocol}//${url.host}${url.pathname}`).toBe('bge://oauth/server-7');
      expect([...url.searchParams.entries()]).toEqual([
        ['state', 'a&b'],
        ['iss', ISSUER],
      ]);
      await expect(store.takeFlow(flowId)).resolves.toBeNull();
      expect(records.size).toBe(0);
      expect(deleteSession).not.toHaveBeenCalled();
      expect(forgetNewSession).not.toHaveBeenCalled();
    });

    // better-auth sends a refused link to the flow's error address, the
    // return page with `error` appended, which carries it to the app. With no
    // pending link, it is a real refusal (#1049).
    it('leaves a link’s refusal alone, so the return page carries it to the app (#1049)', async () => {
      const { store, flowId, handOff } = await setUp({ kind: 'link' });

      for (const callbackLocation of [
        `/api/auth/app-sign-in/return?flow=${flowId}&error=account_already_linked_to_different_user`,
        '/api/auth/error?error=state_mismatch',
      ]) {
        await expect(handOff({ ...linked(flowId), callbackLocation })).resolves.toBeUndefined();
      }

      await expect(store.takeFlow(flowId)).resolves.not.toBeNull();
    });

    it('a sign-in flow with no session is left alone (#1049)', async () => {
      const { store, flowId, handOff } = await setUp();

      await expect(handOff({ created: null })).resolves.toBeUndefined();

      await expect(store.takeFlow(flowId)).resolves.not.toBeNull();
    });

    // Both checks, so neither kind can stand in for the other (#1049).
    it('answers APP_SIGN_IN_FLOW_INVALID at the app for a flow that isn’t a link flow, and never mints a code for a link flow (#1049)', async () => {
      const refused = `bge://oauth/server-7?error=${APP_SIGN_IN_FLOW_INVALID}&error_description=message+for+${APP_SIGN_IN_FLOW_INVALID}&state=a%26b&iss=${encodeURIComponent(ISSUER)}`;

      const signInFlow = await setUp();
      await expect(signInFlow.handOff(linked(signInFlow.flowId))).resolves.toBe(refused);

      const linkFlow = await setUp({ kind: 'link' });
      await expect(linkFlow.handOff()).resolves.toBe(refused);
      expect(linkFlow.records.size).toBe(0);
      expect(linkFlow.deleteSession).toHaveBeenCalledWith('callback-session-token');
    });

    it('sends the browser to the error page when a link’s flow is gone or can’t be read (#1049)', async () => {
      const gone = await setUp({ kind: 'link' });
      await gone.store.takeFlow(gone.flowId);
      await expect(gone.handOff(linked(gone.flowId))).resolves.toBe(
        `${ISSUER}/api/auth/error?error=${APP_SIGN_IN_FLOW_INVALID}`,
      );

      const failing = await setUp({
        kind: 'link',
        store: (store) => ({
          ...store,
          takeFlow: () => Promise.reject(new Error('the verification store is unreachable')),
        }),
      });
      await expect(failing.handOff(linked(failing.flowId))).resolves.toBe(
        `${ISSUER}/api/auth/error?error=${APP_SIGN_IN_UNAVAILABLE}`,
      );
      expect(failing.logger.error).toHaveBeenCalledWith('Could not read the flow of an app sign-in', expect.any(Error));
    });
  });

  describe('a pending link (#1049)', () => {
    const LINK = { userId: 'user-a', email: 'a@example.test' };
    const PENDING = {
      userId: 'user-a',
      sessionId: 'session-1',
      account: { providerId: 'authentik', accountId: 'sub-1', accessToken: 'access' },
    };

    /** The callback's input once the hook held the link back: better-auth answered unable_to_link_account. */
    const pendingLinkInput = (flowId: string): Partial<AppSignInHandOff> => ({
      oauthState: { link: LINK, serverContext: { [APP_SIGN_IN_FLOW_KEY]: flowId } },
      created: null,
      callbackLocation: `/api/auth/app-sign-in/return?flow=${flowId}&error=unable_to_link_account`,
    });

    // The link code goes to bge://oauth, so only the device that opened the
    // browser can confirm the link (#1049).
    it('sends the app a link code bound to the pending link and the flow’s challenge, with its state and the issuer (#1049)', async () => {
      const { store, flowId, handOff } = await setUp({ kind: 'link' });
      await store.savePendingLink(flowId, PENDING);

      const target = new URL((await handOff(pendingLinkInput(flowId))) as string);

      expect(`${target.protocol}//${target.host}${target.pathname}`).toBe('bge://oauth/server-7');
      expect([...target.searchParams.keys()]).toEqual(['code', 'state', 'iss']);
      expect(target.searchParams.get('state')).toBe('a&b');
      await expect(store.redeemLinkCode(target.searchParams.get('code') as string)).resolves.toEqual({
        ...PENDING,
        codeChallenge: CHALLENGE,
      });
      await expect(store.takeFlow(flowId)).resolves.toBeNull();
      await expect(store.takePendingLink(flowId)).resolves.toBeNull();
    });

    it('answers APP_SIGN_IN_UNAVAILABLE at the app when the link code can’t be stored (#1049)', async () => {
      const { store, flowId, logger, handOff } = await setUp({
        kind: 'link',
        store: (real) => ({ ...real, issueLinkCode: () => Promise.reject(new Error('unreachable')) }),
      });
      await store.savePendingLink(flowId, PENDING);

      const target = new URL((await handOff(pendingLinkInput(flowId))) as string);

      expect(target.searchParams.get('error')).toBe(APP_SIGN_IN_UNAVAILABLE);
      expect(logger.error).toHaveBeenCalledWith('Could not store the link code of an app sign-in', expect.any(Error));
    });

    it('leaves the refusal to the return page when there is no pending link (#1049)', async () => {
      const none = await setUp({ kind: 'link' });
      await expect(none.handOff(pendingLinkInput(none.flowId))).resolves.toBeUndefined();
      await expect(none.store.takeFlow(none.flowId)).resolves.not.toBeNull();
    });

    // An outage isn't a refusal: the app can offer to try again (#1049).
    it('answers APP_SIGN_IN_UNAVAILABLE at the app when the hold-back couldn’t be kept or read (#1049)', async () => {
      const notKept = await setUp({ kind: 'link' });
      const unkept = new URL(
        (await notKept.handOff({ ...pendingLinkInput(notKept.flowId), holdBackFailed: true })) as string,
      );
      expect(unkept.searchParams.get('error')).toBe(APP_SIGN_IN_UNAVAILABLE);
      expect(unkept.searchParams.get('state')).toBe('a&b');

      const unreadable = await setUp({
        kind: 'link',
        store: (real) => ({ ...real, takePendingLink: () => Promise.reject(new Error('unreachable')) }),
      });
      const unread = new URL((await unreadable.handOff(pendingLinkInput(unreadable.flowId))) as string);
      expect(unread.searchParams.get('error')).toBe(APP_SIGN_IN_UNAVAILABLE);
      expect(unreadable.logger.error).toHaveBeenCalledWith(
        'Could not read the pending link of an app sign-in',
        expect.any(Error),
      );
    });

    it('never hands a pending link to a sign-in flow (#1049)', async () => {
      const { store, flowId, records, handOff } = await setUp();
      await store.savePendingLink(flowId, PENDING);

      const target = new URL((await handOff(pendingLinkInput(flowId))) as string);

      expect(target.searchParams.get('error')).toBe(APP_SIGN_IN_FLOW_INVALID);
      expect([...records.keys()].some((key) => key.startsWith('app-link-code:'))).toBe(false);
    });
  });
});
