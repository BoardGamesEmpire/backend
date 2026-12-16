import { createAppSignInStore } from './app-sign-in-store';
import type { PendingLinkHookContext, PendingLinkHookDeps } from './pending-link-hook';
import { createPendingLinkHook } from './pending-link-hook';
import { memoryVerificationStore } from './verification-store.fixture';

/** The state of a link a link ticket started: `link`, and the flow and session in the server context. */
const LINK_TICKET_STATE = {
  link: { userId: 'user-a', email: 'a@example.test' },
  serverContext: { appSignInFlow: 'flow-1', appLinkSession: 'session-1' },
};

/** What better-auth's link branch hands `createAccount`, tokens already as it stores them. */
const ACCOUNT = {
  userId: 'user-a',
  providerId: 'authentik',
  accountId: 'sub-1',
  accessToken: 'access',
  refreshToken: 'refresh',
  idToken: 'id-token',
  accessTokenExpiresAt: new Date('2026-11-03T13:00:00Z'),
  scope: 'openid,email',
};

function setUp(state: Awaited<ReturnType<PendingLinkHookDeps['readOAuthState']>>) {
  const { store, records } = memoryVerificationStore();
  const logger = { error: jest.fn() };
  const context: PendingLinkHookContext = { context: { internalAdapter: store, logger } };
  const markHoldBackFailed = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
  const hook = createPendingLinkHook({ readOAuthState: async () => state, markHoldBackFailed });

  return { hook, context, records, logger, markHoldBackFailed, appSignIn: createAppSignInStore(store) };
}

describe('createPendingLinkHook', () => {
  // The write stops, and the checked account waits for the app (#1049).
  it('holds a link ticket’s link back as a pending link by its flow, and stops the write (#1049)', async () => {
    const { hook, context, appSignIn, markHoldBackFailed } = setUp(LINK_TICKET_STATE);

    await expect(hook(ACCOUNT, context)).resolves.toBe(false);
    expect(markHoldBackFailed).not.toHaveBeenCalled();

    await expect(appSignIn.takePendingLink('flow-1')).resolves.toEqual({
      userId: 'user-a',
      sessionId: 'session-1',
      account: {
        providerId: 'authentik',
        accountId: 'sub-1',
        accessToken: 'access',
        refreshToken: 'refresh',
        idToken: 'id-token',
        accessTokenExpiresAt: '2026-11-03T13:00:00.000Z',
        scope: 'openid,email',
      },
    });
  });

  it.each([
    ['no OAuth state, as on the confirm route', null],
    ['a sign-in’s state', { serverContext: { appSignInFlow: 'flow-1' } }],
    ['a /link-social link', { link: LINK_TICKET_STATE.link }],
    ['an app sign-in flow with no link', { serverContext: LINK_TICKET_STATE.serverContext }],
    ['a link outside any app sign-in flow', { link: LINK_TICKET_STATE.link, serverContext: { appLinkSession: 's' } }],
  ])('lets every other write through: %s (#1049)', async (_case, state) => {
    const { hook, context, records } = setUp(state);

    await expect(hook(ACCOUNT, context)).resolves.toBeUndefined();

    expect(records.size).toBe(0);
  });

  // A link ticket's link is never written at the callback, whatever goes
  // wrong; better-auth then answers unable_to_link_account (#1049).
  it('stops the write, and marks the hold-back failed, even when the pending link can’t be kept (#1049)', async () => {
    const { hook, context, logger, markHoldBackFailed } = setUp(LINK_TICKET_STATE);
    const failing: PendingLinkHookContext = {
      context: {
        ...context.context,
        internalAdapter: {
          ...context.context.internalAdapter,
          createVerificationValue: () => Promise.reject(new Error('the verification store is unreachable')),
        },
      },
    };

    await expect(hook(ACCOUNT, failing)).resolves.toBe(false);
    await expect(hook(ACCOUNT, null)).resolves.toBe(false);
    await expect(hook({ ...ACCOUNT, accountId: undefined }, context)).resolves.toBe(false);

    expect(markHoldBackFailed).toHaveBeenCalledTimes(3);
    expect(logger.error).toHaveBeenCalledWith('Could not hold back the link of an app sign-in', expect.any(Error));
  });

  // The linking gate refuses a link ticket's link with no session id first;
  // the hook doesn't rely on that (#1049).
  it('never lets a link in an app sign-in flow through, even with no session id (#1049)', async () => {
    const { hook, context, records } = setUp({
      link: LINK_TICKET_STATE.link,
      serverContext: { appSignInFlow: 'flow-1' },
    });

    await expect(hook(ACCOUNT, context)).resolves.toBe(false);

    expect(records.size).toBe(0);
  });
});
