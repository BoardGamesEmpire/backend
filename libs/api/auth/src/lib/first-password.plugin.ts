import { BASE_ERROR_CODES, APIError as CoreAPIError } from '@better-auth/core/error';
import { isPrismaUniqueConstraintError } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware, setPassword } from 'better-auth/api';
import type { BetterAuthPlugin } from 'better-auth/types';
import * as z from 'zod';
import { isAnonymousUser } from './provider-link-registration';
import { isSessionStale } from './session-freshness';
import { passwordSignInTakes } from './working-sign-in-method';

/** The route, as better-auth names its endpoint paths: under `/api/auth`, beside `/change-password`. */
export const SET_PASSWORD_PATH = '/set-password';

/** Why a first password was refused before better-auth saw it, each with its message's catalog key. */
const REFUSALS = {
  PASSWORD_SIGN_IN_DISABLED: 'errors.auth.password_sign_in_disabled',
  PASSWORD_NEEDS_REGISTRATION: 'errors.auth.password_needs_registration',
  PASSWORD_NEEDS_USABLE_EMAIL: 'errors.auth.password_needs_usable_email',
  PASSWORD_NEEDS_RECENT_SIGN_IN: 'errors.auth.password_needs_recent_sign_in',
  PASSWORD_NEEDS_OWNER: 'errors.auth.password_needs_owner',
} as const satisfies Record<string, I18nPath>;

export interface FirstPasswordOptions {
  /** Whether the user has a sign-in method that works on this server, so they could sign in again. */
  readonly hasWorkingSignInMethod: (user: { readonly email: string; readonly id: string }) => Promise<boolean>;

  /** Whether password sign-in is on (`USE_EMAIL_PASSWORD_AUTH`). */
  readonly passwordSignIn: boolean;

  /** Renders a key from the message catalog, in the fallback locale. */
  readonly render: (key: I18nPath) => string;
}

/**
 * Lets a signed-in user who has no password add one, at
 * `POST /api/auth/set-password` (#1020). Someone who registered through a
 * sign-in provider can then still sign in once the operator removes it. It
 * sends no mail and ends no session.
 *
 * better-auth has the operation but serves no route for it, and checks only
 * that there is a session. A password is a way to sign in as the user from
 * then on, so this route also asks for a registered user and a recent sign-in,
 * as linking a provider does (#913, #1049). It refuses an email address that
 * password sign-in wouldn't take. The rest is better-auth's: the
 * password rules, the hashing, and refusing a user who already has one, for
 * whom `/change-password` asks for the current password.
 */
export function firstPassword(options: FirstPasswordOptions) {
  const refusal = (code: keyof typeof REFUSALS) =>
    new APIError('FORBIDDEN', { code, message: options.render(REFUSALS[code]) });

  return {
    id: 'first-password',
    endpoints: {
      setFirstPassword: createAuthEndpoint(
        SET_PASSWORD_PATH,
        {
          method: 'POST',
          body: z.object({ newPassword: z.string().meta({ description: 'The password to add' }) }),
          use: [sensitiveSessionMiddleware],
          metadata: {
            openapi: {
              description:
                'Add a password to the signed-in user, who must not have one yet and must have signed in within the last day',
              responses: {
                '200': {
                  description: 'The password was added',
                  content: {
                    'application/json': {
                      schema: { type: 'object', properties: { status: { type: 'boolean' } }, required: ['status'] },
                    },
                  },
                },
              },
            },
          },
        },
        async (ctx) => {
          const { session, user } = ctx.context.session;

          if (!options.passwordSignIn) {
            throw refusal('PASSWORD_SIGN_IN_DISABLED');
          }

          if (isAnonymousUser(user)) {
            throw refusal('PASSWORD_NEEDS_REGISTRATION');
          }

          // Before the session's age: signing in again wouldn't help.
          if (!passwordSignInTakes(user.email)) {
            throw refusal('PASSWORD_NEEDS_USABLE_EMAIL');
          }

          if (
            isSessionStale({
              signedInAt: new Date(session.createdAt),
              now: Date.now(),
              freshAgeSeconds: ctx.context.sessionConfig.freshAge,
            })
          ) {
            // Someone with no way to sign in again would lock themselves out
            // by trying, so they are told to stay signed in.
            throw refusal(
              (await options.hasWorkingSignInMethod(user)) ? 'PASSWORD_NEEDS_RECENT_SIGN_IN' : 'PASSWORD_NEEDS_OWNER',
            );
          }

          try {
            // `ctx` also says how this route's own caller wants its answer,
            // which would wrap the nested call's, so those are turned off.
            return ctx.json(
              await setPassword({
                ...ctx,
                body: ctx.body,
                asResponse: false,
                returnHeaders: false,
                returnStatus: false,
              }),
            );
          } catch (error) {
            // Two requests at once both find no password, and the second to
            // write meets the unique index on `accounts`.
            if (isPrismaUniqueConstraintError(error)) {
              throw CoreAPIError.from('BAD_REQUEST', BASE_ERROR_CODES.PASSWORD_ALREADY_SET);
            }

            throw error;
          }
        },
      ),
    },
    // As better-auth limits `/change-password`: each call hashes a password.
    rateLimit: [{ pathMatcher: (path) => path === SET_PASSWORD_PATH, window: 10, max: 3 }],
  } satisfies BetterAuthPlugin;
}
