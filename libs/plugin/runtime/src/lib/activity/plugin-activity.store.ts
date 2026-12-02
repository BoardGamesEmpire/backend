import type { PluginActivityCounter, PluginActivityResolution, PluginGrantScope } from '@bge/database';
import { DatabaseService, Prisma, sqlStateOfError } from '@bge/database';
import { Injectable, Logger } from '@nestjs/common';
import type { PluginActivityBucketDelta } from './plugin-activity.accumulator';

/** The most rows one statement carries (#67). A larger batch is written as several, in one transaction. */
const ROWS_PER_STATEMENT = 1_000;

/** SQLSTATE `foreign_key_violation`. */
const FOREIGN_KEY_VIOLATION = '23503';

/** One statement's rows, a parameter array per column. Each array is in the same row order. */
interface BucketColumns {
  /** ISO instants, which carry their zone, so the cast reads them alike in any session time zone. */
  readonly bucketStarts: string[];

  readonly counters: PluginActivityCounter[];

  /** Decimal text, which the `bigint[]` cast reads exactly, whatever the driver would make of a JS bigint. */
  readonly counts: string[];

  readonly durationMsSums: string[];
  readonly errors: string[];

  /** ISO instants, as `bucketStarts`: the install each row's counts came from. */
  readonly installedAts: string[];

  readonly labels: string[];
  readonly pluginIds: string[];
  readonly resolutions: PluginActivityResolution[];
  readonly scopeIds: string[];
  readonly scopeTypes: PluginGrantScope[];
}

/**
 * Writes plugin activity into its buckets (#67): adds each delta's count,
 * errors and duration to the bucket's row, creating the row when it's the
 * bucket's first. The recorder calls it every 15 seconds from the api and the
 * gateway coordinator, often at once and for the same buckets.
 *
 * - **Additive.** One upsert per 1,000 rows adds onto whatever the row
 *   holds, so two processes writing one bucket land their sum.
 * - **Whole or not at all.** Every statement of a batch runs in one
 *   transaction. A batch that rolls back puts nothing in, so the recorder can
 *   put all of it back for the next flush without counting any of it twice.
 *   The one exception is a commit whose acknowledgement is lost with the
 *   connection: the batch landed, the recorder sees a connection failure and
 *   puts it back, and the next flush counts it a second time. That costs at
 *   most one batch, and only when the connection drops at that moment.
 * - **One order.** Deltas for one bucket are merged first: one statement
 *   can't update a row twice. The rows are then sorted by primary key, so
 *   two flushes at once take their row locks in the same order and can't
 *   deadlock on each other.
 * - **Gone targets are left out.** A plugin, household or user can be
 *   deleted while its counts are held in memory, or while the flush runs.
 *   The statement skips its rows rather than failing every other row on the
 *   foreign key, without deadlocking with the delete ({@link upsertStatement}
 *   says how).
 * - **So are uninstalled plugins, and earlier installs.** An uninstall keeps
 *   the plugin's row, so the foreign key alone would let a flush write back
 *   counts that every process still held when an uninstall with `purgeData`
 *   deleted the plugin's buckets. Counts held for a plugin that is
 *   uninstalled when they land are dropped, under a plain uninstall too: a
 *   plugin that isn't installed does nothing more worth counting. A
 *   reinstall reuses the row too, and stamps a new `installedAt`, so counts
 *   of an install other than the plugin's current one are dropped as well:
 *   without that, a reinstall before the next flush would let the flush
 *   write back what the purge deleted.
 *
 * The statement writes `household_id` and `user_id` from the consent unit
 * itself, so a row's foreign key always agrees with its unit (why a bucket
 * names its unit twice: the model's doc in `plugin-activity-bucket.prisma`).
 */
@Injectable()
export class PluginActivityStore {
  private readonly logger = new Logger(PluginActivityStore.name);

  constructor(private readonly db: DatabaseService) {}

