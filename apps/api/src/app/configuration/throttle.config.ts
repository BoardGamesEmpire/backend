import { env } from '@bge/env';
import { registerAs } from '@nestjs/config';
import { seconds } from '@nestjs/throttler';
import Joi from 'joi';

/**
 * Global rate-limit window and ceiling.
 *
 * `ttlMs` is MILLISECONDS, and the name says so on purpose: `@nestjs/throttler`
 * has read `ttl` in milliseconds since v5, and a bare `60` fed to it is a 60ms
 * window rather than the minute it reads as (#293). Nothing converts between
 * units anywhere on this path — the variable, this namespace, and the throttler
 * option are all the same unit, so there is no boundary left for the two
 * readings to disagree across.
 *
 * `seconds(60)` is the library's own helper and evaluates to 60_000. It is
 * spelled that way rather than as a literal because "sixty seconds" is the
 * intent; the value is milliseconds either way.
 *
 * The ceiling is per ROUTE per IP over HTTP, and per gateway handler per user
 * over WebSocket (#510), not a single budget per caller: `ThrottlerGuard`
 * hashes the controller or gateway and the handler name into the storage key,
 * so every endpoint carries its own count. Sizing this as though a page load's
 * worth of calls came out of one bucket over-provisions every endpoint at once.
 *
 * Defaults live here rather than on the Joi schema, matching the convention
 * `@bge/plugin`'s `plugins-root.config.spec.ts` states: defaulting is `@bge/env`'s job, validation
 * is Joi's. Two defaults for one key is how they drift — and Joi's would win
 * silently, since `ConfigModule` writes validated values into `process.env`
 * before these factories ever run.
 */
export default registerAs('throttle', () =>
  env.provideMany<{ limit: number; trustedProxyHops: number; ttlMs: number }>([
    {
      keyTo: 'ttlMs',
      defaultValue: seconds(60),
      mutators: [(value: string) => parseInt(value, 10)],
      key: 'THROTTLE_TTL_MS',
    },
    {
      keyTo: 'limit',
      defaultValue: 20,
      mutators: [(value: string) => parseInt(value, 10)],
      key: 'THROTTLE_LIMIT',
    },
    {
      keyTo: 'trustedProxyHops',
      // Zero means "nothing is in front of this app", which is the only thing
      // the repo can know: no Dockerfile, compose file or chart here describes
      // a topology (#340). A deployment behind proxies declares its own depth,
      // and one that says nothing is limited on the peer address — safe by
      // default rather than bypassable by default.
      defaultValue: 0,
      mutators: [(value: string) => parseInt(value, 10)],
      key: 'THROTTLE_TRUSTED_PROXY_HOPS',
    },
  ]),
);

export const throttleConfigValidationSchema = {
  // `.min(seconds(1))` is the guard that makes the rename safe rather than
  // merely tidy: someone migrating a stale `THROTTLE_TTL=60` onto the new key
  // gets a boot failure naming the unit, instead of the silent 60ms window
  // this issue exists to remove (#293).
  THROTTLE_TTL_MS: Joi.number()
    .integer()
    .min(seconds(1))
    .description('How long, in milliseconds, the window lasts that rate limits count requests in.')
    .meta({ group: 'network' }),
  THROTTLE_LIMIT: Joi.number()
    .integer()
    .min(1)
    .description(
      'How many requests one IP address may make to each route of the API in one window. Over a WebSocket, how many messages of each kind one user may send. A few routes have limits of their own.',
    )
    .meta({ group: 'network' }),
  // Every hop configured here is one `X-Forwarded-For` entry the app agrees to
  // believe, so an over-count reads client-written text as infrastructure and
  // reopens #340. `.min(0)` rather than `.positive()`: zero is the default and
  // means "trust none of it".
  THROTTLE_TRUSTED_PROXY_HOPS: Joi.number()
    .integer()
    .min(0)
    .description(
      "How many reverse proxies sit in front of the api, so that rate limits and sessions see the client's address and not a proxy's. 0 ignores the X-Forwarded-For header. Set the real number: a higher one lets clients make up their address.",
    )
    .meta({ group: 'network' }),
};
