import type { DatabaseService, Prisma } from '@bge/database';
import { PluginActivityCounter, PluginActivityResolution, PluginGrantScope } from '@bge/database';
import { deadlock, foreignKeyViolation as foreignKeyViolationOf } from '@bge/database/testing';
import type { MockDatabaseService } from '@bge/testing';
import { batchTransactionCall, createMockDatabaseService } from '@bge/testing';
import { Logger } from '@nestjs/common';
import type { PluginActivityBucketDelta } from './plugin-activity.accumulator';
import { PluginActivityStore } from './plugin-activity.store';

const MINUTE = new Date('2026-12-01T13:47:00.000Z');
const INSTALLED_AT = new Date('2026-01-01T00:00:00.000Z');

/** A Server unit's Minute delta for one outbound call, with whatever the test overrides. */
const delta = (overrides: Partial<PluginActivityBucketDelta> = {}): PluginActivityBucketDelta => ({
  pluginId: 'plugin-a',
  installedAt: INSTALLED_AT,
  scopeType: PluginGrantScope.Server,
  scopeId: '',
  counter: PluginActivityCounter.OutboundCall,
  label: 'api.example.com',
  resolution: PluginActivityResolution.Minute,
  bucketStart: MINUTE,
  count: 1n,
  errors: 0n,
  durationMsSum: 0n,
  ...overrides,
});

/**
 * A raw statement refused on a foreign key, in the shape the store reads:
 * Prisma's P2010 with the driver error under `meta.driverAdapterError`, as
 * `apps/api-e2e/src/plugin/plugin-activity-store.spec.ts` pins against Postgres.
 */
const foreignKeyViolation = (): Error =>
  foreignKeyViolationOf({ shape: 'raw', index: 'plugin_activity_buckets_user_id_fkey' });

