import type { PrismaClient } from '@bge/database';
import { ProviderLinkingPolicy } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { APP_SIGN_IN_LINK_TICKET_INVALID, APP_SIGN_IN_UNAVAILABLE } from './app-sign-in/app-sign-in-codes';
import { APP_LINK_PROVIDER_KEY, APP_LINK_SESSION_KEY, APP_SIGN_IN_FLOW_KEY } from './app-sign-in/app-sign-in-hand-off';

/**
 * better-auth's own code for a link it refuses. The gate answers with it too,
 * so a client handles both refusals alike; the message says what to do (#913).
 */
export const ACCOUNT_NOT_LINKED = 'account_not_linked';

/** better-auth's code for a link whose starting session has ended, which its own check answers with too. */
export const UNABLE_TO_LINK_ACCOUNT = 'unable_to_link_account';

const NEEDS_SIGN_IN: I18nPath = 'errors.auth.provider_link_needs_sign_in';
const EMAIL_UNVERIFIED: I18nPath = 'errors.auth.provider_link_email_unverified';
const SESSION_ENDED: I18nPath = 'errors.auth.provider_link_session_ended';
const LINK_UNAVAILABLE: I18nPath = 'errors.auth.app_sign_in_link_unavailable';
const LINK_TICKET_INVALID: I18nPath = 'errors.auth.app_sign_in_link_ticket_invalid';

/** The action better-auth names when it is about to link a sign-in provider to an existing user. */
const LINK_ACCOUNT = 'link-account';

export interface ProviderLinkingGateDeps {
  /** better-auth's OAuth state for this request: getOAuthState from 'better-auth/api'. */
  readonly readOAuthState: () => Promise<{
    readonly link?: unknown;
    readonly serverContext?: Readonly<Record<string, unknown>>;
  } | null>;

  /** The row's policy, or null when the row is missing. */
  readonly readPolicy: () => Promise<ProviderLinkingPolicy | null>;

  readonly render: (key: I18nPath) => string;
}

/**
 * `user.validateUserInfo`: decides whether a sign-in through a sign-in
 * provider may link that provider to the registered user who has the same
 * email (#913). The provider linking policy on the settings row decides:
 *
 *  - `SignedIn`, the default: never. The user signs in another way, then links
 *    the provider from their sign-in methods.
 *  - `AutomaticWhenVerified`: only when the provider confirms the email.
 *    better-auth has already refused the link unless this server has verified
 *    the registered user's email too.
 *
 * Only `emailVerified === true` counts as the provider confirming it. A
 * provider the operator allows unverified emails for is trusted for linking,
 * and better-auth lets a trusted provider past its own check on the provider's
 * email, so this check is the only one such a provider meets.
 *
 * Why here and not in `databaseHooks.account.create.before`: all three writes
 * of an Account row, a first sign-in's, a signed-in user's link and a link a
 * sign-in makes itself, land on `/callback/:id`, and that hook can't tell them
 * apart. better-auth tells this gate the action, and the flow's OAuth state
 * carries `link` only when a signed-in user started it from `/link-social`;
 * better-auth writes `link` after the client's `additionalData`, so a client
 * can't set it. The gate keys on those two and never on the path, so a link
 * made on another route, such as `/sign-in/social` with an ID token, where
 * there is no OAuth state, meets the policy too.
 *
 * The row is read on every link, so a server admin's change applies to the next
 * sign-in, with no restart. A missing row refuses. A read that fails rejects,
 * and better-auth refuses a sign-in whose gate throws.
 *
 * An explicit link started from a link ticket (#1049) carries, in the
 * state's server context, the id of the app session that minted the link ticket.
 * The link is refused with `unable_to_link_account` unless that session is
 * still one of the user's live sessions, so an app that signed out while the
 * person was at the provider links nothing. A link inside an app sign-in's
 * flow that carries no session id or provider is refused too, as is one whose sessions
 * can't be read, both with `APP_SIGN_IN_UNAVAILABLE`, since neither is the
 * person's doing. `/link-social` gets this check
 * from better-auth, from the encrypted session token it puts in `link`; the
 * key that token needs isn't exported, so a link ticket's link carries the
 * id instead, and the check is made here. The server context is written by
 * the server after the client's `additionalData`, so a client can't set it.
 * Without better-auth's context to read sessions through, the link is refused
 * the same way.
 *
 * Such a link is also refused, with `APP_SIGN_IN_LINK_TICKET_INVALID`, unless
 * it is through the provider the link ticket was minted for, which the start
 * route puts in the server context too. better-auth's callback takes the
 * provider from its path, and the OAuth state names none, so a browser
 * holding the state could otherwise finish it at another provider (#1049).
 *
 * On the callback, better-auth hands the client a refusal's code as the
 * redirect's `error` and its message as `error_description`.
 */
