import { defineRequestState, hasRequestState } from '@better-auth/core/context';
import { mergeScopes } from '@better-auth/core/oauth2';
import { isPrismaUniqueConstraintError } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import {
  addOAuthServerContext,
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  getOAuthState,
  isAPIError,
  NO_STORE_HEADERS,
  sensitiveSessionMiddleware,
} from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { parseUserOutput } from 'better-auth/db';
import { generateIdTokenNonce, generateState, getOAuthCallbackPath } from 'better-auth/oauth2';
import type { Account, BetterAuthPlugin } from 'better-auth/types';
import * as z from 'zod';
import { NEEDS_RECENT_SIGN_IN_MESSAGE, PROVIDER_LINK_NEEDS_RECENT_SIGN_IN } from '../provider-link-freshness';
import {
  isAnonymousUser,
  NEEDS_REGISTRATION_MESSAGE,
  PROVIDER_LINK_NEEDS_REGISTRATION,
} from '../provider-link-registration';
import { isSessionStale } from '../session-freshness';
import type { AppSignInErrorCode } from './app-sign-in-codes';
import {
  ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER,
  APP_SIGN_IN_CODE_INVALID,
  APP_SIGN_IN_FLOW_INVALID,
  APP_SIGN_IN_LINK_TICKET_INVALID,
  APP_SIGN_IN_MESSAGES,
  APP_SIGN_IN_REQUEST_INVALID,
  APP_SIGN_IN_RETURN_ADDRESS_REFUSED,
  APP_SIGN_IN_UNAVAILABLE,
  PROVIDER_NOT_FOUND,
} from './app-sign-in-codes';
import {
  APP_LINK_PROVIDER_KEY,
  APP_LINK_SESSION_KEY,
  APP_SIGN_IN_FLOW_KEY,
  handOffAppSignIn,
} from './app-sign-in-hand-off';
import { APP_SIGN_IN_PATHS, appSignInReturnPage } from './app-sign-in-paths';
import type { AppSignInStore } from './app-sign-in-store';
import { createAppSignInStore } from './app-sign-in-store';
import type { JsonObject } from './json-object';
import { isJsonObject, parseJsonObject } from './json-object';
import { createPendingLinkHook } from './pending-link-hook';
import { isCodeVerifier, isS256Challenge, verifierMatchesChallenge } from './pkce';
import { appReturnUrl, parseAppReturnAddress } from './return-address';

export { APP_SIGN_IN_PATHS } from './app-sign-in-paths';

/** better-auth's provider callback, by endpoint path. */
const CALLBACK_PATH = '/callback/:id';

/** The longest `state` an app may send, in characters. */
const STATE_MAX_LENGTH = 1024;

/** How much of a provider's `error` and `error_description` reaches the app, in characters. */
const ERROR_MAX_LENGTH = 128;
const ERROR_DESCRIPTION_MAX_LENGTH = 1024;

/** The longest code the token route reads, and link ticket the start route reads, in characters. The server issues 32. */
const CODE_MAX_LENGTH = 64;

/**
 * Every query value as sent. A repeated key arrives as an array, which no
 * check accepts, so a malformed request gets a code rather than a schema
 * error.
 */
const looseQuery = z.record(z.string(), z.unknown());

/** A body a server-side call passes to the token route, whatever it is, for the same reason. */
const looseBody = z.unknown();

/** The link ticket route's body: the provider to link and the app's PKCE challenge (#1049). */
const linkTicketBodySchema = z.object({ provider: z.string(), code_challenge: z.string() });

/** The link route's body: the link code the callback sent the app, and the app's PKCE verifier (#1049). */
const linkBodySchema = z.object({ code: z.string().max(CODE_MAX_LENGTH), code_verifier: z.string() });

/**
 * Whether, in this request, the account create hook held a link ticket's link
 * back but couldn't keep it (#1049). Set by the hook, read by the callback's
 * hand-off, both inside the callback's request.
 */
const holdBack = defineRequestState(() => ({ failed: false }));

/** The one media type the token route reads, as better-auth's own routes read it. */
const JSON_MEDIA_TYPE = 'application/json';

