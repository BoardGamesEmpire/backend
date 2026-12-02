import type { Plugin } from '@bge/database';
import { PluginActivityCounter, PluginActivityResolution, PluginGrantScope } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import { requireBaseUrl } from '../support/e2e-env';
import { expectLockWaiter, withBarrier } from '../support/lock-barrier';
import { readShippedSql } from '../support/shipped-sql';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { UNINSTALL_CLAIM } from './lock-fixtures';
import { arrangeActivityPlugin, outcomeOf } from './plugin-activity-fixtures';

/** SQLSTATE `foreign_key_violation`: a row named a plugin, household or user that is gone. */
const SQLSTATE_FOREIGN_KEY_VIOLATION = '23503';

/** SQLSTATE `cardinality_violation`: ON CONFLICT DO UPDATE reached one row twice in a statement. */
const SQLSTATE_CARDINALITY_VIOLATION = '21000';

/** The minute every arranged delta counts in, unless it names its own bucket. */
const MINUTE = new Date('2026-12-01T13:47:00.000Z');

/** That minute's hour and day buckets. */
const HOUR = new Date('2026-12-01T13:00:00.000Z');
const DAY = new Date('2026-12-01T00:00:00.000Z');

/**
 * One bucket delta as a spec arranges it: a Server unit's Minute count of one
 * outbound call to `api.example.com`, unless it says otherwise.
 */
interface ArrangedDelta {
  readonly bucketStart?: Date;
  readonly count?: bigint;
  readonly durationMsSum?: bigint;
  readonly errors?: bigint;

  /** The install the counts came from; the plugin's current one unless it says otherwise. */
  readonly installedAt?: Date;

  readonly label?: string;
  readonly pluginId: string;
  readonly resolution?: PluginActivityResolution;
  readonly scopeId?: string;
  readonly scopeType?: PluginGrantScope;
}

/**
 * What the plugin activity store's one statement does in Postgres (#67).
 *
 * The store adds a flush's deltas to their buckets in a single upsert. The
 * statement is lifted from the store's source rather than copied, so these
 * pin the SQL that ships: it adds instead of replacing, it writes each unit's
 * foreign key from the unit, it leaves out rows whose plugin, household or user
 * is gone instead of failing the flush, it leaves out rows of an uninstalled
 * plugin, even one uninstalled while it waits, and rows of any install but the
 * plugin's current one, and two processes adding to one bucket
 * at once land their sum. Values are bound as the store binds them: text
 * arrays, the bucket start as an ISO instant and the sums as decimal text.
 *
 * What the store does in TypeScript around the statement (merging, sorting,
 * chunking, writing again after a foreign key failure) is unit-tested beside
 * it, in `plugin-activity.store.spec.ts`.
 */
