import type { AppSignInErrorCode } from './app-sign-in-codes';
import { APP_SIGN_IN_FLOW_INVALID, APP_SIGN_IN_UNAVAILABLE } from './app-sign-in-codes';
import { appSignInReturnPage } from './app-sign-in-paths';
import type { AppSignInFlow, AppSignInStore, PendingLinkRecord } from './app-sign-in-store';
import { appReturnUrl } from './return-address';
import { withoutSessionCredentials } from './session-credentials';

/**
 * The key an app sign-in's flow id rides under in better-auth's OAuth server
 * context (#1019). better-auth writes the server context into the state after
 * the client's `additionalData`, so a client can't set it.
 */
export const APP_SIGN_IN_FLOW_KEY = 'appSignInFlow';

/**
 * The key the id of the session that minted a link ticket rides under in the
 * OAuth server context (#1049). The linking gate refuses the link unless that
 * session is still live when the link is written. better-auth's own check
 * needs its `encryptedSessionToken`, whose key derivation it doesn't export.
 */
export const APP_LINK_SESSION_KEY = 'appLinkSession';

/**
 * The key the provider a link ticket was minted for rides under in the OAuth
 * server context (#1049). better-auth's callback takes the provider from its
 * path, not the state, so the linking gate refuses a link through any other.
 */
export const APP_LINK_PROVIDER_KEY = 'appLinkProvider';

/** What the hand-off reads of the callback request, and what it acts through. */
export interface AppSignInHandOff {
  /**
   * Where the callback's response sends the browser, when it is a redirect.
   * A sign-in that went through is sent to its flow's return page; anything
   * else is a refusal, from the callback or a hook before this one.
   */
  readonly callbackLocation: string | undefined;

  /** The session the callback created, or `null` when it created none, as on an error redirect. */
  readonly created: { readonly session: { readonly token: string }; readonly user: { readonly id: string } } | null;

  /** The names this server gives its session cookies. */
  readonly credentialCookies: readonly string[];

  readonly deleteSession: (token: string) => Promise<void>;

  /** The server's error page, showing `code` and its message. */
  readonly errorPage: (code: AppSignInErrorCode) => string;

  /**
   * Tells the hooks after this one that the request created no session, so
   * none of them acts on one: a plugin that hands a new session a credential
   * of its own reads it there.
   */
  readonly forgetNewSession: () => void;

  /**
   * Whether the account create hook held a link ticket's link back but
   * couldn't keep it, so better-auth's refusal was an outage (#1049).
   */
  readonly holdBackFailed: boolean;

  /** This server's issuer, the one discovery publishes, sent to the app as `iss`. */
  readonly issuer: string;

  readonly logger: { error(message: string, ...args: unknown[]): void };

  /** `code`'s plain-language message, sent to the app as `error_description`. */
  readonly message: (code: AppSignInErrorCode) => string;

  /**
   * better-auth's parsed OAuth state on the callback (`getOAuthState()`), or
   * `null`. Only `serverContext` is read: the other fields, `callbackURL`
   * among them, are the client's to choose.
   */
  readonly oauthState: {
    readonly [field: string]: unknown;
    readonly serverContext?: Readonly<Record<string, unknown>>;
  } | null;

  /** The callback response's headers, as the callback and every earlier hook left them. */
  readonly responseHeaders: Headers | undefined;

  readonly store: AppSignInStore;
}

/**
 * Finishes an app sign-in inside the provider's callback (#1019): where the
 * browser goes next, or `undefined` to leave the callback's response as it
 * is. That is the answer when the callback isn't an app sign-in's, or created
 * no session, which then passes untouched, and when the sign-in was refused.
 * A link started from a link ticket creates no session either, and is
 * finished by {@link handOffLink} (#1049).
 *
 * The session the callback created belongs to the app, not the browser. Its
 * credentials come off the response, and the request forgets it created one,
 * before anything that can fail, and the session itself is deleted however
 * the hand-off ends. Every hook after this one then sees a callback that
 * signed no one in, so none of them reacts to the app's sign-in in the
 * browser: the anonymous plugin doesn't treat it as a guest's upgrade and
 * delete the guest, and the last-login-method cookie isn't set.
 *
 * The app gets a single-use code bound to its PKCE challenge instead, and the
 * browser is sent straight to the app, so no browser step follows the
 * callback: a tab closed at any point leaves no session behind, and a browser
 * that was already signed in keeps its own. A refusal gets no code: its
 * answer stands.
 *
 * Every redirect to the app carries `iss`, so the app can tell this server's
 * answer from another's (RFC 9207). Storage failing at this point is logged
 * and answered with `APP_SIGN_IN_UNAVAILABLE`: at the app, once the flow is
 * read, so it isn't left waiting on a sign-in that has already ended, and on
 * the error page before that.
 */
