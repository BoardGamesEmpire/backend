import type { I18nPath } from '@bge/i18n';
import { isAPIError } from 'better-auth/api';
import { APP_SIGN_IN_LINK_TICKET_INVALID, APP_SIGN_IN_UNAVAILABLE } from './app-sign-in/app-sign-in-codes';
import { SIGN_IN_PROVIDER_EMAIL_UNVERIFIED } from './provider-email-gate';
import { ACCOUNT_NOT_LINKED, UNABLE_TO_LINK_ACCOUNT } from './provider-linking-gate';
import { REGISTRATION_DISABLED } from './setting-gates';

/** better-auth's provider callback, by endpoint path. */
const CALLBACK_PATH = '/callback/:id';

/** Any code the table doesn't know, so every refusal carries a message. */
const FALLBACK: I18nPath = 'errors.auth.sign_in_provider_failed';

/**
 * The codes better-auth can refuse with before it hands on the flow's state
 * (#2121): the flow expired (#1050) or was already finished, the request came
 * back incomplete, or this server had trouble. Nothing says then whether the
 * flow was a link or a sign-in, so each message names both, and both tables
 * share them.
 */
const FLOW_UNKNOWN_MESSAGES: Readonly<Partial<Record<string, I18nPath>>> = {
  state_mismatch: 'errors.auth.provider_flow_expired',
  state_not_found: 'errors.auth.provider_flow_expired',
  state_invalid: 'errors.auth.provider_flow_expired',
  invalid_callback_request: 'errors.auth.provider_flow_expired',

  internal_server_error: 'errors.auth.provider_flow_unavailable',
};

/**
 * The message for each code a provider sign-in can fail with at the callback
 * (#1056). Every code gets one, a code nobody has seen yet the fallback. The
 * code itself never changes: clients match on it, and these only add the
 * plain-language text beside it.
 *
 * The codes are better-auth's own (`oauth2/errors.mjs`, its state parsing,
 * and the `result.error` strings its callback turns into codes), and the ones
 * a provider sends back under RFC 6749 §4.1.2.1.
 */
const MESSAGES: Readonly<Partial<Record<string, I18nPath>>> = {
  ...FLOW_UNKNOWN_MESSAGES,

  // The provider's answer, or the flow itself, came back incomplete.
  no_code: 'errors.auth.sign_in_provider_flow_expired',
  no_callback_url: 'errors.auth.sign_in_provider_flow_expired',

  // The provider's code couldn't be exchanged: worth one more try.
  invalid_code: 'errors.auth.sign_in_provider_retry',

  // The provider's answer can't be used, and trying again won't change it
  // until the provider or its configuration is fixed (#993).
  issuer_missing: 'errors.auth.sign_in_provider_answer_unusable',
  issuer_mismatch: 'errors.auth.sign_in_provider_answer_unusable',
  nonce_binding_missing: 'errors.auth.sign_in_provider_answer_unusable',
  unable_to_get_user_info: 'errors.auth.sign_in_provider_answer_unusable',
  email_not_found: 'errors.auth.sign_in_provider_answer_unusable',
  oauth_provider_not_found: 'errors.auth.sign_in_provider_answer_unusable',
  invalid_request: 'errors.auth.sign_in_provider_answer_unusable',
  unauthorized_client: 'errors.auth.sign_in_provider_answer_unusable',
  unsupported_response_type: 'errors.auth.sign_in_provider_answer_unusable',
  invalid_scope: 'errors.auth.sign_in_provider_answer_unusable',

  access_denied: 'errors.auth.sign_in_provider_cancelled',

  account_already_linked_to_different_user: 'errors.auth.provider_link_taken',

  // better-auth's refusal to link a sign-in to the registered user with the
  // same email, when it can't do so implicitly: an email isn't confirmed, or
  // the provider isn't trusted (#913). Nobody started a link.
  account_not_linked: 'errors.auth.sign_in_provider_not_linked',

  // This server's own copy of the user's email isn't confirmed, and the
  // provider requires it to be. better-auth may just have sent the email that
  // confirms it.
  email_not_verified: 'errors.auth.sign_in_email_unconfirmed',
  signup_disabled: 'errors.auth.registration_disabled',

  // The admin plugin refuses a banned user's session, on every sign-in path.
  BANNED_USER: 'errors.auth.user_banned',

  // Trouble on this server's side or the provider's, not the person's. On a
  // sign-in, `unable_to_link_account` is a database error or an account whose
  // user is gone; a link has its own message for it, below.
  unable_to_link_account: 'errors.auth.sign_in_provider_unavailable',
  validation_failed: 'errors.auth.sign_in_provider_unavailable',
  validation_source_missing: 'errors.auth.sign_in_provider_unavailable',
  unable_to_create_user: 'errors.auth.sign_in_provider_unavailable',
  unable_to_create_session: 'errors.auth.sign_in_provider_unavailable',
  unable_to_update_account: 'errors.auth.sign_in_provider_unavailable',
  server_error: 'errors.auth.sign_in_provider_unavailable',
  temporarily_unavailable: 'errors.auth.sign_in_provider_unavailable',
};

