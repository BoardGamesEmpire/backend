import { env, isTrue } from '@bge/env';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';
import type { BgeRedisConnectionConfig } from './redis-connection.config';

/** What each Redis connection is for, as the environment variable list words it (#2092). */
export const REDIS_PURPOSES = {
  REDIS_: 'the cache and sign-in sessions',
  REDIS_BULLMQ_: 'the job queues',
  REDIS_WEBSOCKET_: 'live updates',
} as const;

/**
 * Options for {@link makeRedisConfig}.
 *
 * A single deployment runs several logical Redis connections (cache, queue,
 * websocket) that are structurally identical — they differ only in the
 * `ConfigService` namespace they register under, the environment-variable
 * prefix they read from, and the default logical database index.
 */
export interface MakeRedisConfigOptions {
  /**
   * Default logical database index used when `${envPrefix}DATABASE` is unset.
   * Defaults to `0`.
   */
  database?: number;

  /**
   * Environment-variable prefix for this connection. The full set of keys is
   * derived from it (`${prefix}HOST`, `${prefix}PORT`, `${prefix}DATABASE`, …).
   */
  envPrefix: keyof typeof REDIS_PURPOSES;

  /**
   * `ConfigService` namespace the connection registers under, e.g.
   * `'redis.cache'`, `'redis.queue'`, `'redis.websocket'`.
   */
  namespace: string;
}

/**
 * Builds a namespaced Redis connection config + its Joi validation schema from
 * a single (namespace, envPrefix, database) triple.
 *
 * Collapses the ~10 near-identical per-app `redis*.config.ts` files that
 * previously hand-rolled the same env mapping, transform, and validation
 * schema. The produced connection object matches {@link BgeRedisConnectionConfig}
 * so it can drive both a Keyv-backed cache store and a raw ioredis/iovalkey
 * client.
 *
 * @example
 * ```typescript
 * const { config, validationSchema } = makeRedisConfig({
 *   namespace: 'redis.cache',
 *   envPrefix: 'REDIS_',
 *   database: 0,
 * });
 * export default config;
 * export const redisConfigValidationSchema = validationSchema;
 * ```
 */
export function makeRedisConfig({ namespace, envPrefix, database = 0 }: MakeRedisConfigOptions) {
  const key = (suffix: string) => `${envPrefix}${suffix}`;

  const config = registerAs(namespace, () =>
    env.provideMany<BgeRedisConnectionConfig>(
      [
        { keyTo: 'host', key: key('HOST'), defaultValue: 'localhost' },
        { keyTo: 'port', key: key('PORT'), defaultValue: 6379, mutators: parseInt },
        { keyTo: 'database', key: key('DATABASE'), defaultValue: database, mutators: parseInt },
        { keyTo: 'username', key: key('USERNAME'), defaultValue: '', allowEmptyString: true },
        { keyTo: 'password', key: key('PASSWORD'), defaultValue: '', allowEmptyString: true },
        { keyTo: 'tlsEnabled', key: key('TLS_ENABLED'), defaultValue: false, mutators: isTrue },
        {
          keyTo: 'rejectUnauthorized',
          key: key('REJECT_UNAUTHORIZED'),
          defaultValue: true,
          mutators: isTrue,
        },
        { keyTo: 'ca', key: key('TLS_CA'), defaultValue: '', allowEmptyString: true },
        { keyTo: 'key', key: key('TLS_KEY'), defaultValue: '', allowEmptyString: true },
        { keyTo: 'cert', key: key('TLS_CERT'), defaultValue: '', allowEmptyString: true },
      ],
      (config) =>
        ({
          username: config.username,
          password: config.password || undefined,
          database: config.database || undefined,
          socket: {
            host: config.host,
            port: config.port,
            tls: config.tlsEnabled,
            ca: config.tlsEnabled ? config.ca : undefined,
            key: config.tlsEnabled ? config.key : undefined,
            cert: config.tlsEnabled ? config.cert : undefined,
            rejectUnauthorized: config.tlsEnabled ? config.rejectUnauthorized : undefined,
          },
        }) satisfies BgeRedisConnectionConfig,
    ),
  );

  const purpose = REDIS_PURPOSES[envPrefix];
  const meta = { group: 'redis' };

  const validationSchema: Record<string, Joi.Schema> = {
    [key('HOST')]: Joi.string()
      .default('localhost')
      .description(
        `The host of the Redis server for ${purpose}. Every process role must use the same server and database.`,
      )
      .meta(meta),
    [key('PORT')]: Joi.number().default(6379).description(`The port of the Redis server for ${purpose}.`).meta(meta),
    [key('DATABASE')]: Joi.number()
      .default(database)
      .description(
        `The number of the Redis database for ${purpose}. Give the cache, the job queues and live updates a database each when they share a server.`,
      )
      .meta(meta),
    [key('USERNAME')]: Joi.string()
      .optional()
      .allow('')
      .default('')
      .description(`The user name to connect to the Redis server for ${purpose} with, if it needs one.`)
      .meta(meta),
    [key('PASSWORD')]: Joi.string()
      .optional()
      .allow('')
      .default('')
      .description(`The password to connect to the Redis server for ${purpose} with, if it needs one.`)
      .meta({ ...meta, secret: true }),
    [key('TLS_ENABLED')]: Joi.boolean()
      .default(false)
      .description(
        `Whether to connect to the Redis server for ${purpose} over TLS. The connection's other TLS variables do nothing without it.`,
      )
      .meta(meta),
    [key('REJECT_UNAUTHORIZED')]: Joi.boolean()
      .default(true)
      .description(
        `Whether to refuse the Redis server for ${purpose} when its TLS certificate can't be verified. Turn it off only on a network you trust.`,
      )
      .meta(meta),
    [key('TLS_CA')]: Joi.string()
      .optional()
      .allow('')
      .default('')
      .description(
        `The certificate authority to verify the Redis server for ${purpose} against, as PEM text and not a path. Left unset, the public authorities Node.js trusts are used.`,
      )
      .meta(meta),
    [key('TLS_KEY')]: Joi.string()
      .optional()
      .allow('')
      .default('')
      .description(
        `The private key of the client certificate in ${key('TLS_CERT')}, for the Redis server for ${purpose}, as PEM text and not a path.`,
      )
      .meta({ ...meta, secret: true }),
    [key('TLS_CERT')]: Joi.string()
      .optional()
      .allow('')
      .default('')
      .description(
        `The client certificate to present to the Redis server for ${purpose}, if it asks for one, as PEM text and not a path.`,
      )
      .meta(meta),
  };

  return { config, validationSchema };
}