export interface AppSignInOptions {
  /** This server's issuer, the `auth.url` discovery publishes, sent to the app as `iss` (RFC 9207). */
  readonly issuer: string;

  /**
   * The ids of the sign-in providers the operator configured, built or not.
   * A provider whose discovery failed at startup is configured but not built
   * yet, and a link ticket may still name it (#1049).
   */
  readonly providerIds?: readonly string[];

  /** Renders a key from the message catalog, in the fallback locale. */
  readonly render: (key: I18nPath) => string;
}

type Query = Readonly<Record<string, unknown>>;

/** What the error page is built from, of better-auth's context. */
interface ErrorPageContext {
  readonly baseURL: string;
  readonly options: { readonly onAPIError?: { readonly errorURL?: string } };
}

/** The query value when it was sent exactly once, or `undefined`: missing, or repeated. */
function singleValue(query: Query, name: string): string | undefined {
  const value = query[name];
  return typeof value === 'string' ? value : undefined;
}

/** The first value sent for `name`, for values better-auth appends and passes through. */
function firstValue(query: Query, name: string): string | undefined {
  const value = query[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' ? first : undefined;
}

/** `value` cut to `max` characters, never splitting a character. */
function truncate(value: string, max: number): string {
  const characters = Array.from(value);
  return characters.length <= max ? value : characters.slice(0, max).join('');
}

/**
 * The token request's body when it is a JSON object, or `null`. The route
 * reads its own body: better-auth's parser would answer one it can't read with
 * a code and English text of its own, not this server's (#1019). Only JSON is
 * read, as better-auth's routes read it: a page on another site can send other
 * media types without asking the server first. A call from the server passes
 * its body already parsed, as `parsed`.
 */
async function tokenRequestBody(request: Request | undefined, parsed: unknown): Promise<JsonObject | null> {
  if (request === undefined) {
    return isJsonObject(parsed) ? parsed : null;
  }

  const mediaType = (request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (mediaType !== JSON_MEDIA_TYPE) {
    return null;
  }

  return parseJsonObject(await request.text());
}

/** Where a response sends the browser, when it is a redirect: better-auth throws one as a 302 `APIError`. */
function redirectLocation(response: unknown): string | undefined {
  if (!isAPIError(response) || response.statusCode !== 302) {
    return undefined;
  }

  return new Headers(response.headers).get('location') ?? undefined;
}

/**
 * A provider as better-auth's own routes look one up: an entry may be a
 * function that resolves it. better-auth's helper for this isn't exported.
 */
async function findProvider<P extends { readonly id: string }>(
  providers: readonly (P | (() => P | Promise<P>))[],
  id: string,
): Promise<P | undefined> {
  for (const entry of providers) {
    const provider = typeof entry === 'function' ? await entry() : entry;
    if (provider.id === id) {
      return provider;
    }
  }

  return undefined;
}

/**
 * Lets a native app sign in through a sign-in provider and get a session of
 * its own (#1019), with three routes and a hook on the provider's callback:
 *
 * - `start`, opened in a browser, checks the app's request, records it as a
 *   flow, and starts the provider sign-in in that browser, so better-auth's
 *   signed `state` cookie lands there.
 * - The provider's callback finishes it: an after hook hands the session it
 *   created to the app as a single-use code, and sends the browser to
 *   `bge://oauth`. See {@link handOffAppSignIn}.
 * - `return` is the flow's error address: it carries a provider-leg error to
 *   the app.
 * - `token` exchanges the code and the app's PKCE verifier for a session.
 * - `link-ticket` lets a signed-in app link a sign-in provider (#1049). It
 *   mints a single-use link ticket from the app's own session, and `start`,
 *   given the link ticket, starts better-auth's link for the link ticket's
 *   user, so the browser needs no session. The callback's link branch checks
 *   the link, an account create hook holds it back ({@link createPendingLinkHook}),
 *   and the callback hook sends the browser to the app with a link code.
 * - `link` writes a pending link once the app confirms it with the link
 *   code, its PKCE verifier and the session that minted the link ticket. A
 *   link ticket opened in someone else's browser so links nothing (#1049).
 *
 * The only return address is the official app's, `bge://oauth` (#1048 is
 * third-party apps), and every redirect to the app carries `iss`, this
 * server's issuer.
 *
 * The plugin goes first in better-auth's list, so its callback hook runs
 * before every other plugin's: they see a callback that signed no one in, and
 * none of them reacts to the app's sign-in in the browser.
 */
export function appSignIn(options: AppSignInOptions) {
  const message = (code: AppSignInErrorCode): string => options.render(APP_SIGN_IN_MESSAGES[code]);
  const configuredProviderIds: ReadonlySet<string> = new Set(options.providerIds);

  /**
   * The server's error page, for a request with no app address to answer:
   * the one better-auth's own callback sends its errors to.
   */
  const errorPage = (context: ErrorPageContext, code: AppSignInErrorCode): string => {
    const url = new URL(context.options.onAPIError?.errorURL || `${context.baseURL}/error`, context.baseURL);
    url.searchParams.set('error', code);
    url.searchParams.set('error_description', message(code));
    return url.href;
  };

  /** `address` with the answer's parameters and this server's issuer. */
  const toApp = (address: URL, params: Readonly<Record<string, string | undefined>>): string =>
    appReturnUrl(address, { ...params, iss: options.issuer });

  return {
    id: 'app-sign-in',

    // A link ticket's link is written only once the app confirms it (#1049).
    // An account created outside any better-auth request, such as by the
    // server's own code, has no OAuth state to read, and is no link's.
    init: () => ({
      options: {
        databaseHooks: {
          account: {
            create: {
              before: createPendingLinkHook({
                readOAuthState: async () => ((await hasRequestState()) ? getOAuthState() : null),
                markHoldBackFailed: async () => {
                  (await holdBack.get()).failed = true;
                },
              }),
            },
          },
        },
      },
    }),

    endpoints: {
      appSignInStart: createAuthEndpoint(
        APP_SIGN_IN_PATHS.start,
        { method: 'GET', query: looseQuery, metadata: { noStore: true } },
        async (ctx) => {
          const query = ctx.query;

          // Without an address this server sends sign-ins to, nothing can go
          // back to the app, so the browser stays here.
          const returnAddress = singleValue(query, 'redirect_uri');
          const address = returnAddress === undefined ? null : parseAppReturnAddress(returnAddress);
          if (returnAddress === undefined || address === null) {
            throw ctx.redirect(errorPage(ctx.context, APP_SIGN_IN_RETURN_ADDRESS_REFUSED));
          }

          const rawState = query['state'];
          const state = typeof rawState === 'string' && rawState.length <= STATE_MAX_LENGTH ? rawState : undefined;
          const codeChallenge = singleValue(query, 'code_challenge');
          const rawLinkTicket = query['ticket'];

          if (
            singleValue(query, 'code_challenge_method') !== 'S256' ||
            codeChallenge === undefined ||
            !isS256Challenge(codeChallenge) ||
            (rawState !== undefined && state === undefined) ||
            (rawLinkTicket !== undefined && typeof rawLinkTicket !== 'string')
          ) {
            throw ctx.redirect(
              toApp(address, {
                error: APP_SIGN_IN_REQUEST_INVALID,
                error_description: message(APP_SIGN_IN_REQUEST_INVALID),
                state,
              }),
            );
          }

          // genericOAuth's before hook has already retried the discovery of a
          // provider named in `provider` whose discovery failed at boot.
          const providerId = singleValue(query, 'provider');
          const provider =
            providerId === undefined ? undefined : await findProvider(ctx.context.socialProviders, providerId);
          if (provider === undefined) {
            throw ctx.redirect(
              toApp(address, { error: PROVIDER_NOT_FOUND, error_description: message(PROVIDER_NOT_FOUND), state }),
            );
          }

          const store = createAppSignInStore(ctx.context.internalAdapter);
          const unavailable = () =>
            ctx.redirect(
              toApp(address, {
                error: APP_SIGN_IN_UNAVAILABLE,
                error_description: message(APP_SIGN_IN_UNAVAILABLE),
                state,
              }),
            );

          // A link ticket turns the sign-in into a link for its user (#1049).
          // It is used up as it is read, whatever the outcome, and a link
          // ticket for another provider or another challenge is refused like
          // an unknown one.
          let link: { readonly email: string; readonly sessionId: string; readonly userId: string } | undefined;
          if (typeof rawLinkTicket === 'string') {
            const refuseLinkTicket = () =>
              ctx.redirect(
                toApp(address, {
                  error: APP_SIGN_IN_LINK_TICKET_INVALID,
                  error_description: message(APP_SIGN_IN_LINK_TICKET_INVALID),
                  state,
                }),
              );

            if (rawLinkTicket.length > CODE_MAX_LENGTH) {
              throw refuseLinkTicket();
            }

            let record: Awaited<ReturnType<typeof store.redeemLinkTicket>>;
            let user: { readonly email: string; readonly id: string } | null;
            try {
              record = await store.redeemLinkTicket(rawLinkTicket);
              user = record === null ? null : await ctx.context.internalAdapter.findUserById(record.userId);
            } catch (error) {
              // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
              ctx.context.logger.error('Could not read the link ticket of an app sign-in', error);
              throw unavailable();
            }

            if (
              record === null ||
              user === null ||
              record.providerId !== provider.id ||
              record.codeChallenge !== codeChallenge
            ) {
              throw refuseLinkTicket();
            }

            link = { userId: user.id, email: user.email, sessionId: record.sessionId };
          }

          let flowId: string | undefined;
          let authorization: URL;

          // Storing the flow or the state, or building the provider's address,
          // can fail: the app is told, as it is of every other refusal, rather
          // than the browser getting better-auth's raw error.
          try {
            flowId = await store.openFlow({
              returnAddress: address,
              codeChallenge,
              ...(state === undefined ? {} : { state }),
              ...(link === undefined ? {} : { kind: 'link' as const }),
            });
            await addOAuthServerContext({
              [APP_SIGN_IN_FLOW_KEY]: flowId,
              ...(link === undefined
                ? {}
                : { [APP_LINK_SESSION_KEY]: link.sessionId, [APP_LINK_PROVIDER_KEY]: provider.id }),
            });

            // As better-auth's social sign-in starts its redirect flow, with
            // the return page as every address the callback may send the
            // browser to. The callback hook hands a sign-in over before it would.
            // A link carries `link` as `/link-social` writes it, so the
            // callback's link branch checks it, and the account create hook
            // holds it back for the app to confirm. It leaves out
            // `encryptedSessionToken`: better-auth doesn't export the key it
            // needs, so the linking gate checks the session instead (#1049).
            const returnPage = appSignInReturnPage(flowId);
            const idTokenNonce = generateIdTokenNonce(provider);
            const { state: providerState, codeVerifier } = await generateState(
              {
                ...ctx,
                body: { callbackURL: returnPage, errorCallbackURL: returnPage, newUserCallbackURL: returnPage },
              },
              {
                idTokenNonce,
                ...(link === undefined ? {} : { link: { userId: link.userId, email: link.email } }),
              },
            );
            authorization = await provider.createAuthorizationURL({
              state: providerState,
              codeVerifier,
              idTokenNonce,
              redirectURI: `${ctx.context.baseURL}${getOAuthCallbackPath(provider)}`,
            });
          } catch (error) {
            // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
            ctx.context.logger.error('Could not start an app sign-in', error);
            if (flowId !== undefined) {
              await store.takeFlow(flowId).catch((cleanup: unknown) => {
                // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
                ctx.context.logger.error('Could not remove the flow of an app sign-in that failed to start', cleanup);
              });
            }

            throw unavailable();
          }

          throw ctx.redirect(authorization.toString());
        },
      ),

      appSignInReturn: createAuthEndpoint(
        APP_SIGN_IN_PATHS.return,
        { method: 'GET', query: looseQuery, metadata: { noStore: true } },
        async (ctx) => {
          const query = ctx.query;
          const flowId = singleValue(query, 'flow');
          const flow =
            flowId === undefined ? null : await createAppSignInStore(ctx.context.internalAdapter).takeFlow(flowId);

          if (flow === null) {
            throw ctx.redirect(errorPage(ctx.context, APP_SIGN_IN_FLOW_INVALID));
          }

          // An error from the provider leg, as the callback appended it.
          const error = firstValue(query, 'error');
          if (error) {
            const description = firstValue(query, 'error_description');

            throw ctx.redirect(
              toApp(flow.returnAddress, {
                error: truncate(error, ERROR_MAX_LENGTH),
                error_description:
                  description === undefined ? undefined : truncate(description, ERROR_DESCRIPTION_MAX_LENGTH),
                state: flow.state,
              }),
            );
          }

          // A sign-in reached this page without the callback handing it over,
          // such as a web sign-in someone pointed here. The flow is used up,
          // and the app never gets a code from this page.
          throw ctx.redirect(
            toApp(flow.returnAddress, {
              error: APP_SIGN_IN_FLOW_INVALID,
              error_description: message(APP_SIGN_IN_FLOW_INVALID),
              state: flow.state,
            }),
          );
        },
      ),

      appSignInToken: createAuthEndpoint(
        APP_SIGN_IN_PATHS.token,
        { method: 'POST', body: looseBody, disableBody: true, metadata: { noStore: true } },
        async (ctx) => {
          const body = (await tokenRequestBody(ctx.request, ctx.body)) ?? {};
          const code = body['code'];
          const verifier = body['code_verifier'];

          // A request that can't be read never reaches the store, so its code
          // stays usable for a proper one.
          if (
            typeof code !== 'string' ||
            code.length > CODE_MAX_LENGTH ||
            typeof verifier !== 'string' ||
            !isCodeVerifier(verifier)
          ) {
            throw new APIError('BAD_REQUEST', {
              code: APP_SIGN_IN_REQUEST_INVALID,
              message: message(APP_SIGN_IN_REQUEST_INVALID),
            });
          }

          // Redeeming uses the code up, whether or not the verifier matches:
          // a weak verifier gets one guess per code. Someone holding a code
          // without its verifier can spend it first, but a custom-scheme
          // redirect reaches one app, so a code someone else holds is one the
          // app never got.
          const issued = await createAppSignInStore(ctx.context.internalAdapter).redeemCode(code);
          const user =
            issued !== null && verifierMatchesChallenge(verifier, issued.codeChallenge)
              ? await ctx.context.internalAdapter.findUserById(issued.userId)
              : null;

          if (user === null) {
            throw new APIError('BAD_REQUEST', {
              code: APP_SIGN_IN_CODE_INVALID,
              message: message(APP_SIGN_IN_CODE_INVALID),
            });
          }

          // A fresh session, recording this request's user agent and address.
          // The admin plugin refuses one for a user banned since the code was
          // issued, with its own 403.
          const session = await ctx.context.internalAdapter.createSession(user.id);
          // The bearer plugin hands the token over as `set-auth-token` too.
          await setSessionCookie(ctx, { session, user });

          return ctx.json({ token: session.token, user: parseUserOutput(ctx.context.options, user) });
        },
      ),

      appSignInLinkTicket: createAuthEndpoint(
        APP_SIGN_IN_PATHS.linkTicket,
        {
          method: 'POST',
          body: looseBody,
          disableBody: true,
          use: [sensitiveSessionMiddleware],
          metadata: { noStore: true },
        },
        async (ctx) => {
          const { session, user } = ctx.context.session;
          const body = linkTicketBodySchema.safeParse(await tokenRequestBody(ctx.request, ctx.body));
          if (!body.success || !isS256Challenge(body.data.code_challenge)) {
            throw new APIError('BAD_REQUEST', {
              code: APP_SIGN_IN_REQUEST_INVALID,
              message: message(APP_SIGN_IN_REQUEST_INVALID),
            });
          }

          const { provider: providerId, code_challenge: codeChallenge } = body.data;

          // Only a registered user may link a sign-in provider, as on
          // `/link-social`: linking never registers an anonymous user (#1049).
          if (isAnonymousUser(user)) {
            throw new APIError('FORBIDDEN', {
              code: PROVIDER_LINK_NEEDS_REGISTRATION,
              message: options.render(NEEDS_REGISTRATION_MESSAGE),
            });
          }

          // A linked provider is a way to sign in as the user from then on,
          // so a link ticket is minted only from a recent sign-in, by the
          // rule `/link-social` follows (#913). The session read is the one
          // this route resolved, bearer credential included.
          if (
            isSessionStale({
              signedInAt: new Date(session.createdAt),
              now: Date.now(),
              freshAgeSeconds: ctx.context.sessionConfig.freshAge,
            })
          ) {
            throw new APIError('FORBIDDEN', {
              code: PROVIDER_LINK_NEEDS_RECENT_SIGN_IN,
              message: options.render(NEEDS_RECENT_SIGN_IN_MESSAGE),
            });
          }

          // A provider whose discovery failed at startup isn't built yet.
          // genericOAuth retries its discovery for a request that names it in
          // the body or the query, but this route reads its own body, so no
          // retry runs here. The link ticket needs only the configured id:
          // `start` names the provider in its query, which retries discovery,
          // and refuses the provider there if it still fails (#1049).
          const provider = await findProvider(ctx.context.socialProviders, providerId);
          const linkedProviderId = provider?.id ?? (configuredProviderIds.has(providerId) ? providerId : undefined);
          if (linkedProviderId === undefined) {
            throw new APIError('NOT_FOUND', { code: PROVIDER_NOT_FOUND, message: message(PROVIDER_NOT_FOUND) });
          }

          let linkTicket: string;
          try {
            linkTicket = await createAppSignInStore(ctx.context.internalAdapter).issueLinkTicket({
              userId: session.userId,
              sessionId: session.id,
              providerId: linkedProviderId,
              codeChallenge,
            });
          } catch (error) {
            // eslint-disable-next-line bge/no-dropped-log-error -- better-auth's logger, not Nest's: betterAuthLogger moves an Error argument into err (#1426)
            ctx.context.logger.error('Could not store the link ticket of an app sign-in', error);
            throw new APIError('SERVICE_UNAVAILABLE', {
              code: APP_SIGN_IN_UNAVAILABLE,
              message: message(APP_SIGN_IN_UNAVAILABLE),
            });
          }

          return ctx.json({ ticket: linkTicket });
        },
      ),

      appSignInLink: createAuthEndpoint(
        APP_SIGN_IN_PATHS.link,
        {
          method: 'POST',
          body: looseBody,
          disableBody: true,
          use: [sensitiveSessionMiddleware],
          metadata: { noStore: true },
        },
        async (ctx) => {
          const { session } = ctx.context.session;
          const body = linkBodySchema.safeParse(await tokenRequestBody(ctx.request, ctx.body));
          if (!body.success || !isCodeVerifier(body.data.code_verifier)) {
            throw new APIError('BAD_REQUEST', {
              code: APP_SIGN_IN_REQUEST_INVALID,
              message: message(APP_SIGN_IN_REQUEST_INVALID),
            });
          }

          const { code, code_verifier: verifier } = body.data;

          // The stable codes are a sign-in's, so a client handles them the
          // same way; the messages speak of a link (#1049).
          const unavailable = (error: unknown, what: string) => {
            ctx.context.logger.error(what, error);
            return new APIError('SERVICE_UNAVAILABLE', {
              code: APP_SIGN_IN_UNAVAILABLE,
              message: options.render('errors.auth.app_sign_in_link_unavailable'),
            });
          };

          // Redeeming uses the link code up, whatever follows, as the token
          // route does a sign-in code. Only the session that minted the link
          // ticket may confirm: the link stood for its authority (#1049).
          let issued: Awaited<ReturnType<AppSignInStore['redeemLinkCode']>>;
          try {
            issued = await createAppSignInStore(ctx.context.internalAdapter).redeemLinkCode(code);
          } catch (error) {
            throw unavailable(error, 'Could not read the link code of an app sign-in');
          }

          if (
            issued === null ||
            !verifierMatchesChallenge(verifier, issued.codeChallenge) ||
            issued.sessionId !== session.id ||
            issued.userId !== session.userId
          ) {
            throw new APIError('BAD_REQUEST', {
              code: APP_SIGN_IN_CODE_INVALID,
              message: options.render('errors.auth.app_sign_in_link_code_invalid'),
            });
          }

          const { account } = issued;
          const linkedToSomeoneElse = () =>
            new APIError('CONFLICT', {
              code: ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER,
              message: message(ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER),
            });
          const writeLink = async (): Promise<void> => {
            // Another user may have linked the identity since the callback
            // checked it.
            const existing = await ctx.context.internalAdapter.findAccountByKey({
              providerId: account.providerId,
              accountId: account.accountId,
            });
            if (existing !== null && existing.userId !== issued.userId) {
              throw linkedToSomeoneElse();
            }

            if (existing === null) {
              // The row starts without the provider's tokens, which a pending
              // link never keeps; the next sign-in through the provider
              // stores them, as better-auth does on every sign-in (#1049).
              const created = await ctx.context.internalAdapter.createAccount({ ...account, userId: issued.userId });
              if (created === null) {
                throw new Error('The account create hook refused the confirmed link');
              }

              return;
            }

            // Already this user's, from an earlier flow: its scopes grow by
            // this flow's, as better-auth's own link branch does, and its
            // tokens stay as the row's own flow left them (#1049).
            // better-auth types the result as never null, but its adapters
            // answer null for a row removed since the read, as when the user
            // unlinked the provider meanwhile: nothing was written, so the
            // link isn't confirmed (#1049).
            const updated: Account | null = await ctx.context.internalAdapter.updateAccount(existing.id, {
              scope: mergeScopes(existing.scope, account.scope?.split(',')) || null,
            });
            if (updated === null) {
              throw new Error('The account was removed before the confirmed link could update it');
            }
          };

          try {
            try {
              await writeLink();
            } catch (error) {
              // The unique key on (provider, account id) settles a race the
              // read can't: another link or a first sign-in wrote the identity
              // between the read and the write. Reading again tells whose it
              // is: the same user's row takes this flow's scopes, as if the
              // read had found it, and another user's is refused (#1049).
              if (!isPrismaUniqueConstraintError(error)) {
                throw error;
              }

              await writeLink();
            }
          } catch (error) {
            if (isAPIError(error)) {
              throw error;
            }

            throw unavailable(error, 'Could not write the confirmed link of an app sign-in');
          }

          return ctx.json({ providerId: account.providerId });
        },
      ),
    },

    hooks: {
      after: [
        {
          matcher: (context) => context.path === CALLBACK_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const cookies = ctx.context.authCookies;

            const target = await handOffAppSignIn({
              oauthState: await getOAuthState(),
              created: ctx.context.newSession,
              callbackLocation: redirectLocation(ctx.context.returned),
              // The headers the callback left. A hook's own headers, and a
              // redirect it throws, are merged into these afterwards.
              responseHeaders: ctx.context.responseHeaders,
              forgetNewSession: () => ctx.context.setNewSession(null),
              holdBackFailed: (await hasRequestState()) && (await holdBack.get()).failed,
              credentialCookies: [
                cookies.sessionToken.name,
                cookies.sessionData.name,
                cookies.dontRememberToken.name,
                cookies.accountData.name,
              ],
              store: createAppSignInStore(ctx.context.internalAdapter),
              deleteSession: (token) => ctx.context.internalAdapter.deleteSession(token),
              logger: ctx.context.logger,
              issuer: options.issuer,
              errorPage: (code) => errorPage(ctx.context, code),
              message,
            });

            if (target === undefined) {
              return;
            }

            for (const [name, value] of Object.entries(NO_STORE_HEADERS)) {
              ctx.setHeader(name, value);
            }

            throw ctx.redirect(target);
          }),
        },
      ],
    },

    // better-auth's own limit for its sign-in routes, which starts with
    // `/sign-in` and so misses these. The link ticket route gets the same
    // (#1049). The return page keeps the default.
    rateLimit: [
      { pathMatcher: (path: string) => path === APP_SIGN_IN_PATHS.start, window: 10, max: 3 },
      { pathMatcher: (path: string) => path === APP_SIGN_IN_PATHS.token, window: 10, max: 3 },
      { pathMatcher: (path: string) => path === APP_SIGN_IN_PATHS.linkTicket, window: 10, max: 3 },
      { pathMatcher: (path: string) => path === APP_SIGN_IN_PATHS.link, window: 10, max: 3 },
    ],
  } satisfies BetterAuthPlugin;
}