/**
 * A link's own table, in the same groups as a sign-in's (#2121). The person
 * linking is already signed in, so no message a link comes back with says
 * they weren't, or to sign in again: a link never reads `MESSAGES`, and a code
 * missing here, including the sign-in's own such as `account_not_linked`, gets
 * the link's fallback.
 */
const LINK_MESSAGES: Readonly<Partial<Record<string, I18nPath>>> = {
  ...FLOW_UNKNOWN_MESSAGES,

  no_code: 'errors.auth.provider_link_flow_expired',
  no_callback_url: 'errors.auth.provider_link_flow_expired',

  invalid_code: 'errors.auth.provider_link_retry',

  issuer_missing: 'errors.auth.provider_link_answer_unusable',
  issuer_mismatch: 'errors.auth.provider_link_answer_unusable',
  nonce_binding_missing: 'errors.auth.provider_link_answer_unusable',
  unable_to_get_user_info: 'errors.auth.provider_link_answer_unusable',
  email_not_found: 'errors.auth.provider_link_answer_unusable',
  oauth_provider_not_found: 'errors.auth.provider_link_answer_unusable',
  invalid_request: 'errors.auth.provider_link_answer_unusable',
  unauthorized_client: 'errors.auth.provider_link_answer_unusable',
  unsupported_response_type: 'errors.auth.provider_link_answer_unusable',
  invalid_scope: 'errors.auth.provider_link_answer_unusable',

  access_denied: 'errors.auth.provider_link_cancelled',

  account_already_linked_to_different_user: 'errors.auth.provider_link_taken',

  // A link whose session ended, the provider's email unconfirmed at an
  // untrusted provider, or the account not saved (#913).
  unable_to_link_account: 'errors.auth.provider_link_failed',

  validation_failed: 'errors.auth.provider_link_unavailable',
  validation_source_missing: 'errors.auth.provider_link_unavailable',
  unable_to_update_account: 'errors.auth.provider_link_unavailable',
  server_error: 'errors.auth.provider_link_unavailable',
  temporarily_unavailable: 'errors.auth.provider_link_unavailable',
};

/** Any code a link's table doesn't know (#2121). */
const LINK_FALLBACK: I18nPath = 'errors.auth.provider_link_failed';

/**
 * The codes whose `error_description` this server wrote, when the callback
 * carries one: its gates' refusals, rendered from the catalog (#1016). Every
 * other description is the provider's, or better-auth's or a plugin's fixed
 * English, and is replaced (#1056).
 *
 * `account_not_linked` and `unable_to_link_account` are better-auth's codes
 * too, but better-auth sends them with no description.
 */
const GATE_CODES: ReadonlySet<string> = new Set([
  REGISTRATION_DISABLED,
  SIGN_IN_PROVIDER_EMAIL_UNVERIFIED,
  ACCOUNT_NOT_LINKED,
  UNABLE_TO_LINK_ACCOUNT,
  APP_SIGN_IN_UNAVAILABLE,
  APP_SIGN_IN_LINK_TICKET_INVALID,
]);

/** The most of any text from outside this server that goes into one log entry. */
const LOGGED_TEXT_LIMIT = 256;

/** What the refused flow was doing: linking a provider, or signing in (or not yet known). */
export type ProviderFlow = 'link' | 'sign-in';