describe("the plugin activity store's upsert (#67)", () => {
  const baseUrl = requireBaseUrl(process.env);

  /** The statement `PluginActivityStore` ships, binding one array per column. */
  const upsert = readShippedSql(
    'libs/plugin/runtime/src/lib/activity/plugin-activity.store.ts',
    [
      'columns.pluginIds',
      'columns.scopeTypes',
      'columns.scopeIds',
      'columns.counters',
      'columns.labels',
      'columns.resolutions',
      'columns.bucketStarts',
      'columns.counts',
      'columns.errors',
      'columns.durationMsSums',
      'columns.installedAts',
    ],
    { matching: /ON CONFLICT \(plugin_id, scope_type, scope_id, counter, label, resolution, bucket_start\) DO UPDATE/ },
  );

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  /** Each arranged plugin's current install, which a delta counts under unless it names another. */
  const installs = new Map<string, Date>();

  const arrangePlugin = async (): Promise<Plugin> => {
    const plugin = await arrangeActivityPlugin(db);
    installs.set(plugin.id, plugin.installedAt);

    return plugin;
  };

  /** The statement's parameters for a batch, in the order the store binds them. */
  const bind = (deltas: readonly ArrangedDelta[]): unknown[] => {
    const rows = deltas.map((delta) => ({
      scopeType: PluginGrantScope.Server,
      scopeId: '',
      label: 'api.example.com',
      resolution: PluginActivityResolution.Minute,
      bucketStart: MINUTE,
      count: 1n,
      errors: 0n,
      durationMsSum: 0n,
      installedAt: installs.get(delta.pluginId) ?? new Date(0),
      ...delta,
    }));

    return [
      rows.map((row) => row.pluginId),
      rows.map((row) => row.scopeType),
      rows.map((row) => row.scopeId),
      rows.map(() => PluginActivityCounter.OutboundCall),
      rows.map((row) => row.label),
      rows.map((row) => row.resolution),
      rows.map((row) => row.bucketStart.toISOString()),
      rows.map((row) => row.count.toString()),
      rows.map((row) => row.errors.toString()),
      rows.map((row) => row.durationMsSum.toString()),
      rows.map((row) => row.installedAt.toISOString()),
    ];
  };

  /** The statement run through Prisma's client, as the store runs it; resolves to the rows written. */
  const add = (deltas: readonly ArrangedDelta[]): Promise<number> =>
    db.client.$executeRawUnsafe(upsert.text, ...bind(deltas));

  const bucketsOf = (...pluginIds: string[]) =>
    db.client.pluginActivityBucket.findMany({
      where: { pluginId: { in: pluginIds } },
      select: {
        pluginId: true,
        scopeType: true,
        scopeId: true,
        householdId: true,
        userId: true,
        label: true,
        count: true,
        errors: true,
        durationMsSum: true,
      },
      orderBy: [{ scopeType: 'asc' }, { label: 'asc' }],
    });

  it('adds to an existing bucket instead of replacing it (#67)', async () => {
    const plugin = await arrangePlugin();
    const call = { pluginId: plugin.id, count: 2n, errors: 1n, durationMsSum: 30n };

    await expect(add([call])).resolves.toBe(1);
    await expect(add([call])).resolves.toBe(1);

    expect(await bucketsOf(plugin.id)).toEqual([
      {
        pluginId: plugin.id,
        scopeType: PluginGrantScope.Server,
        scopeId: '',
        householdId: null,
        userId: null,
        label: 'api.example.com',
        count: 4n,
        errors: 2n,
        durationMsSum: 60n,
      },
    ]);
  });

  it('writes a Household row with household_id set (#67)', async () => {
    const plugin = await arrangePlugin();
    const owner = await actors.user();
    const { household } = await actors.householdWithMembers({ owner, name: 'Plugin activity store' });

    await add([{ pluginId: plugin.id, scopeType: PluginGrantScope.Household, scopeId: household.id }]);

    expect(await bucketsOf(plugin.id)).toEqual([
      expect.objectContaining({
        scopeType: PluginGrantScope.Household,
        scopeId: household.id,
        householdId: household.id,
        userId: null,
      }),
    ]);
  });

  it('writes a User row with user_id set (#67)', async () => {
    const plugin = await arrangePlugin();
    const { user } = await actors.user();

    await add([{ pluginId: plugin.id, scopeType: PluginGrantScope.User, scopeId: user.id }]);

    expect(await bucketsOf(plugin.id)).toEqual([
      expect.objectContaining({
        scopeType: PluginGrantScope.User,
        scopeId: user.id,
        householdId: null,
        userId: user.id,
      }),
    ]);
  });

  it('drops rows for a plugin, household or user that no longer exists and keeps the rest (#67)', async () => {
    const [live, gone] = await Promise.all([arrangePlugin(), arrangePlugin()]);
    const [creator, { user }] = await Promise.all([actors.user(), actors.user()]);
    // A bare household row: the product only soft-deletes a household, and a
    // member's row restricts a hard delete, so this one never gets members.
    const household = await db.client.household.create({
      data: { name: 'Plugin activity store', createdById: creator.user.id },
    });

    await db.client.$executeRaw`DELETE FROM plugins WHERE id = ${gone.id}`;
    await db.client.$executeRaw`DELETE FROM households WHERE id = ${household.id}`;
    await db.client.$executeRaw`DELETE FROM users WHERE id = ${user.id}`;

    await expect(
      outcomeOf(
        add([
          { pluginId: gone.id, label: 'gone-plugin.example.com' },
          { pluginId: live.id, scopeType: PluginGrantScope.Household, scopeId: household.id },
          { pluginId: live.id, scopeType: PluginGrantScope.User, scopeId: user.id },
          { pluginId: live.id, label: 'live.example.com' },
        ]),
      ),
    ).resolves.toBe('accepted');

    expect(await bucketsOf(live.id, gone.id)).toEqual([
      expect.objectContaining({ pluginId: live.id, scopeType: PluginGrantScope.Server, label: 'live.example.com' }),
    ]);
  });

  // The second add waits on the first's uncommitted row, then takes the
  // update arm: it neither fails on the primary key nor writes a row of its
  // own (#67).
  it('lands two concurrent adds to one bucket as their sum (#67)', async () => {
    const plugin = await arrangePlugin();

    await withBarrier(async (barrier) => {
      const { holder, waiter } = barrier;

      await holder.begin();
      await holder.query(upsert.text, bind([{ pluginId: plugin.id, count: 2n, errors: 1n, durationMsSum: 10n }]));

      const second = waiter.issue(upsert.text, bind([{ pluginId: plugin.id, count: 3n, durationMsSum: 5n }]));
      const queued = await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: 'the second add',
        settledEarly: () => (second.settled() ? 'it returned before the first add committed' : undefined),
      });
      expect(queued.pid).toBe(waiter.pid);

      await holder.commit();
      await expect(second.result()).resolves.toEqual([]);
    });

    expect(await bucketsOf(plugin.id)).toEqual([
      expect.objectContaining({ count: 5n, errors: 1n, durationMsSum: 15n }),
    ]);
  });

  /**
   * A batch run as the store runs it: Prisma's batch transaction around the
   * statement, watched so a barrier can tell when it answered too early.
   */
  const startFlush = (batch: readonly ArrangedDelta[]) => {
    let settled = false;
    const outcome = outcomeOf(
      db.client.$transaction([db.client.$executeRawUnsafe(upsert.text, ...bind(batch))]),
    ).finally(() => {
      settled = true;
    });

    return {
      outcome,
      settledEarly: () => (settled ? "it answered before the user's row was let go" : undefined),
    };
  };

  /**
   * A user whose Day and Hour buckets are already written, and the next
   * flush: a live Server row, then the user's Day and Hour rows (the update
   * arm) and a new Minute row (an insert). The rows are in the store's order.
   */
  const arrangeUserFlush = async () => {
    const plugin = await arrangePlugin();
    const { user } = await actors.user();
    const unit = { pluginId: plugin.id, scopeType: PluginGrantScope.User, scopeId: user.id };
    const day = { ...unit, resolution: PluginActivityResolution.Day, bucketStart: DAY };
    const hour = { ...unit, resolution: PluginActivityResolution.Hour, bucketStart: HOUR };

    await add([day, hour]);

    return { plugin, user, batch: [{ pluginId: plugin.id, label: 'live.example.com' }, day, hour, unit] };
  };

  /** What the table holds once the user is gone: the Server row only. */
  const onlyTheLiveRow = [
    expect.objectContaining({ scopeType: PluginGrantScope.Server, label: 'live.example.com', userId: null }),
  ];

  // The deadlock the statement's FOR KEY SHARE claim prevents, as
  // `upsertStatement` in plugin-activity.store.ts tells it. The barrier holds
  // the user's row as an account deletion does, lets the flush queue on it,
  // then deletes (#67).
  it('lets an account deletion finish while a flush for that user waits, without a deadlock (#67)', async () => {
    const { plugin, user, batch } = await arrangeUserFlush();

    await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);

      const flush = startFlush(batch);
      await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: "the flush for the user who's being deleted",
        settledEarly: flush.settledEarly,
      });

      const deletion = holder.issue<{ id: string }>('DELETE FROM users WHERE id = $1 RETURNING id', [user.id]);
      await expect(deletion.result()).resolves.toEqual([{ id: user.id }]);
      await holder.commit();

      await expect(flush.outcome).resolves.toBe('accepted');
    });

    expect(await bucketsOf(plugin.id)).toEqual(onlyTheLiveRow);
  });

  // The other order: the delete is in flight before the flush reaches the
  // user. The flush's EXISTS check waits on the user's row, finds the user
  // gone once the delete commits, and leaves the user's rows out. The rest
  // land, and the foreign key never fails (#67).
  it('leaves out the rows of a user deleted while the flush waits, and lands the rest (#67)', async () => {
    const { plugin, user, batch } = await arrangeUserFlush();

    await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query('DELETE FROM users WHERE id = $1', [user.id]);

      const flush = startFlush(batch);
      await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: "the flush for the user who's being deleted",
        settledEarly: flush.settledEarly,
      });

      await holder.commit();
      await expect(flush.outcome).resolves.toBe('accepted');
    });

    expect(await bucketsOf(plugin.id)).toEqual(onlyTheLiveRow);
  });

  // An uninstall keeps the plugin's row, so the foreign key alone would let
  // counts held in memory land after an uninstall with purgeData had deleted
  // the plugin's buckets (#67).
  it('leaves out the rows of an uninstalled plugin and lands the rest (#67)', async () => {
    const [live, uninstalled] = await Promise.all([arrangePlugin(), arrangePlugin()]);
    await db.client.$executeRawUnsafe(UNINSTALL_CLAIM, uninstalled.id);

    await expect(
      outcomeOf(
        add([
          { pluginId: uninstalled.id, label: 'uninstalled.example.com' },
          { pluginId: live.id, label: 'live.example.com' },
        ]),
      ),
    ).resolves.toBe('accepted');

    expect(await bucketsOf(live.id, uninstalled.id)).toEqual([
      expect.objectContaining({ pluginId: live.id, label: 'live.example.com' }),
    ]);
  });

  // A reinstall reuses the plugin's row and stamps a new installed_at. Counts
  // a process still held from before it, even for the very bucket the new
  // install counts in, must not land: a purge before the reinstall deleted
  // them. Both rows in one statement also show the earlier one is left out
  // before the upsert, which would refuse to reach one row twice (#67).
  it("leaves out the rows of an earlier install and lands the current install's (#67)", async () => {
    const plugin = await arrangePlugin();
    const earlierInstall = new Date(plugin.installedAt.getTime() - 24 * 60 * 60 * 1000);

    await expect(
      outcomeOf(
        add([
          { pluginId: plugin.id, installedAt: earlierInstall, count: 2n },
          { pluginId: plugin.id, count: 3n },
        ]),
      ),
    ).resolves.toBe('accepted');

    expect(await bucketsOf(plugin.id)).toEqual([expect.objectContaining({ count: 3n })]);
  });

  // The uninstall's claim is a FOR NO KEY UPDATE, which a FOR KEY SHARE
  // doesn't wait for: such a flush would see the plugin installed and land
  // its rows after the purge. Under FOR SHARE it waits for the uninstall,
  // rechecks the committed row and leaves the plugin's rows out (#67).
  it("waits for an uninstall in flight, then leaves out that plugin's rows (#67)", async () => {
    const plugin = await arrangePlugin();

    await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query(UNINSTALL_CLAIM, [plugin.id]);

      const flush = startFlush([{ pluginId: plugin.id }]);
      await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: 'the flush for the plugin being uninstalled',
        settledEarly: () => (flush.settledEarly() ? 'it answered before the uninstall committed' : undefined),
      });

      await holder.commit();
      await expect(flush.outcome).resolves.toBe('accepted');
    });

    expect(await bucketsOf(plugin.id)).toEqual([]);
  });

  // The store still writes a batch again on 23503, in case a parent row ever
  // vanishes past the EXISTS claim. This pins where that SQLSTATE sits in what
  // Prisma throws for a raw statement in a batch transaction, which is where
  // the store reads it: a plain insert naming a user who doesn't exist (#67).
  it('reports a foreign key failure in a raw batch transaction under SQLSTATE 23503 (#67)', async () => {
    const plugin = await arrangePlugin();
    const missingUserId = `missing-${randomUUID()}`;

    await expect(
      outcomeOf(
        db.client.$transaction([
          db.client.$executeRawUnsafe(
            `INSERT INTO plugin_activity_buckets (
               plugin_id, scope_type, scope_id, user_id, counter, label, resolution, bucket_start, count
             )
             VALUES ($1, 'User', $2, $2, 'OutboundCall', 'api.example.com', 'Minute', $3::timestamptz, 1)`,
            plugin.id,
            missingUserId,
            MINUTE.toISOString(),
          ),
        ]),
      ),
    ).resolves.toBe(SQLSTATE_FOREIGN_KEY_VIOLATION);
  });

  // Why the store merges deltas for one bucket before it writes: the statement
  // can't take them, since ON CONFLICT DO UPDATE refuses to reach a row twice
  // in one statement, and the whole batch would fail (#67).
  it('refuses a batch that names one bucket twice (#67)', async () => {
    const plugin = await arrangePlugin();

    await expect(outcomeOf(add([{ pluginId: plugin.id }, { pluginId: plugin.id }]))).resolves.toBe(
      SQLSTATE_CARDINALITY_VIOLATION,
    );
    expect(await bucketsOf(plugin.id)).toEqual([]);
  });
});
