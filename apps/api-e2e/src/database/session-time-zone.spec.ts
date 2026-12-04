import type { BootstrapLogger } from '@bge/bootstrap';
import { createPrismaCliMigrator } from '@bge/bootstrap';
import type { PrismaClient } from '@bge/database';
import { MIGRATION_NAMES } from '@bge/database';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { Client } from 'pg';
import type { PgBouncer } from '../support/pgbouncer';
import { startPgBouncer } from '../support/pgbouncer';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase, requireDatabaseUrl } from '../support/test-db';

/**
 * Every pool's database session runs in UTC, on a database whose own default
 * is not UTC (#1442).
 *
 * `@prisma/adapter-pg` sends a timestamp as its UTC wall-clock with no offset,
 * and Postgres reads an offset-less literal in the database session's zone. On
 * a database session in another zone each stored time is shifted by that
 * zone's offset: on 2026-11-20 Los Angeles is UTC-8, so 28,800,000 ms.
 * `created_at` takes the same path as `expires_at`, since Prisma stamps
 * `@default(now())` in Node and sends it as the same kind of literal.
 *
 * The pin travels as a startup option, which PgBouncer applies per client.
 * Behind one server connection in transaction pooling, a pinned client and an
 * unpinned one take turns on the same backend, so the pooled case shows the
 * pooler handing each of them its own zone.
 *
 * DB-only, like `bootstrap-sequence.spec.ts`: a database of its own, created in
 * the harness's Postgres with `America/Los_Angeles` as its default zone,
 * migrated with the Prisma CLI, and dropped at the end.
 */

/** apps/api-e2e/src/database → workspace root; where prisma.config.ts is. */
const WORKSPACE_ROOT = path.join(__dirname, '..', '..', '..', '..');
const DATABASE = 'bge_time_zone_e2e';
const DATABASE_TIME_ZONE = 'America/Los_Angeles';

/** The instant #1442 reported. */
const INSTANT = new Date('2026-11-20T18:12:28.366Z');

const silent: BootstrapLogger = { log: () => undefined, warn: () => undefined };

/** The one value of a single-row, single-column answer, such as a `SHOW`. */
function onlyValue(rows: readonly Record<string, unknown>[]): unknown {
  expect(rows).toHaveLength(1);
  const values = Object.values(rows[0]);
  expect(values).toHaveLength(1);
  return values[0];
}

/** A verification written at {@link INSTANT}, with the clock read just before and just after the write. */
interface InstantWrite {
  after: number;
  before: number;
  id: string;
}

/** Writes a verification at {@link INSTANT}, noting the clock around the write for `created_at`. */
async function writeAtInstant(client: PrismaClient): Promise<InstantWrite> {
  const before = Date.now();
  const { id } = await client.verification.create({
    data: { identifier: `time-zone-${randomUUID()}`, value: randomUUID(), expiresAt: INSTANT },
  });
  const after = Date.now();

  return { after, before, id };
}

/** The row's stored instants as epoch milliseconds, read by Postgres, so no client converts them back. */
async function storedInstants(client: PrismaClient, id: string): Promise<{ created: number; expires: number }> {
  const rows = await client.$queryRaw<{ created: bigint; expires: bigint }[]>`
    SELECT (extract(epoch from expires_at) * 1000)::bigint AS expires,
           (extract(epoch from created_at) * 1000)::bigint AS created
    FROM verifications WHERE id = ${id}`;
  expect(rows).toHaveLength(1);

  return { created: Number(rows[0].created), expires: Number(rows[0].expires) };
}

/** The write landed at {@link INSTANT}, and `created_at` inside the clock readings around it. */
async function expectWrittenAtInstant(client: PrismaClient, write: InstantWrite): Promise<void> {
  const stored = await storedInstants(client, write.id);

  // One assertion, so a failing run reports both values.
  expect({
    createdWithinWrite: stored.created >= write.before && stored.created <= write.after,
    expiresAtInstant: stored.expires === INSTANT.getTime(),
    stored,
  }).toEqual({ createdWithinWrite: true, expiresAtInstant: true, stored });
}