describe('PluginActivityStore (#67)', () => {
  let db: MockDatabaseService;
  let store: PluginActivityStore;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    db = createMockDatabaseService();
    store = new PluginActivityStore(db as unknown as DatabaseService);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  /**
   * The rows one statement binds, read back out of its column arrays, each as
   * [plugin, scope type, scope id, counter, label, resolution, bucket start,
   * count, errors, duration sum, install].
   */
  const rowsOf = (statement: number): unknown[][] => {
    const sql = db.$executeRaw.mock.calls[statement]?.[0] as Prisma.Sql;
    const columns = sql.values as unknown[][];

    return (columns[0] ?? []).map((_, row) => columns.map((column) => column[row]));
  };

  it('does nothing for an empty batch (#67)', async () => {
    await store.add([]);

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it('binds every row with its bucket start as an ISO instant and its sums as decimal text (#67)', async () => {
    await store.add([
      delta({
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
        count: 9_007_199_254_740_993n,
        errors: 2n,
        durationMsSum: 1500n,
      }),
    ]);

    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(rowsOf(0)).toEqual([
      [
        'plugin-a',
        'Household',
        'household-1',
        'OutboundCall',
        'api.example.com',
        'Minute',
        '2026-12-01T13:47:00.000Z',
        '9007199254740993',
        '2',
        '1500',
        '2026-01-01T00:00:00.000Z',
      ],
    ]);
  });

  // ON CONFLICT DO UPDATE can't touch one row twice in a statement, so two
  // deltas for one bucket would fail the whole batch (#67).
  it('merges deltas for the same bucket into one row, adding their sums (#67)', async () => {
    await store.add([
      delta({ count: 2n, errors: 1n, durationMsSum: 30n }),
      delta({ label: 'other.example.com' }),
      delta({ count: 3n, errors: 0n, durationMsSum: 12n }),
    ]);

    expect(rowsOf(0).map((row) => [row[4], ...row.slice(7, 10)])).toEqual([
      ['api.example.com', '5', '1', '42'],
      ['other.example.com', '1', '0', '0'],
    ]);
  });

  // A reinstall before a flush leaves the earlier install's counts in memory.
  // Merged, they would take the reinstall's install time and be written; kept
  // apart, the statement leaves the earlier install's row out (#67).
  it('keeps the deltas of two installs for one bucket as two rows, in one order (#67)', async () => {
    const reinstalledAt = new Date('2026-06-01T00:00:00.000Z');

    await store.add([delta({ installedAt: reinstalledAt, count: 2n }), delta({ count: 3n })]);

    expect(rowsOf(0).map((row) => [row[7], row[10]])).toEqual([
      ['3', '2026-01-01T00:00:00.000Z'],
      ['2', '2026-06-01T00:00:00.000Z'],
    ]);
  });

  // The api and the gateway coordinator flush at once. Rows in one order in
  // both keep their row locks from crossing into a deadlock (#67).
  it('binds the rows sorted by primary key (#67)', async () => {
    const hour = new Date('2026-12-01T13:00:00.000Z');

    await store.add([
      delta({ pluginId: 'plugin-b' }),
      delta({ resolution: PluginActivityResolution.Minute, bucketStart: new Date('2026-12-01T13:48:00.000Z') }),
      delta({ scopeType: PluginGrantScope.User, scopeId: 'user-1' }),
      delta({ resolution: PluginActivityResolution.Hour, bucketStart: hour }),
      delta({ counter: PluginActivityCounter.Emit, label: 'game.added' }),
      delta(),
      delta({ scopeType: PluginGrantScope.Household, scopeId: 'household-1' }),
    ]);

    expect(rowsOf(0).map((row) => row.slice(0, 7))).toEqual([
      ['plugin-a', 'Household', 'household-1', 'OutboundCall', 'api.example.com', 'Minute', '2026-12-01T13:47:00.000Z'],
      ['plugin-a', 'Server', '', 'Emit', 'game.added', 'Minute', '2026-12-01T13:47:00.000Z'],
      ['plugin-a', 'Server', '', 'OutboundCall', 'api.example.com', 'Hour', '2026-12-01T13:00:00.000Z'],
      ['plugin-a', 'Server', '', 'OutboundCall', 'api.example.com', 'Minute', '2026-12-01T13:47:00.000Z'],
      ['plugin-a', 'Server', '', 'OutboundCall', 'api.example.com', 'Minute', '2026-12-01T13:48:00.000Z'],
      ['plugin-a', 'User', 'user-1', 'OutboundCall', 'api.example.com', 'Minute', '2026-12-01T13:47:00.000Z'],
      ['plugin-b', 'Server', '', 'OutboundCall', 'api.example.com', 'Minute', '2026-12-01T13:47:00.000Z'],
    ]);
  });

  // One transaction, so a batch lands whole or not at all: the recorder puts
  // a failed batch back, and a part already written would count twice (#67).
  it('writes 1,000 rows per statement, every statement in one transaction (#67)', async () => {
    const labels = Array.from({ length: 2_001 }, (_, index) => `host-${String(index).padStart(4, '0')}.example.com`);

    await store.add(labels.map((label) => delta({ label })));

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(batchTransactionCall(db).operations).toHaveLength(3);
    expect([0, 1, 2].map((statement) => rowsOf(statement).length)).toEqual([1_000, 1_000, 1]);
    expect(rowsOf(0)[0]?.[4]).toBe('host-0000.example.com');
    expect(rowsOf(2)[0]?.[4]).toBe('host-2000.example.com');
  });

  it('writes the batch again when a target was deleted while it was written (#67)', async () => {
    db.$transaction.mockRejectedValueOnce(foreignKeyViolation());

    await expect(store.add([delta()])).resolves.toBeUndefined();

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(rowsOf(1)).toEqual(rowsOf(0));
    expect(warn).not.toHaveBeenCalled();
  });

  // The shape up to Prisma 7.8: the driver error thrown bare, its SQLSTATE on
  // its own `cause`, which names the adapter's `kind` (#67).
  it('writes the batch again when the foreign key failure arrives as a bare driver error (#67)', async () => {
    db.$transaction.mockRejectedValueOnce(foreignKeyViolationOf({ shape: 'bare' }));

    await expect(store.add([delta()])).resolves.toBeUndefined();

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('drops the batch with a warning when the second write also finds a target deleted (#67)', async () => {
    db.$transaction.mockRejectedValueOnce(foreignKeyViolation()).mockRejectedValueOnce(foreignKeyViolation());

    await expect(store.add([delta(), delta({ label: 'other.example.com' })])).resolves.toBeUndefined();

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('2 plugin activity bucket row(s)'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Raw query failed. Code: `23503`.'));
  });

  it('rethrows any other failure without writing again, so the caller can put the counts back (#67)', async () => {
    const failure = deadlock({ shape: 'raw' });
    db.$transaction.mockRejectedValueOnce(failure);

    await expect(store.add([delta()])).rejects.toBe(failure);

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('rethrows a failure of the second write that is not a deleted target (#67)', async () => {
    const failure = deadlock({ shape: 'raw' });
    db.$transaction.mockRejectedValueOnce(foreignKeyViolation()).mockRejectedValueOnce(failure);

    await expect(store.add([delta()])).rejects.toBe(failure);

    expect(db.$transaction).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });
});