/** The catalog key for a refusal's `code`, the fallback for one the table doesn't know. */
export function providerRefusalMessage(code: string, flow: ProviderFlow = 'sign-in'): I18nPath {
  return flow === 'link' ? (ownValue(LINK_MESSAGES, code) ?? LINK_FALLBACK) : (ownValue(MESSAGES, code) ?? FALLBACK);
}

/** `table[code]`, own keys only: `toString` and its kin are no codes. */
function ownValue(table: Readonly<Partial<Record<string, I18nPath>>>, code: string): I18nPath | undefined {
  return Object.hasOwn(table, code) ? table[code] : undefined;
}

/** What the hook reads of the callback's request and response, and acts through. */
export interface ProviderCallbackContext {
  readonly context: {
    readonly logger: { warn(message: string, ...args: unknown[]): void };

    /** The session the callback created, if any: a sign-in that went through. */
    readonly newSession?: unknown;

    /** What the callback, and every hook before this one, answered. */
    readonly returned?: unknown;
  };

  readonly method?: string;
  readonly params?: { readonly id?: string };
  readonly path?: string;

  /** The callback's own query: a provider's refusal arrives as its `error`. */
  readonly query?: Readonly<Record<string, unknown>>;

  readonly redirect: (url: string) => unknown;
}

export interface ProviderCallbackMessages {
  /** Runs as an after hook; throws the corrected redirect, or returns to leave the response as it is. */
  afterRoute(context: ProviderCallbackContext): Promise<void>;
}

/** What the hook reads of better-auth's parsed OAuth state. */
export interface ProviderFlowState {
  /** Where a link that went through is sent. */
  readonly callbackURL?: unknown;

  /** Present when the flow links a provider to a signed-in user. */
  readonly link?: unknown;
}

/**
 * Gives every refusal on a sign-in provider's callback a plain-language
 * message from the catalog (#1056), for web sign-in, app sign-in and linking
 * alike. better-auth adds `error_description` only when it has one, and its
 * own codes never do.
 *
 * - A refusal from one of this server's gates already carries its message
 *   from the catalog, and keeps it.
 * - A refusal the provider sent, which arrives as the callback's own `error`,
 *   gets this server's message in place of the provider's. The provider's
 *   words are in its own language and can't be localized, so they go to the
 *   log, with the provider id, instead.
 * - Any other description is better-auth's or a plugin's fixed English, and
 *   is replaced the same way.
 * - The `error` code is never changed, and nothing else in the address is:
 *   the client's own query is kept as written, byte for byte.
 *
 * It must run before app sign-in's hand-off, so the return page passes the
 * message on to the app: `authFactory` calls it from its own after hook,
 * which better-auth runs before every plugin's.
 *
 * Only a GET is touched. A provider that posts its answer (`form_post`) is
 * redirected to the same callback as a GET, whose query carries the same
 * `error`; that bounce is not a refusal.
 *
 * Messages render in the fallback locale, as every `/api/auth/*` message does
 * (#1817).
 */
export function createProviderCallbackMessages(deps: {
  /** better-auth's `getOAuthState`: the flow's state on the callback, or `null` before it is parsed. */
  readonly readOAuthState: () => Promise<ProviderFlowState | null>;

  readonly render: (key: I18nPath) => string;
}): ProviderCallbackMessages {
  return {
    async afterRoute(context) {
      if (context.path !== CALLBACK_PATH || context.method !== 'GET' || context.context.newSession) {
        return;
      }

      const location = redirectLocation(context.context.returned);
      if (location === undefined) {
        return;
      }

      const target = splitLocation(location);
      const refusal = refusalIn(target.pairs);
      if (refusal === undefined) {
        return;
      }

      const { code, description } = refusal;
      const providerError = singleValue(context.query?.['error']);
      const fromProvider = providerError !== undefined && providerError === code;

      // A link that went through creates no session either. It is sent to the
      // flow's own address unchanged, which the client chose and which may
      // carry an `error` of its own. A refusal can come out as that same
      // address, so the address alone doesn't settle it: a sign-in that went
      // through has a session, and better-auth links nothing when the provider
      // sent an `error`. What is left is a link this server refused, at a
      // success address that already names the refusal's own code. Nothing
      // tells that one from a success, so it goes out as the client wrote it.
      const state = await readState(deps.readOAuthState);
      if (!fromProvider && state?.link && state.callbackURL === location) {
        return;
      }

      if (description !== undefined && !fromProvider && GATE_CODES.has(code)) {
        return;
      }

      const flow: ProviderFlow = state?.link ? 'link' : 'sign-in';

      if (fromProvider) {
        // All three come from the request, which anyone holding a state can
        // send: kept out of the message, and cut short.
        context.context.logger.warn(`A sign-in provider refused a ${flow}`, {
          providerId: clip(context.params?.id),
          code: clip(code),
          providerDescription: clip(description),
        });
      }

      const message = new URLSearchParams({ error_description: deps.render(providerRefusalMessage(code, flow)) });
      const pairs = target.pairs.filter((pair, index) => index <= refusal.at || pairName(pair) !== 'error_description');

      throw context.redirect(`${target.address}?${[...pairs, message.toString()].join('&')}${target.fragment}`);
    },
  };
}

