import { env, isTrue, splitTrimFilter } from '@bge/env';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';
import type { OidcProviderConfig } from './oidc-providers';
import { readOidcProviders } from './oidc-providers';

/** Both spellings of this machine, since a browser sends whichever one it was given. */
const LOCAL_ORIGINS = 'http://localhost:{PORT},http://127.0.0.1:{PORT}';

export interface AuthConfig {
  disableOriginCheck: boolean;
  oidcProviders: readonly OidcProviderConfig[];
  secret: string;
  trustedOrigins: string[];
  url: string;
  useEmailPasswordAuth: boolean;
}

export default registerAs('auth', (): AuthConfig => {
  const config = env.provideMany<Omit<AuthConfig, 'oidcProviders'>>([
    {
      keyTo: 'secret',
      key: 'BETTER_AUTH_SECRET',
      defaultsFor: {
        development: 'development-secret',
        test: 'test-secret',
      },
    },
    {
      keyTo: 'url',
      key: 'BETTER_AUTH_URL',
      // Sign-in fails at an address clients don't reach, so a server reachable
      // from outside names its own.
      defaultsFor: {
        development: 'http://localhost',
        test: 'http://localhost',
      },
    },
    {
      keyTo: 'trustedOrigins',
      key: 'TRUSTED_ORIGINS',
      // `BETTER_AUTH_URL`'s origin is always trusted, so a server reachable from
      // outside needs no more than that. Trusting localhost there would trust
      // whatever page a visitor's own machine serves, and leave only the
      // cookie's `SameSite` between it and their account (#1507).
      // The api's port replaces `{PORT}`.
      defaultsFor: {
        development: LOCAL_ORIGINS,
        test: LOCAL_ORIGINS,
      },
      defaultValue: '',
      mutators: splitTrimFilter,
    },
    {
      keyTo: 'disableOriginCheck',
      key: 'DISABLE_ORIGIN_CHECK',
      defaultValue: false,
      mutators: [isTrue, (value: boolean) => (env.isProduction ? false : value)],
    },
    {
      keyTo: 'useEmailPasswordAuth',
      key: 'USE_EMAIL_PASSWORD_AUTH',
      defaultValue: true,
      mutators: isTrue,
    },
  ]);

  // The providers' variables depend on the ids listed, so they are read
  // beside the fixed ones rather than through `provideMany`'s list (#912).
  return { ...config, oidcProviders: readOidcProviders() };
});

/**
 * For the api's root schema: the auth module loads this config with
 * `forFeature`, which validates nothing. The secret and the URL are not
 * required here, because the config above defaults them in development and
 * test, and Joi runs first: a required variable would stop a development boot
 * that has no `.env`. Where the config has no default, it refuses to start
 * without them. The rules still reject a value that is set but malformed.
 * Each accepts `''`, which `@bge/env` reads as unset.
 */
export const authConfigValidationSchema = {
  BETTER_AUTH_SECRET: Joi.string()
    .min(10)
    .allow('')
    .description(
      'What the api signs sign-in sessions with. Use a random string of 32 characters or more: a shorter one works, with a warning in the server log.',
    )
    .meta({ group: 'sign-in', secret: true }),
  BETTER_AUTH_URL: Joi.string()
    .uri()
    .allow('')
    .description(
      'The URL clients reach the api at, without a trailing slash. Web pages on its origin may use the api, and sign-in providers send people back to it. Under Compose, set BGE_PUBLIC_URL instead.',
    )
    .meta({ group: 'sign-in' }),
  OIDC_PROVIDERS: Joi.string()
    .optional()
    .allow('')
    .description(
      "The sign-in providers registered users can sign in through, as comma-separated ids of your choice. An id holds lowercase letters, digits and hyphens, and is part of the names of that provider's own variables. Left unset, there are none.",
    )
    .meta({ group: 'sign-in' }),
  TRUSTED_ORIGINS: Joi.string()
    .optional()
    .allow('')
    .description(
      "More origins whose web pages may sign in and use the api, separated by commas. The origin of BETTER_AUTH_URL never needs listing. The api also answers at the host names listed here, and {PORT} at the end of an origin stands for the api's port.",
    )
    .meta({ group: 'sign-in' }),
  DISABLE_ORIGIN_CHECK: Joi.boolean()
    .optional()
    .allow('')
    .description(
      'Whether to turn off the check that sign-in requests come from a trusted origin. It is for development only: production ignores it.',
    )
    .meta({ group: 'sign-in' }),
  USE_EMAIL_PASSWORD_AUTH: Joi.boolean()
    .optional()
    .allow('')
    .description('Whether people can sign up and sign in with an email address and a password.')
    .meta({ group: 'sign-in' }),
};