export async function handOffAppSignIn(handOff: AppSignInHandOff): Promise<string | undefined> {
  const flowId = handOff.oauthState?.serverContext?.[APP_SIGN_IN_FLOW_KEY];
  const created = handOff.created;

  if (typeof flowId !== 'string') {
    return undefined;
  }

  if (created === null) {
    const link = handOff.oauthState?.['link'];
    if (typeof link !== 'object' || link === null) {
      return undefined;
    }

    const returnPage = appSignInReturnPage(flowId);
    if (handOff.callbackLocation === returnPage) {
      return handOffLink(handOff, flowId, null);
    }

    return handOff.callbackLocation?.startsWith(`${returnPage}&`) ? handOffPendingLink(handOff, flowId) : undefined;
  }

  if (handOff.responseHeaders !== undefined) {
    withoutSessionCredentials(handOff.responseHeaders, handOff.credentialCookies);
  }

  handOff.forgetNewSession();

  try {
    // Refused after the session was created. The flow stays, so a refusal
    // sent to the return page still reaches the app.
    if (handOff.callbackLocation !== appSignInReturnPage(flowId)) {
      return undefined;
    }

    let flow: Awaited<ReturnType<AppSignInStore['takeFlow']>>;
    try {
      flow = await handOff.store.takeFlow(flowId);
    } catch (error) {
      // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
      handOff.logger.error('Could not read the flow of an app sign-in', error);
      return handOff.errorPage(APP_SIGN_IN_UNAVAILABLE);
    }

    if (flow === null) {
      return handOff.errorPage(APP_SIGN_IN_FLOW_INVALID);
    }

    // A link flow never mints a code: its user is the link ticket's, not
    // whoever signed in (#1049).
    if (flow.kind === 'link') {
      return refusedAtApp(handOff, flow, APP_SIGN_IN_FLOW_INVALID);
    }

    let code: string;
    try {
      code = await handOff.store.issueCode({ userId: created.user.id, codeChallenge: flow.codeChallenge });
    } catch (error) {
      // The flow is used up, so the app can't retry it: tell it to start over.
      // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
      handOff.logger.error('Could not store the code of an app sign-in', error);
      return refusedAtApp(handOff, flow, APP_SIGN_IN_UNAVAILABLE);
    }

    return appReturnUrl(flow.returnAddress, { code, state: flow.state, iss: handOff.issuer });
  } finally {
    // Best effort: the session's token never left the server, and a failure
    // here must not replace the request's own outcome.
    await handOff.deleteSession(created.session.token).catch((error: unknown) => {
      // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
      handOff.logger.error('Could not delete the session an app sign-in handed over', error);
    });
  }
}

/** The app's return address with `code`'s refusal, the app's state and this server's issuer. */
function refusedAtApp(handOff: AppSignInHandOff, flow: AppSignInFlow, code: AppSignInErrorCode): string {
  return appReturnUrl(flow.returnAddress, {
    error: code,
    error_description: handOff.message(code),
    state: flow.state,
    iss: handOff.issuer,
  });
}

/** A pending link the hand-off couldn't keep or read: the app is told to try again (#1049). */
const HOLD_BACK_LOST = 'lost';

/**
 * A link ticket's link that better-auth held back (#1049). The account create
 * hook stopped the write after every check passed, so better-auth answered
 * `unable_to_link_account` to the flow's return page; the pending link, kept
 * by the flow, tells that apart from a real refusal. A hold-back that
 * couldn't be kept, or read here, is an outage the app hears as
 * APP_SIGN_IN_UNAVAILABLE. With neither, the refusal is real, and is left
 * for the return page to carry to the app.
 */
async function handOffPendingLink(handOff: AppSignInHandOff, flowId: string): Promise<string | undefined> {
  let pending: PendingLinkRecord | null;
  try {
    pending = await handOff.store.takePendingLink(flowId);
  } catch (error) {
    // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
    handOff.logger.error('Could not read the pending link of an app sign-in', error);
    return handOffLink(handOff, flowId, HOLD_BACK_LOST);
  }

  if (pending !== null) {
    return handOffLink(handOff, flowId, pending);
  }

  return handOff.holdBackFailed ? handOffLink(handOff, flowId, HOLD_BACK_LOST) : undefined;
}

/**
 * Finishes a link started from a link ticket (#1049), sending the browser to
 * the app with its `state` and this server's issuer. Only a link flow is
 * answered so, so a sign-in can never read as a link.
 *
 * A pending link (`pending`) goes to the app as a single-use link code
 * bound to the flow's PKCE challenge: the app confirms it with its verifier
 * and the session that minted the link ticket, and only then is the account
 * written. A link ticket opened in someone else's browser thus links nothing,
 * since the code reaches only the device that opened the browser.
 *
 * Without one, better-auth's link branch wrote nothing new either: the
 * identity was already linked to this user, and it only refreshed the row's
 * tokens. The app gets no code, which means "already linked".
 */
async function handOffLink(
  handOff: AppSignInHandOff,
  flowId: string,
  pending: PendingLinkRecord | typeof HOLD_BACK_LOST | null,
): Promise<string> {
  let flow: AppSignInFlow | null;
  try {
    flow = await handOff.store.takeFlow(flowId);
  } catch (error) {
    // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
    handOff.logger.error('Could not read the flow of an app sign-in', error);
    return handOff.errorPage(APP_SIGN_IN_UNAVAILABLE);
  }

  if (flow === null) {
    return handOff.errorPage(APP_SIGN_IN_FLOW_INVALID);
  }

  if (flow.kind !== 'link') {
    return refusedAtApp(handOff, flow, APP_SIGN_IN_FLOW_INVALID);
  }

  if (pending === null) {
    return appReturnUrl(flow.returnAddress, { state: flow.state, iss: handOff.issuer });
  }

  if (pending === HOLD_BACK_LOST) {
    return refusedAtApp(handOff, flow, APP_SIGN_IN_UNAVAILABLE);
  }

  let code: string;
  try {
    code = await handOff.store.issueLinkCode({ ...pending, codeChallenge: flow.codeChallenge });
  } catch (error) {
    // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
    handOff.logger.error('Could not store the link code of an app sign-in', error);
    return refusedAtApp(handOff, flow, APP_SIGN_IN_UNAVAILABLE);
  }

  return appReturnUrl(flow.returnAddress, { code, state: flow.state, iss: handOff.issuer });
}