/** Where a redirect sends the browser, when the response is one. */
function redirectLocation(response: unknown): string | undefined {
  if (!isAPIError(response) || response.statusCode !== 302) {
    return undefined;
  }

  return new Headers(response.headers).get('location') ?? undefined;
}

/**
 * `location` split around its query, and the query into its `name=value`
 * pairs as written, so only the description changes. The rest is kept byte
 * for byte, as better-auth's `appendQueryParams` keeps it:
 *
 * - Parsing and re-serializing the address would normalize its path, and a
 *   relative address such as `/a/..//elsewhere.example` would come back
 *   protocol-relative, sending the browser to another site.
 * - Re-serializing the client's query would re-encode it (`%20` as `+`, `/`
 *   as `%2F`), breaking a signed address, and app sign-in's hand-off, which
 *   matches the location against its return page as written.
 */
function splitLocation(location: string): { address: string; fragment: string; pairs: readonly string[] } {
  const hashAt = location.indexOf('#');
  const fragment = hashAt === -1 ? '' : location.slice(hashAt);
  const beforeHash = hashAt === -1 ? location : location.slice(0, hashAt);
  const queryAt = beforeHash.indexOf('?');

  return {
    address: queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt),
    fragment,
    pairs: queryAt === -1 ? [] : beforeHash.slice(queryAt + 1).split('&'),
  };
}

/**
 * The refusal better-auth appended: the last `error` pair, and the
 * `error_description` after it. better-auth appends both after whatever query
 * the client's error address already has, which may hold an `error` or an
 * `error_description` of the client's own.
 */
function refusalIn(pairs: readonly string[]): { at: number; code: string; description?: string } | undefined {
  for (let at = pairs.length - 1; at >= 0; at -= 1) {
    if (pairName(pairs[at]) !== 'error') {
      continue;
    }

    const code = pairValue(pairs[at]);
    if (!code) {
      return undefined;
    }

    const described = pairs.slice(at + 1).find((pair) => pairName(pair) === 'error_description');

    return { at, code, description: described === undefined ? undefined : pairValue(described) };
  }

  return undefined;
}

function pairName(pair: string): string {
  const equalsAt = pair.indexOf('=');
  return decodeQueryText(equalsAt === -1 ? pair : pair.slice(0, equalsAt));
}

function pairValue(pair: string): string {
  const equalsAt = pair.indexOf('=');
  return equalsAt === -1 ? '' : decodeQueryText(pair.slice(equalsAt + 1));
}

/** Decodes as `URLSearchParams` does: `+` is a space, and a broken escape stays as written. */
function decodeQueryText(text: string): string {
  const spaced = text.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

/** The flow's OAuth state, or `null` when there is none to read: a refusal from before the state was parsed. */
async function readState(readOAuthState: () => Promise<ProviderFlowState | null>): Promise<ProviderFlowState | null> {
  try {
    return await readOAuthState();
  } catch {
    return null;
  }
}

function singleValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Text from the request, cut to a length a log entry can carry. */
function clip(text: string | undefined): string | undefined {
  return text === undefined || text.length <= LOGGED_TEXT_LIMIT ? text : `${text.slice(0, LOGGED_TEXT_LIMIT)}…`;
}