export function createProviderLinkingGate(deps: ProviderLinkingGateDeps): (
  data: {
    readonly source: { readonly action: string; readonly oauth?: { readonly providerId?: unknown } };
    readonly user: { readonly emailVerified?: unknown };
  },
  ctx?: LinkingGateContext,
) => Promise<{ error: string; errorDescription: string } | undefined> {
  const refusal = (message: I18nPath, error = ACCOUNT_NOT_LINKED) => ({
    error,
    errorDescription: deps.render(message),
  });

  return async ({ user, source }, ctx) => {
    if (source.action !== LINK_ACCOUNT) {
      return undefined;
    }

    const state = await deps.readOAuthState();
    if (isLink(state?.link)) {
      const sessionId = state?.serverContext?.[APP_LINK_SESSION_KEY];
      if (sessionId === undefined && state?.serverContext?.[APP_SIGN_IN_FLOW_KEY] === undefined) {
        return undefined;
      }

      // A link inside an app sign-in's flow without the session id or the
      // link ticket's provider would lack its binding, so it is refused rather
      // than let through. That, and no context to read sessions through, is
      // this server's fault, not the person's: the app hears an outage, not
      // that it was signed out.
      const ticketProvider = state?.serverContext?.[APP_LINK_PROVIDER_KEY];
      if (ctx === undefined || typeof sessionId !== 'string' || typeof ticketProvider !== 'string') {
        return refusal(LINK_UNAVAILABLE, APP_SIGN_IN_UNAVAILABLE);
      }

      if (source.oauth?.providerId !== ticketProvider) {
        return refusal(LINK_TICKET_INVALID, APP_SIGN_IN_LINK_TICKET_INVALID);
      }

      // A read that fails is an outage the app can retry. Thrown, better-auth
      // would answer it as the gate's refusal, `validation_failed`.
      let live: readonly { readonly id: string }[];
      try {
        live = await ctx.context.internalAdapter.listSessions(state.link.userId, { onlyActiveSessions: true });
      } catch (error) {
        // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
        ctx.context.logger.error('Could not read the sessions of a link ticket’s user', error);
        return refusal(LINK_UNAVAILABLE, APP_SIGN_IN_UNAVAILABLE);
      }

      return live.some((session) => session.id === sessionId)
        ? undefined
        : refusal(SESSION_ENDED, UNABLE_TO_LINK_ACCOUNT);
    }

    if ((await deps.readPolicy()) !== ProviderLinkingPolicy.AutomaticWhenVerified) {
      return refusal(NEEDS_SIGN_IN);
    }

    return user.emailVerified === true ? undefined : refusal(EMAIL_UNVERIFIED);
  };
}

/** The slice of better-auth's context the gate reads a link ticket's session through. */
export interface LinkingGateContext {
  readonly context: {
    readonly internalAdapter: {
      listSessions(
        userId: string,
        options: { readonly onlyActiveSessions: boolean },
      ): Promise<readonly { readonly id: string }[]>;
    };

    readonly logger: { error(message: string, ...args: unknown[]): void };
  };
}

/** Whether `link` is better-auth's link, with the user it links to. */
function isLink(link: unknown): link is { readonly userId: string } {
  return typeof link === 'object' && link !== null && 'userId' in link && typeof link.userId === 'string';
}

/** Reads the provider linking policy off the settings row, afresh on each call (#913). */
export function providerLinkingPolicyReader(prisma: PrismaClient): () => Promise<ProviderLinkingPolicy | null> {
  return async () =>
    (
      await prisma.systemSetting.findUnique({
        where: { singleton: true },
        select: { providerLinkingPolicy: true },
      })
    )?.providerLinkingPolicy ?? null;
}
