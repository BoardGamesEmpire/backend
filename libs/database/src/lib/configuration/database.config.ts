import { env, isTrue } from '@bge/env';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';

export interface DatabaseConfig {
  logQueries: boolean;

  /**
   * The migration credential (#445), read only by the bootstrap: what `prisma
   * migrate deploy` connects with when the migrations have a database role of
   * their own. Empty when unset, and the migrations then use {@link url}.
   */
  migrationUrl: string;

  url: string;
}

// TODO: support building the database URL from individual components if DATABASE_URL is not provided
export const databaseConfig = registerAs('database', () =>
  env.provideMany<DatabaseConfig>([
    {
      keyTo: 'url',
      defaultValue: '',
      key: 'DATABASE_URL',
      allowEmptyString: true,
    },
    {
      keyTo: 'migrationUrl',
      defaultValue: '',
      key: 'DATABASE_MIGRATION_URL',
      allowEmptyString: true,
    },
    {
      keyTo: 'logQueries',
      mutators: isTrue,
      defaultValue: false,
      key: 'DATABASE_LOG_QUERIES',
    },
  ]),
);

export const databaseConfigValidationSchema = {
  DATABASE_URL: Joi.string()
    .required()
    .description(
      'The URL of the Postgres database, including the user name and password to connect with. Give every process role the same database, and use its public schema. A connection pooler in between must use session or transaction pooling.',
    )
    .meta({ group: 'database', secret: true }),
  // No default: Nest writes Joi defaults into the environment, and an unset
  // migration credential must stay unset for the Prisma CLI too.
  DATABASE_MIGRATION_URL: Joi.string()
    .allow('')
    .optional()
    .description(
      'The URL the api applies migrations with, when they have a database role of their own. Left unset, they use DATABASE_URL. It must connect directly or through session pooling, so set it when DATABASE_URL goes through transaction pooling.',
    )
    .meta({ group: 'database', secret: true }),
  DATABASE_LOG_QUERIES: Joi.bool()
    .optional()
    .default(false)
    .description(
      'Whether to write the text and duration of each database query to the server log. The values a query is given are never written.',
    )
    .meta({ group: 'database' }),
};
