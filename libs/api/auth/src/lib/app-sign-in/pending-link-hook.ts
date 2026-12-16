import { APP_LINK_SESSION_KEY, APP_SIGN_IN_FLOW_KEY } from './app-sign-in-hand-off';
import type { PendingAccount, VerificationStore } from './app-sign-in-store';
import { createAppSignInStore, pendingAccountSchema } from './app-sign-in-store';

/** better-auth's request context, as the hook reaches the store and the logger through it. */
export interface PendingLinkHookContext {
  readonly context: {
    readonly internalAdapter: VerificationStore;
    readonly logger: { error(message: string, ...args: unknown[]): void };
  };
}

export interface PendingLinkHookDeps {
  /**
   * Records, for this request, that a pending link couldn't be kept, so the
   * callback's hand-off answers the app with a retryable outage rather than
   * better-auth's bare refusal.
   */
  readonly markHoldBackFailed: () => Promise<void>;

  /** better-auth's OAuth state for this request: getOAuthState from 'better-auth/api'. */
  readonly readOAuthState: () => Promise<{
    readonly link?: unknown;
    readonly serverContext?: Readonly<Record<string, unknown>>;
  } | null>;
}

/** The account fields better-auth writes for a link, as the hook receives them. */
type AccountData = Readonly<Record<string, unknown>>;

/** The account as a pending link keeps it, expiry times as ISO strings, or `null` when it lacks its provider or id. */
function toPendingAccount(account: AccountData): PendingAccount | null {
  const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : undefined);
  const result = pendingAccountSchema.safeParse({
    ...account,
    accessTokenExpiresAt: iso(account['accessTokenExpiresAt']),
    refreshTokenExpiresAt: iso(account['refreshTokenExpiresAt']),
  });

  return result.success ? result.data : null;
}

/**
 * `databaseHooks.account.create.before`, from app sign-in's plugin: holds a
 * link ticket's link back until the app confirms it (#1049).
 *
 * A link ticket opened in someone else's browser would otherwise link that
 * person's provider identity to the link ticket's user, with no click if they
 * were already signed in at the provider. So the account better-auth's
 * callback link branch was about to write, after every one of its checks, is
 * kept as a pending link by the flow, and the write stops. The callback's
 * hand-off turns it into a link code sent to `bge://oauth`, which reaches only
 * the device that opened the browser, and the app confirms it with its PKCE
 * verifier and its own session.
 *
 * Only a link inside an app sign-in's flow is held. Every other write passes: a first
 * sign-in's, a link from `/link-social`, a link a sign-in makes itself, and
 * the confirm route's own. A link ticket's link is never written here, even
 * when the pending link can't be kept: better-auth then answers
 * `unable_to_link_account`, and `markHoldBackFailed` lets the hand-off tell
 * the app it was an outage.
 */
export function createPendingLinkHook(
  deps: PendingLinkHookDeps,
): (account: AccountData, context?: PendingLinkHookContext | null) => Promise<false | undefined> {
  return async (account, context) => {
    const state = await deps.readOAuthState();
    const flowId = state?.serverContext?.[APP_SIGN_IN_FLOW_KEY];
    if (typeof flowId !== 'string' || !state?.link) {
      return undefined;
    }

    // A link inside an app sign-in's flow is a link ticket's, and is never
    // written here, even one whose state lacks the session id: the linking
    // gate refuses that one first, and this doesn't rely on it (#1049).
    const sessionId = state.serverContext?.[APP_LINK_SESSION_KEY];
    const pending = toPendingAccount(account);
    const userId = account['userId'];
    if (context == null || pending === null || typeof userId !== 'string' || typeof sessionId !== 'string') {
      await deps.markHoldBackFailed();
      return false;
    }

    try {
      await createAppSignInStore(context.context.internalAdapter).savePendingLink(flowId, {
        userId,
        sessionId,
        account: pending,
      });
    } catch (error) {
      // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
      context.context.logger.error('Could not hold back the link of an app sign-in', error);
      await deps.markHoldBackFailed();
    }

    return false;
  };
}
