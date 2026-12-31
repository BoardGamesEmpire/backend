import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { readShippedSource } from './shipped-sql';
import { requireDatabaseUrl } from './test-db';

const MIGRATIONS = resolve(__dirname, '../../../../prisma/migrations');

/** A database of its own, for a spec about what one migration does to rows. */
export interface MigrationDatabase {
  /** The `value` column of each row the query answers. */
  column(sql: string): Promise<unknown[]>;

  readonly db: Client;

  /** Closes the connections and drops the database. */
  drop(): Promise<void>;

  /** Applies the migration under test. */
  migrate(): Promise<void>;
}

/**
 * Builds the database `name`, migrated as far as the migration before
 * `migration`. The harness database is already past every migration, so a spec
 * about the rows one finds needs a database that has not run it yet.
 */
export async function createMigrationDatabase(name: string, migration: string): Promise<MigrationDatabase> {
  const admin = new Client({ connectionString: requireDatabaseUrl() });
  await admin.connect();

  const url = new URL(requireDatabaseUrl());
  url.pathname = `/${name}`;
  const db = new Client({ connectionString: url.toString() });

  const apply = async (each: string) => {
    await db.query(readShippedSource(`prisma/migrations/${each}/migration.sql`));
  };

  const drop = async () => {
    try {
      await db.end();
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  };

  const earlier = readdirSync(MIGRATIONS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name < migration)
    .map((entry) => entry.name)
    .sort();

  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${name}"`);
    await db.connect();

    for (const each of earlier) {
      await apply(each);
    }
  } catch (error) {
    await drop();
    throw error;
  }

  return {
    db,
    column: async (sql) => (await db.query<{ value: unknown }>(sql)).rows.map(({ value }) => value),
    drop,
    migrate: () => apply(migration),
  };
}