  async add(deltas: readonly PluginActivityBucketDelta[]): Promise<void> {
    if (deltas.length === 0) {
      return;
    }

    const rows = mergeByBucket(deltas).sort(byPrimaryKey);
    const statements = chunk(rows, ROWS_PER_STATEMENT).map((part) => upsertStatement(toColumns(part)));

    try {
      await this.write(statements);
    } catch (error) {
      if (!isForeignKeyViolation(error)) {
        throw error;
      }

      // A 23503 means a target vanished past the statement's claim on it
      // (see upsertStatement). Nothing landed. Written again, the check sees
      // it gone and leaves those rows out, so the rest still land (#67).
      try {
        await this.write(statements);
      } catch (retryError) {
        if (!isForeignKeyViolation(retryError)) {
          throw retryError;
        }

        // A second delete raced the second write. Dropped rather than
        // rethrown: the recorder would put the batch back, and it could
        // race again on every flush. Activity counts are history, not
        // state, so losing one flush's worth is the smaller harm (#67).
        this.logger.warn(
          `Dropped ${rows.length} plugin activity bucket row(s): a plugin, household or user they count ` +
            `against was deleted while they were written, twice in a row: ${messageOf(retryError)}`,
        );
      }
    }
  }

  /** Runs the statements as one transaction, so the batch lands whole or not at all. */
  private async write(statements: readonly Prisma.Sql[]): Promise<void> {
    await this.db.$transaction(statements.map((statement) => this.db.$executeRaw(statement)));
  }
}

/**
 * The upsert for one statement's rows (#67).
 *
 * Rows go in as one array per column, unnested, so the statement has the same
 * shape whatever the row count. Each array is cast, so `unnest` pairs the
 * columns with their types whatever the driver sends. `WITH ORDINALITY` and
 * the `ORDER BY` keep the rows in the order they were bound, which is
 * primary key order: Postgres takes each row's lock as it reaches the row,
 * and a plan free to reorder them (a hash join on the EXISTS checks) could
 * otherwise lock them in another order than a concurrent flush.
 *
 * The EXISTS checks leave out a row whose plugin, household or user is
 * gone, and claim the ones that are there `FOR KEY SHARE`: the lock the
 * foreign key check would take, taken before the row is written instead of
 * after. A hard delete of that plugin, household or user waits for this
 * transaction, or this check waits for the delete and then finds the row
 * gone and leaves it out. Without the claim, the statement held a user's
 * bucket rows while its foreign key check waited on the user, and an
 * account deletion, holding the user and waiting on those bucket rows in
 * its cascade, deadlocked with it (#67). It also leaves the foreign key
 * check nothing to find missing; `add` still handles a 23503 in case.
 *
 * The plugin's check also leaves out an uninstalled plugin and a row whose
 * counts came from an install other than the plugin's current one, and
 * claims the plugin `FOR SHARE`, a step up from the key share. An uninstall marks the
 * plugin row uninstalled as its transaction's first write, which a key share
 * doesn't block: a flush whose snapshot predates that commit would see the
 * plugin installed, and its rows would land after the purge in the same
 * transaction had deleted the plugin's buckets. Under the share lock the
 * uninstall waits for a flush that claimed the plugin first, and its purge
 * then deletes what that flush wrote; a flush arriving second waits for the
 * uninstall, then rechecks the plugin's row as committed and leaves its rows
 * out. A reinstall writes the plugin row as well, so it waits the same way,
 * and a flush after it finds a new `installed_at` (#67).
 *
 * Rows of two installs can name one bucket. At most one of them is the
 * plugin's current install, so the check leaves the others out before the
 * upsert, which would refuse to update one row twice.
 */
