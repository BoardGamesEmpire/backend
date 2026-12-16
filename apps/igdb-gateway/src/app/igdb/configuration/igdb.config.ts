import { env } from '@bge/env';
import { DEFAULT_FETCH_GAMES_MAX_IDS, IGDB_MAX_ROWS_PER_QUERY, TWITCH_TOKEN_URL } from '@bge/gateway-driver-igdb';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';

export interface IGDBConfig {
  clientId: string;
  clientSecret: string;

  /** The most distinct external IDs one FetchGames call takes (#928). */
  fetchGamesMaxIds: number;

  /**
   * Where the client-credentials token comes from. Twitch's endpoint unless
   * overridden, which the e2e suite does so the gateway can boot without
   * calling Twitch.
   */
  tokenUrl: string;
}

export default registerAs('igdb', () =>
  env.provideMany<IGDBConfig>([
    {
      key: 'IGDB_CLIENT_ID',
      keyTo: 'clientId',
    },
    {
      key: 'IGDB_CLIENT_SECRET',
      keyTo: 'clientSecret',
    },
    {
      key: 'IGDB_TOKEN_URL',
      keyTo: 'tokenUrl',
      defaultValue: TWITCH_TOKEN_URL,
    },
    {
      key: 'IGDB_FETCH_GAMES_MAX_IDS',
      keyTo: 'fetchGamesMaxIds',
      defaultValue: DEFAULT_FETCH_GAMES_MAX_IDS,
      // As the schema reads it: parseInt would read `5e1` as 5, not 50.
      mutators: Number,
    },
  ]),
);

/** The hosts a plain-http token URL may name. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export const igdbConfigValidationSchema = {
  IGDB_CLIENT_ID: Joi.string().required(),
  IGDB_CLIENT_SECRET: Joi.string().required(),

  // The client secret travels in the token request's query string, so plain
  // http is allowed only to this machine, where the e2e suite's endpoint runs.
  IGDB_TOKEN_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .custom((value: string, helpers) => {
      const url = new URL(value);

      return url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)
        ? helpers.message({ custom: '{{#label}} must use https unless it points at this machine' })
        : value;
    }),

  // Defaulted only by the config above, as the gateway's address is: a default
  // here would be copied into the environment first and win (#626). An empty
  // value passes, since `@bge/env` reads it as unset, as Compose passes it.
  IGDB_FETCH_GAMES_MAX_IDS: Joi.number().integer().min(1).max(IGDB_MAX_ROWS_PER_QUERY).allow(''),
};