describe('the database session time zone (#1442)', () => {
  let admin: Client;
  let pooler: PgBouncer;
  let direct: string;
  let pooled: string;
  /** Pinned, straight to Postgres. */
  let directDatabase: TestDatabase;
  /** Pinned, through the pooler. */
  let pooledDatabase: TestDatabase;
  /** Pinned, on a URL that carries an `options` of its own. */
  let optionsDatabase: TestDatabase | undefined;
  /** Plain `pg` clients with no pin: they show the database's own zone. */
  const unpinned: Client[] = [];

  async function unpinnedClient(connectionString: string): Promise<Client> {
    const client = new Client({ connectionString });
    unpinned.push(client);
    await client.connect();
    return client;
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: requireDatabaseUrl() });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS "${DATABASE}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${DATABASE}"`);
    await admin.query(`ALTER DATABASE "${DATABASE}" SET timezone = '${DATABASE_TIME_ZONE}'`);

    const url = new URL(requireDatabaseUrl());
    url.pathname = `/${DATABASE}`;
    direct = url.toString();
    await createPrismaCliMigrator({ migrationUrl: direct, logger: silent, projectRoot: WORKSPACE_ROOT }).apply(
      MIGRATION_NAMES,
    );

    directDatabase = createTestDatabase(direct);
    // One server connection, so the pinned and unpinned clients share it.
    pooler = await startPgBouncer({ databaseUrl: requireDatabaseUrl(), serverConnections: 1 });
    pooled = pooler.pooled(direct);
    pooledDatabase = createTestDatabase(pooled);
  });

  afterAll(async () => {
    for (const client of unpinned) {
      await client.end().catch(() => undefined);
    }

    await optionsDatabase?.close();
    await pooledDatabase?.close();
    await directDatabase?.close();
    await pooler?.stop();
    await admin.query(`DROP DATABASE IF EXISTS "${DATABASE}" WITH (FORCE)`);
    await admin.end();
  });

  it('the database default is not UTC, so the cases below can fail', async () => {
    const client = await unpinnedClient(direct);

    expect(onlyValue((await client.query('SHOW TimeZone')).rows)).toBe(DATABASE_TIME_ZONE);
  });

  it('a direct client runs in UTC', async () => {
    const zone = onlyValue(await directDatabase.client.$queryRaw<Record<string, unknown>[]>`SHOW TimeZone`);

    expect(zone).toBe('UTC');
  });

  it('a time written through Prisma lands at that instant, directly', async () => {
    const client = directDatabase.client;

    await expectWrittenAtInstant(client, await writeAtInstant(client));
  });

  it('the same through PgBouncer, while an unpinned client shares the server connection', async () => {
    const client = pooledDatabase.client;
    const neighbour = await unpinnedClient(pooled);

    // Each statement runs on its own, never in an open transaction: the one
    // server connection would otherwise stay with the neighbour and the
    // pinned client would wait for it.
    const neighbourPid = onlyValue((await neighbour.query('SELECT pg_backend_pid()')).rows);
    const first = await writeAtInstant(client);
    await neighbour.query('SELECT 1');
    const pinnedPid = onlyValue(await client.$queryRaw<Record<string, unknown>[]>`SELECT pg_backend_pid()`);
    const second = await writeAtInstant(client);

    // Same backend, so the zones below differ because the pooler sets them per client.
    expect(pinnedPid).toBe(neighbourPid);

    await expectWrittenAtInstant(client, first);
    await expectWrittenAtInstant(client, second);
    // The backend the pinned client used is still in its database's zone for
    // the neighbour: the pooler sets the zone per client rather than once.
    expect(onlyValue((await neighbour.query('SHOW TimeZone')).rows)).toBe(DATABASE_TIME_ZONE);
  });

  it('a URL that carries its own options keeps them, and still runs in UTC', async () => {
    const url = new URL(direct);
    url.searchParams.set('options', '-c statement_timeout=4321');
    optionsDatabase = createTestDatabase(url.toString());
    const client = optionsDatabase.client;

    expect(onlyValue(await client.$queryRaw<Record<string, unknown>[]>`SHOW statement_timeout`)).toBe('4321ms');
    expect(onlyValue(await client.$queryRaw<Record<string, unknown>[]>`SHOW TimeZone`)).toBe('UTC');
  });
});