function upsertStatement(columns: BucketColumns): Prisma.Sql {
  return Prisma.sql`
    INSERT INTO plugin_activity_buckets (
      plugin_id, scope_type, scope_id, household_id, user_id,
      counter, label, resolution, bucket_start, count, errors, duration_ms_sum
    )
    SELECT
      v.plugin_id, v.scope_type, v.scope_id, v.household_id, v.user_id,
      v.counter, v.label, v.resolution, v.bucket_start, v.count, v.errors, v.duration_ms_sum
    FROM (
      SELECT
        d.*,
        CASE WHEN d.scope_type = 'Household' THEN d.scope_id END AS household_id,
        CASE WHEN d.scope_type = 'User' THEN d.scope_id END AS user_id
      FROM unnest(
        ${columns.pluginIds}::text[],
        ${columns.scopeTypes}::"PluginGrantScope"[],
        ${columns.scopeIds}::text[],
        ${columns.counters}::"PluginActivityCounter"[],
        ${columns.labels}::text[],
        ${columns.resolutions}::"PluginActivityResolution"[],
        ${columns.bucketStarts}::timestamptz[],
        ${columns.counts}::bigint[],
        ${columns.errors}::bigint[],
        ${columns.durationMsSums}::bigint[],
        ${columns.installedAts}::timestamptz[]
      ) WITH ORDINALITY AS d (
        plugin_id, scope_type, scope_id, counter, label,
        resolution, bucket_start, count, errors, duration_ms_sum, installed_at, ordinal
      )
    ) AS v
    WHERE EXISTS (
        SELECT 1 FROM plugins p
        WHERE p.id = v.plugin_id AND p.uninstalled_at IS NULL AND p.installed_at = v.installed_at
        FOR SHARE
      )
      AND (v.household_id IS NULL OR EXISTS (SELECT 1 FROM households h WHERE h.id = v.household_id FOR KEY SHARE))
      AND (v.user_id IS NULL OR EXISTS (SELECT 1 FROM users u WHERE u.id = v.user_id FOR KEY SHARE))
    ORDER BY v.ordinal
    ON CONFLICT (plugin_id, scope_type, scope_id, counter, label, resolution, bucket_start) DO UPDATE
    SET count = plugin_activity_buckets.count + EXCLUDED.count,
        errors = plugin_activity_buckets.errors + EXCLUDED.errors,
        duration_ms_sum = plugin_activity_buckets.duration_ms_sum + EXCLUDED.duration_ms_sum
  `;
}

/** The bucket's primary key, in column order, with the bucket start as an ISO instant (which sorts in time order). */
function primaryKeyOf(delta: PluginActivityBucketDelta): readonly string[] {
  return [
    delta.pluginId,
    delta.scopeType,
    delta.scopeId,
    delta.counter,
    delta.label,
    delta.resolution,
    delta.bucketStart.toISOString(),
  ];
}

/** One delta per bucket and install, adding up any that name the same pair. */
function mergeByBucket(deltas: readonly PluginActivityBucketDelta[]): PluginActivityBucketDelta[] {
  const merged = new Map<string, PluginActivityBucketDelta>();

  for (const delta of deltas) {
    const id = JSON.stringify(sortKeyOf(delta));
    const held = merged.get(id);

    merged.set(
      id,
      held === undefined
        ? delta
        : {
            ...held,
            count: held.count + delta.count,
            errors: held.errors + delta.errors,
            durationMsSum: held.durationMsSum + delta.durationMsSum,
          },
    );
  }

  return [...merged.values()];
}

/** The primary key, then the install, which only orders two installs' rows for one bucket. */
function sortKeyOf(delta: PluginActivityBucketDelta): readonly string[] {
  return [...primaryKeyOf(delta), delta.installedAt.toISOString()];
}

/** Orders deltas by primary key, column by column, the same way in every process. */
function byPrimaryKey(left: PluginActivityBucketDelta, right: PluginActivityBucketDelta): number {
  const leftKey = sortKeyOf(left);
  const rightKey = sortKeyOf(right);

  for (const [index, part] of leftKey.entries()) {
    const other = rightKey[index] ?? '';

    if (part !== other) {
      return part < other ? -1 : 1;
    }
  }

  return 0;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const parts: T[][] = [];

  for (let start = 0; start < items.length; start += size) {
    parts.push(items.slice(start, start + size));
  }

  return parts;
}

function toColumns(rows: readonly PluginActivityBucketDelta[]): BucketColumns {
  return {
    pluginIds: rows.map((row) => row.pluginId),
    scopeTypes: rows.map((row) => row.scopeType),
    scopeIds: rows.map((row) => row.scopeId),
    counters: rows.map((row) => row.counter),
    labels: rows.map((row) => row.label),
    resolutions: rows.map((row) => row.resolution),
    bucketStarts: rows.map((row) => row.bucketStart.toISOString()),
    counts: rows.map((row) => row.count.toString()),
    errors: rows.map((row) => row.errors.toString()),
    durationMsSums: rows.map((row) => row.durationMsSum.toString()),
    installedAts: rows.map((row) => row.installedAt.toISOString()),
  };
}

/**
 * Whether a write failed on a foreign key: SQLSTATE 23503, which Prisma puts
 * under `meta.driverAdapterError` for a raw statement (P2010). Where it sits is
 * pinned against Postgres in `apps/api-e2e/src/plugin/plugin-activity-store.spec.ts`.
 */
function isForeignKeyViolation(error: unknown): boolean {
  return sqlStateOfError(error) === FOREIGN_KEY_VIOLATION;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
