import type { AppliedMigrationRow } from '@bge/database';
import type { Span, Tracer } from '@opentelemetry/api';
import { SpanStatusCode } from '@opentelemetry/api';
import type { MigrationCredential } from './migration-credential';
import type {
  BootstrapLock,
  BootstrapLogger,
  Clock,
  DataMigrationsPhase,
  DataMigrationsSummary,
  LockAcquireOptions,
  Migrator,
  ReconcileSummary,
  SchemaLedger,
  SeedsPhase,
} from './ports';
import { FailedMigrationError, MigrationsStillPendingError, runBootstrapSequence, SchemaNotReadyError } from './runner';

// The behaviour table locked on #236, one row per test, over fake ports.
// The real ports (a pg advisory lock, `_prisma_migrations`, the Prisma CLI,
// `runSeeds`) are exercised against Postgres in apps/api-e2e.

const CHAIN = ['20260109_init', '20260219_games', '20260301_permissions'];
const at = new Date('2026-09-01T00:00:00Z');
const finished = (name: string): AppliedMigrationRow => ({
  migration_name: name,
  started_at: at,
  finished_at: at,
  rolled_back_at: null,
});
const finishedAt = (name: string, iso: string): AppliedMigrationRow => ({
  migration_name: name,
  started_at: new Date(iso),
  finished_at: new Date(iso),
  rolled_back_at: null,
});
const unfinished = (name: string): AppliedMigrationRow => ({
  migration_name: name,
  started_at: at,
  finished_at: null,
  rolled_back_at: null,
});

/** A ledger whose contents the test mutates between reads. */
class FakeLedger implements SchemaLedger {
  reads = 0;
  constructor(public rows: AppliedMigrationRow[]) {}
  async readApplied(): Promise<AppliedMigrationRow[]> {
    this.reads += 1;
    return [...this.rows];
  }
}

class FakeLock implements BootstrapLock {
  events: string[] = [];
  acquireOptions: (LockAcquireOptions | undefined)[] = [];

  /** Simulates time spent blocked on the lock, per acquire call. */
  blockedFor: number[] = [];

  /** Simulates a slow release round-trip, per release call. */
  releaseBlockedFor: number[] = [];

  /** When set, every release rejects with it: the dedicated connection dropped. */
  releaseError: Error | undefined;

  /** When set, `assertHeld` throws it: the lock's connection failed while it was held. */
  lost: Error | undefined;
  constructor(private readonly clock?: FakeClock) {}
  assertHeld(): void {
    if (this.lost) {
      throw this.lost;
    }
  }
  async acquire(options?: LockAcquireOptions): Promise<void> {
    this.events.push('acquire');
    this.acquireOptions.push(options);
    const blocked = this.blockedFor.shift();
    if (blocked && this.clock) {
      this.clock.time += blocked;
    }
  }
  async release(): Promise<void> {
    this.events.push('release');
    const blocked = this.releaseBlockedFor.shift();
    if (blocked && this.clock) {
      this.clock.time += blocked;
    }

    if (this.releaseError) {
      throw this.releaseError;
    }
  }
}

class FakeMigrator implements Migrator {
  calls: (readonly string[])[] = [];
  /** `finishAt` stamps the rows it applies; by default the same instant as `finished`. */
  constructor(
    private readonly ledger: FakeLedger,
    private readonly finishAt?: string,
  ) {}
  async apply(pending: readonly string[]): Promise<void> {
    this.calls.push(pending);
    const finishAt = this.finishAt;
    this.ledger.rows.push(...pending.map((name) => (finishAt ? finishedAt(name, finishAt) : finished(name))));
  }
}

const NO_WRITES: ReconcileSummary = {
  permissionsCreated: 0,
  permissionsUpdated: 0,
  permissionsRevived: 0,
  permissionsRetired: 0,
  permissionsRetiredAfterCheck: 0,
  rolesCreated: 0,
  rolesUpdated: 0,
  grantsCreated: 0,
  grantsRestored: 0,
  grantsRemoved: 0,
  grantsRevokedAfterCheck: 0,
  mutations: 0,
  cachesFlushed: false,
};

const NO_DATA_MIGRATIONS: DataMigrationsSummary = { applied: [], unknown: [], cachesFlushed: false };
/** The rows above the data-migrations phase's own are about the schema and the seeds; the phase is a no-op there. */
const noDataMigrations: DataMigrationsPhase = { run: async () => NO_DATA_MIGRATIONS };

class FakeSeeder implements SeedsPhase {
  runs = 0;
  outcome: ReconcileSummary = NO_WRITES;
  async run(): Promise<ReconcileSummary> {
    this.runs += 1;
    return this.outcome;
  }
}

class FakeClock implements Clock {
  time = 0;
  slept: number[] = [];
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.slept.push(ms);
    this.time += ms;
  }
}

function recordingLogger(): BootstrapLogger & { lines: string[] } {
  const lines: string[] = [];
  const push = (level: string) => (message: string) => void lines.push(`${level}: ${message}`);
  return { lines, log: push('log'), warn: push('warn') };
}

describe('bootstrap', () => {
  let logger: ReturnType<typeof recordingLogger>;
  let lock: FakeLock;
  let seeder: FakeSeeder;
  let clock: FakeClock;

  beforeEach(() => {
    logger = recordingLogger();
    lock = new FakeLock();
    seeder = new FakeSeeder();
    clock = new FakeClock();
  });

  it('in sync: runs the seeds and reports nothing applied', async () => {
    const ledger = new FakeLedger(CHAIN.map(finished));

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      migrator: new FakeMigrator(ledger),
    });

    expect(summary.state).toBe('in-sync');
    expect(summary.migrationsApplied).toEqual([]);
    expect(seeder.runs).toBe(1);
    expect(lock.events).toEqual(['acquire', 'release']);
  });

  it('in sync: the summary carries what the seeds phase reported, the reconcile counts and whether caches were flushed', async () => {
    const ledger = new FakeLedger(CHAIN.map(finished));
    const reconcile: ReconcileSummary = {
      ...NO_WRITES,
      permissionsUpdated: 1,
      grantsCreated: 2,
      mutations: 3,
      cachesFlushed: true,
    };
    seeder.outcome = reconcile;

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      migrator: new FakeMigrator(ledger),
    });

    expect(summary.seedsRun).toBe(true);
    expect(summary.reconcile).toEqual(reconcile);
  });

  it('behind with a migrator: applies the pending migrations, then seeds', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);
    const migrator = new FakeMigrator(ledger);

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      migrator,
    });

    expect(migrator.calls).toEqual([['20260219_games', '20260301_permissions']]);
    expect(summary.state).toBe('behind');
    expect(summary.migrationsApplied).toEqual(['20260219_games', '20260301_permissions']);
    expect(seeder.runs).toBe(1);
  });

  it('behind with a migrator whose run left migrations pending: refuses rather than seeding a half-migrated schema', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);
    const migrator: Migrator = { apply: async () => undefined };

    await expect(
      runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        migrator,
      }),
    ).rejects.toBeInstanceOf(MigrationsStillPendingError);
    expect(seeder.runs).toBe(0);
    expect(lock.events).toEqual(['acquire', 'release']);
  });

  it('behind without a migrator: releases the lock, waits, and proceeds once the schema arrives — without seeding', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);
    // Somebody else (api) finishes the chain while this process is waiting.
    const original = ledger.readApplied.bind(ledger);
    ledger.readApplied = async () => {
      const rows = await original();
      if (ledger.reads === 2) {
        ledger.rows = CHAIN.map(finished);
      }

      return rows;
    };

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      waitMs: 60_000,
      schemaPollMs: 5_000,
    });

    expect(summary.state).toBe('behind');
    expect(summary.migrationsApplied).toEqual([]);
    expect(summary.waitedMs).toBe(10_000);
    expect(seeder.runs).toBe(0);
    // The lock is not held across a wait, or the migrator could never take it.
    expect(lock.events).toEqual(['acquire', 'release', 'acquire', 'release', 'acquire', 'release']);
    expect(logger.lines.some((line) => line.startsWith('log: ') && /waiting/i.test(line))).toBe(true);
  });

  it('behind without a migrator: the read that finds the schema up is part of the wait', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);
    const original = ledger.readApplied.bind(ledger);
    ledger.readApplied = async () => {
      const rows = await original();
      if (ledger.reads === 2) {
        ledger.rows = CHAIN.map(finished);
      }

      // The read that finds the chain complete is a slow one: a second on a busy database.
      if (ledger.reads === 3) {
        clock.time += 1_000;
      }

      return rows;
    };

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      waitMs: 60_000,
      schemaPollMs: 5_000,
    });

    // Two 5s polls, then the 1s read that confirmed the schema: it was known to be
    // up at 11s, not when the lock came back at 10s.
    expect(summary.waitedMs).toBe(11_000);
  });

  it('behind without a migrator: one deadline from the start of the sequence rides on the first acquire and every re-acquire, and time blocked on the lock counts as waiting', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);
    const blockingLock = new FakeLock(clock);
    // The second acquire blocks for 7s on the lock (api migrating).
    blockingLock.blockedFor = [0, 7_000];

    const run = runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock: blockingLock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      waitMs: 12_000,
      schemaPollMs: 5_000,
    });

    // 5s asleep + 7s on the lock = 12s: the deadline is reached by lock time, not by sleeps alone.
    await expect(run).rejects.toBeInstanceOf(SchemaNotReadyError);
    await expect(run).rejects.toThrow(/Waited 12s/);
    expect(blockingLock.acquireOptions).toEqual([{ deadlineAt: 12_000 }, { deadlineAt: 12_000 }]);
  });

  it('behind without a migrator: time spent taking the lock the first time comes out of the same budget and is reported as waiting', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);
    const blockingLock = new FakeLock(clock);
    // 8s blocked on the first acquire leaves 4s of a 12s budget for the schema to arrive.
    blockingLock.blockedFor = [8_000];

    const run = runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock: blockingLock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      waitMs: 12_000,
      schemaPollMs: 5_000,
    });

    await expect(run).rejects.toBeInstanceOf(SchemaNotReadyError);
    // The one poll after the 8s already spent is cut to the 4s left: the boot
    // fails at 12s exactly, not 13s, and never after a second full budget.
    expect(clock.slept).toEqual([4_000]);
    expect(clock.now()).toBe(12_000);
    expect(blockingLock.acquireOptions).toEqual([{ deadlineAt: 12_000 }, { deadlineAt: 12_000 }]);
    // The 8s on the lock were spent waiting for the migrating process too, so the
    // progress line and the refusal count from the start of the sequence, and
    // "waited" plus "left" is the budget an operator was promised.
    expect(logger.lines).toContainEqual(expect.stringMatching(/8s waited, 4s left/));
    await expect(run).rejects.toThrow(/Waited 12s/);
  });

  it('behind without a migrator and holding unknown migrations: warns about them once, not on every poll', async () => {
    const ledger = new FakeLedger([finished('20260109_init'), finished('20260910_from_the_future')]);
    const original = ledger.readApplied.bind(ledger);
    ledger.readApplied = async () => {
      const rows = await original();
      if (ledger.reads === 3) {
        ledger.rows = [...CHAIN.map(finished), finished('20260910_from_the_future')];
      }

      return rows;
    };

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      waitMs: 60_000,
      schemaPollMs: 5_000,
    });

    expect(summary.state).toBe('behind');
    expect(summary.unknownMigrations).toEqual(['20260910_from_the_future']);
    expect(ledger.reads).toBe(4);
    expect(logger.lines.filter((line) => line.startsWith('warn: '))).toHaveLength(1);
  });

  it('behind without a migrator, past the deadline: fails boot naming the pending migrations', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);

    const run = runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      waitMs: 12_000,
      schemaPollMs: 5_000,
    });

    await expect(run).rejects.toBeInstanceOf(SchemaNotReadyError);
    await expect(run).rejects.toThrow(/20260219_games/);
    expect(lock.events[lock.events.length - 1]).toBe('release');
  });

  it('behind without a migrator: a release that outlives the deadline never turns into a negative sleep', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);
    const slowLock = new FakeLock(clock);
    // The deadline is checked, then the release round-trip alone takes 11s of a 10s budget.
    slowLock.releaseBlockedFor = [11_000];

    const run = runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock: slowLock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      waitMs: 10_000,
      schemaPollMs: 5_000,
    });

    await expect(run).rejects.toBeInstanceOf(SchemaNotReadyError);
    // Not `-1_000`: a fake clock would run backwards, and a real one would poll at once, but silently.
    expect(clock.slept).toEqual([0]);
  });

  it('failed: refuses boot, names the migration and the resolve command, and never calls the migrator', async () => {
    const ledger = new FakeLedger([finished('20260109_init'), unfinished('20260219_games')]);
    const migrator = new FakeMigrator(ledger);

    const run = runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      migrator,
    });

    await expect(run).rejects.toBeInstanceOf(FailedMigrationError);
    await expect(run).rejects.toThrow(/prisma migrate resolve --rolled-back 20260219_games/);
    // A `migrate deploy` in progress leaves the same row; the advice says so before naming `resolve`.
    await expect(run).rejects.toThrow(/still running looks the same/);
    expect(migrator.calls).toEqual([]);
    expect(seeder.runs).toBe(0);
  });

  it('ahead: warns about the unknown migrations and boots, leaving the seeds to the build that knows them', async () => {
    const ledger = new FakeLedger([...CHAIN.map(finished), finished('20260910_from_the_future')]);

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      migrator: new FakeMigrator(ledger),
    });

    expect(summary.state).toBe('ahead');
    expect(summary.unknownMigrations).toEqual(['20260910_from_the_future']);
    // This build's catalog reconcile would retire what the newer build added.
    expect(seeder.runs).toBe(0);
    expect(summary.seedsRun).toBe(false);
    expect(summary.reconcile).toBeUndefined();
    expect(logger.lines.some((line) => line.startsWith('warn: ') && line.includes('20260910_from_the_future'))).toBe(
      true,
    );
    expect(logger.lines.some((line) => line.startsWith('log: ') && /seeds.*skipped/i.test(line))).toBe(true);
  });

  it('behind with a migrator, the database also holding an unknown migration: applies, then still leaves the seeds alone', async () => {
    const ledger = new FakeLedger([finished('20260109_init'), finished('20260910_from_the_future')]);
    const migrator = new FakeMigrator(ledger);

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations: noDataMigrations,
      logger,
      clock,
      migrator,
    });

    expect(summary.state).toBe('behind');
    expect(summary.migrationsApplied).toEqual(['20260219_games', '20260301_permissions']);
    expect(summary.unknownMigrations).toEqual(['20260910_from_the_future']);
    expect(seeder.runs).toBe(0);
    expect(summary.seedsRun).toBe(false);
    expect(summary.reconcile).toBeUndefined();
  });

  // A migration renamed or deleted on master, or another branch's migration,
  // was applied by a run before the last run of migrations this build knows:
  // the history was rewritten,
  // and nothing newer is serving. The boot warns, naming the fixes, and seeds
  // as over a database in sync (#1148).
  describe('a migration history that was rewritten (#1148)', () => {
    const RENAMED = '20260215_renamed_away';
    const EARLIER = '2026-09-01T00:00:00Z';
    const LATER = '2026-09-02T00:00:00Z';
    const warnings = () => logger.lines.filter((line) => line.startsWith('warn: '));

    it('diverged: warns naming the migration and both fixes, then runs the seeds and the data migrations (#1148)', async () => {
      const ledger = new FakeLedger([finishedAt(RENAMED, EARLIER), ...CHAIN.map((name) => finishedAt(name, LATER))]);
      let dataMigrationRuns = 0;

      const summary = await runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: {
          run: async () => {
            dataMigrationRuns += 1;
            return NO_DATA_MIGRATIONS;
          },
        },
        logger,
        clock,
        migrator: new FakeMigrator(ledger),
      });

      expect(summary.state).toBe('diverged');
      expect(summary.unknownMigrations).toEqual([RENAMED]);
      expect(summary.divergedMigrations).toEqual([RENAMED]);
      expect(seeder.runs).toBe(1);
      expect(summary.seedsRun).toBe(true);
      expect(dataMigrationRuns).toBe(1);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain(RENAMED);
      expect(warnings()[0]).toContain(`DELETE FROM _prisma_migrations WHERE migration_name = '${RENAMED}';`);
      expect(warnings()[0]).toMatch(/On a development database, .*`npm run db:reset`/);
      expect(warnings()[0]).toContain('Running the seeds and the data migrations');
      expect(logger.lines.some((line) => /skipped/i.test(line))).toBe(false);
    });

    it('behind with a migrator over a renamed migration: applies the pending ones, then finds the history diverged and seeds, as the test server needed (#1148)', async () => {
      const ledger = new FakeLedger([finishedAt('20260109_init', LATER), finishedAt(RENAMED, EARLIER)]);
      const migrator = new FakeMigrator(ledger);

      const summary = await runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        migrator,
      });

      expect(summary.state).toBe('behind');
      expect(summary.migrationsApplied).toEqual(['20260219_games', '20260301_permissions']);
      expect(summary.divergedMigrations).toEqual([RENAMED]);
      expect(seeder.runs).toBe(1);
    });

    it('behind with a migrator, the renamed migration finishing last until its new name applies: warns once, after migrating, that the history diverged, and seeds (#1148)', async () => {
      // The test server's own order: the old name was the last migration it
      // ran, and the build that renamed it brings the new name as pending.
      const ledger = new FakeLedger([
        finishedAt('20260109_init', EARLIER),
        finishedAt('20260219_games', EARLIER),
        finishedAt(RENAMED, LATER),
      ]);
      const migrator = new FakeMigrator(ledger, '2026-09-03T00:00:00Z');

      const summary = await runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        migrator,
      });

      expect(summary.state).toBe('behind');
      expect(summary.migrationsApplied).toEqual(['20260301_permissions']);
      expect(summary.divergedMigrations).toEqual([RENAMED]);
      expect(seeder.runs).toBe(1);
      // Not the rollback warning the read before migrating would give: the
      // migrations this boot applied are what make the history diverged.
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain('the migration history was rewritten');
      expect(warnings()[0]).toContain('Running the seeds and the data migrations');
    });

    it('behind with a migrator whose migrations fail over a renamed migration: names the old row, and puts resolving the failed migration before deleting any row (#1148)', async () => {
      // The new name repeats the old one's changes, so applying it fails on
      // them; the row under the old name is what explains the refusal. Deleting
      // that row alone recovers nothing while the new name stays failed, and the
      // failure may have nothing to do with it, so the warning prints no DELETE.
      const ledger = new FakeLedger([
        finishedAt('20260109_init', EARLIER),
        finishedAt('20260219_games', EARLIER),
        finishedAt(RENAMED, LATER),
      ]);
      const migrator: Migrator = {
        apply: async () => {
          throw new Error('relation "game_search" already exists');
        },
      };

      const run = runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        migrator,
      });

      await expect(run).rejects.toThrow(/already exists/);
      expect(seeder.runs).toBe(0);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain(RENAMED);
      expect(warnings()[0]).toMatch(/Resolve the failed migration first.*then.*delete its row/);
      expect(warnings()[0]).not.toContain('DELETE FROM');
      expect(warnings()[0]).toMatch(/On a development database, .*`npm run db:reset`/);
      expect(warnings()[0]).not.toMatch(/rollback/);
    });

    it('behind without a migrator while the api migrates over a renamed migration that finished last: warns once, that the history diverged, never that it is a rollback (#1148)', async () => {
      // Before the api applies the new name, the old one is in the last run
      // and reads as newer; after, it reads as diverged. Only the settled read
      // is warned about.
      const ledger = new FakeLedger([
        finishedAt('20260109_init', EARLIER),
        finishedAt('20260219_games', EARLIER),
        finishedAt(RENAMED, LATER),
      ]);
      const original = ledger.readApplied.bind(ledger);
      ledger.readApplied = async () => {
        const rows = await original();
        if (ledger.reads === 2) {
          ledger.rows.push(finishedAt('20260301_permissions', '2026-09-03T00:00:00Z'));
        }

        return rows;
      };

      const summary = await runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        waitMs: 60_000,
        schemaPollMs: 5_000,
      });

      expect(summary.state).toBe('behind');
      expect(summary.divergedMigrations).toEqual([RENAMED]);
      expect(ledger.reads).toBe(3);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain('the migration history was rewritten');
      expect(warnings().some((line) => /rollback/.test(line))).toBe(false);
    });

    it('ahead and diverged together: ahead wins, the seeds are skipped, and both are warned about', async () => {
      const ledger = new FakeLedger([
        finishedAt(RENAMED, EARLIER),
        ...CHAIN.map((name) => finishedAt(name, LATER)),
        finishedAt('20260910_from_the_future', '2026-09-03T00:00:00Z'),
      ]);

      const summary = await runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        migrator: new FakeMigrator(ledger),
      });

      expect(summary.state).toBe('ahead');
      expect(summary.unknownMigrations).toEqual([RENAMED, '20260910_from_the_future']);
      expect(summary.divergedMigrations).toEqual([RENAMED]);
      expect(seeder.runs).toBe(0);
      expect(warnings().some((line) => line.includes('20260910_from_the_future') && /newer build/.test(line))).toBe(
        true,
      );
      expect(warnings().some((line) => line.includes(RENAMED) && line.includes('DELETE FROM _prisma_migrations'))).toBe(
        true,
      );
      // The rollback warning names only the newer migration.
      expect(warnings().some((line) => /newer build/.test(line) && line.includes(RENAMED))).toBe(false);
      expect(warnings().some((line) => line.includes('Running the seeds'))).toBe(false);
      // Deleting the diverged row alone would not bring the seeds back, and the warning says so.
      expect(
        warnings().some((line) => line.includes(RENAMED) && /deleting these rows does not change that/.test(line)),
      ).toBe(true);
      expect(logger.lines.some((line) => line.startsWith('log: ') && /seeds.*skipped/i.test(line))).toBe(true);
    });

    it('warns about a diverged set once, not on every poll', async () => {
      const ledger = new FakeLedger([finishedAt('20260109_init', LATER), finishedAt(RENAMED, EARLIER)]);
      const original = ledger.readApplied.bind(ledger);
      ledger.readApplied = async () => {
        const rows = await original();
        if (ledger.reads === 3) {
          ledger.rows = [...CHAIN.map((name) => finishedAt(name, LATER)), finishedAt(RENAMED, EARLIER)];
        }

        return rows;
      };

      const summary = await runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        waitMs: 60_000,
        schemaPollMs: 5_000,
      });

      expect(summary.state).toBe('behind');
      expect(summary.divergedMigrations).toEqual([RENAMED]);
      expect(ledger.reads).toBe(4);
      expect(warnings()).toHaveLength(1);
      // A process without a migrator runs no seeds, so the warning does not say it will.
      expect(warnings()[0]).not.toContain('Running the seeds');
    });
  });

  it('ends every span, the root included, when the lock itself cannot be acquired', async () => {
    const ended: string[] = [];
    const tracer = {
      startActiveSpan: (name: string, run: (span: Span) => unknown) =>
        run({
          end: () => void ended.push(name),
          setStatus: () => undefined,
          recordException: () => undefined,
        } as unknown as Span),
    } as unknown as Tracer;
    const refusing: BootstrapLock = {
      acquire: async () => {
        throw new Error('lock held by a dead session');
      },
      assertHeld: () => undefined,
      release: async () => void lock.events.push('release'),
    };

    await expect(
      runBootstrapSequence({
        expected: CHAIN,
        ledger: new FakeLedger(CHAIN.map(finished)),
        lock: refusing,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        tracer,
      }),
    ).rejects.toThrow('lock held by a dead session');

    expect(ended).toEqual(['bootstrap.lock', 'bootstrap']);
    // Never acquired, so never released.
    expect(lock.events).toEqual([]);
  });

  it('marks the failing phase and the root span as errors, so a refused boot shows in the trace', async () => {
    const statuses: Record<string, number> = {};
    const exceptions: string[] = [];
    const tracer = {
      startActiveSpan: (name: string, run: (span: Span) => unknown) =>
        run({
          end: () => undefined,
          setStatus: ({ code }: { code: number }) => void (statuses[name] = code),
          recordException: (error: Error) => void exceptions.push(`${name}: ${error.message}`),
        } as unknown as Span),
    } as unknown as Tracer;
    const refusing: BootstrapLock = {
      acquire: async () => {
        throw new Error('lock held by a dead session');
      },
      assertHeld: () => undefined,
      release: async () => undefined,
    };

    await expect(
      runBootstrapSequence({
        expected: CHAIN,
        ledger: new FakeLedger(CHAIN.map(finished)),
        lock: refusing,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        tracer,
      }),
    ).rejects.toThrow('lock held by a dead session');

    expect(statuses).toEqual({ 'bootstrap.lock': SpanStatusCode.ERROR, bootstrap: SpanStatusCode.ERROR });
    expect(exceptions).toEqual([
      'bootstrap.lock: lock held by a dead session',
      'bootstrap: lock held by a dead session',
    ]);
  });

  it('releases the lock when a phase throws', async () => {
    const ledger = new FakeLedger(CHAIN.map(finished));
    const failing: SeedsPhase = {
      run: async () => {
        throw new Error('seed exploded');
      },
    };

    await expect(
      runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder: failing,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        migrator: new FakeMigrator(ledger),
      }),
    ).rejects.toThrow('seed exploded');
    expect(lock.events).toEqual(['acquire', 'release']);
  });

  describe('when the lock cannot be released', () => {
    /** A tracer that records what each span was told, so the trace of a failed release can be asserted. */
    function recordingTracer() {
      const ended: string[] = [];
      const statuses: Record<string, number> = {};
      const exceptions: string[] = [];
      const tracer = {
        startActiveSpan: (name: string, run: (span: Span) => unknown) =>
          run({
            end: () => void ended.push(name),
            setStatus: ({ code }: { code: number }) => void (statuses[name] = code),
            recordException: (error: Error) => void exceptions.push(`${name}: ${error.message}`),
          } as unknown as Span),
      } as unknown as Tracer;
      return { tracer, ended, statuses, exceptions };
    }

    it('after a refused boot: the refusal stays the error, the release failure is logged and on the root span, and the root span still ends', async () => {
      const ledger = new FakeLedger([finished('20260109_init'), unfinished('20260219_games')]);
      lock.releaseError = new Error('connection terminated unexpectedly');
      const { tracer, ended, exceptions } = recordingTracer();

      const run = runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        tracer,
      });

      // Not the release error: that would hide the migration the operator has to look at.
      await expect(run).rejects.toBeInstanceOf(FailedMigrationError);
      expect(ended).toContain('bootstrap');
      expect(exceptions).toContain('bootstrap: connection terminated unexpectedly');
      expect(logger.lines.some((line) => line.startsWith('warn: ') && /release/i.test(line))).toBe(true);
    });

    it('after a completed sequence: the release failure fails the boot, marked on the root span, which still ends', async () => {
      const ledger = new FakeLedger(CHAIN.map(finished));
      lock.releaseError = new Error('connection terminated unexpectedly');
      const { tracer, ended, statuses } = recordingTracer();

      const run = runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        tracer,
        migrator: new FakeMigrator(ledger),
      });

      await expect(run).rejects.toThrow('connection terminated unexpectedly');
      // The seeds did run; what failed is handing the lock back.
      expect(seeder.runs).toBe(1);
      expect(ended).toEqual([
        'bootstrap.lock',
        'bootstrap.schema.read',
        'bootstrap.seeds',
        'bootstrap.data-migrations',
        'bootstrap',
      ]);
      expect(statuses).toEqual({ bootstrap: SpanStatusCode.ERROR });
    });
  });

  describe('when the lock is lost while it is held', () => {
    const lost = new Error("the bootstrap lock's connection failed");

    it('before migrating: refuses the boot without applying the migrations, which another boot may already be applying', async () => {
      const ledger = new FakeLedger([finished('20260109_init')]);
      // The ledger has a connection of its own, so its read still succeeds.
      const readWhileLosing: SchemaLedger = {
        readApplied: async () => {
          lock.lost = lost;
          return ledger.readApplied();
        },
      };
      const migrator = new FakeMigrator(ledger);

      const run = runBootstrapSequence({
        expected: CHAIN,
        ledger: readWhileLosing,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        migrator,
      });

      await expect(run).rejects.toBe(lost);
      expect(migrator.calls).toEqual([]);
    });

    it('while migrating: refuses the boot before the seeds, which another boot may already be running', async () => {
      const ledger = new FakeLedger([finished('20260109_init')]);
      const migrator: Migrator = {
        apply: async (pending) => {
          ledger.rows.push(...pending.map(finished));
          lock.lost = lost;
        },
      };

      const run = runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder,
        dataMigrations: noDataMigrations,
        logger,
        clock,
        migrator,
      });

      await expect(run).rejects.toBe(lost);
      expect(seeder.runs).toBe(0);
    });

    it('while seeding: refuses the boot before the data migrations', async () => {
      const ledger = new FakeLedger(CHAIN.map(finished));
      const seeding: SeedsPhase = {
        run: async () => {
          lock.lost = lost;
          return NO_WRITES;
        },
      };
      let dataMigrationRuns = 0;
      const dataMigrations: DataMigrationsPhase = {
        run: async () => {
          dataMigrationRuns += 1;
          return NO_DATA_MIGRATIONS;
        },
      };

      const run = runBootstrapSequence({
        expected: CHAIN,
        ledger,
        lock,
        seeder: seeding,
        dataMigrations,
        logger,
        clock,
        migrator: new FakeMigrator(ledger),
      });

      await expect(run).rejects.toBe(lost);
      expect(dataMigrationRuns).toBe(0);
    });
  });
});

describe('the data-migrations phase', () => {
  const ENTRY = '20260901000000_first_backfill';
  const NEWER = '20260905000000_from_a_newer_build';

  /** Records the order the DML phases ran in, shared with the seeder built beside it. */
  function orderedPhases(
    events: string[],
    dataMigrations: { applied?: readonly string[]; error?: Error; unknown?: readonly string[] } = {},
  ) {
    const seeder: SeedsPhase = {
      run: async () => {
        events.push('seeds');
        return NO_WRITES;
      },
    };
    const phase: DataMigrationsPhase & { runs: number } = {
      runs: 0,
      run: async () => {
        phase.runs += 1;
        events.push('data-migrations');
        if (dataMigrations.error) {
          throw dataMigrations.error;
        }

        return { applied: dataMigrations.applied ?? [], unknown: dataMigrations.unknown ?? [], cachesFlushed: false };
      },
    };
    return { seeder, dataMigrations: phase };
  }

  it('in sync with a migrator: applies the data migrations after the seeds, and the summary carries what it applied and the rows it does not know', async () => {
    const events: string[] = [];
    const { seeder, dataMigrations } = orderedPhases(events, { applied: [ENTRY], unknown: [NEWER] });
    const ledger = new FakeLedger(CHAIN.map(finished));

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock: new FakeLock(),
      seeder,
      dataMigrations,
      logger: recordingLogger(),
      clock: new FakeClock(),
      migrator: new FakeMigrator(ledger),
    });

    expect(events).toEqual(['seeds', 'data-migrations']);
    expect(summary.dataMigrations).toEqual({ applied: [ENTRY], unknown: [NEWER], cachesFlushed: false });
    expect(Object.keys(summary.phaseDurationsMs)).toContain('data-migrations');
  });

  it('without a migrator: leaves the data migrations to the api, as it leaves the seeds', async () => {
    const events: string[] = [];
    const { seeder, dataMigrations } = orderedPhases(events, { applied: [ENTRY] });

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger: new FakeLedger(CHAIN.map(finished)),
      lock: new FakeLock(),
      seeder,
      dataMigrations,
      logger: recordingLogger(),
      clock: new FakeClock(),
    });

    expect(events).toEqual([]);
    expect(dataMigrations.runs).toBe(0);
    expect(summary.dataMigrations).toBeUndefined();
  });

  it('ahead: skips the data migrations with the seeds, since the newer build owns the data', async () => {
    const events: string[] = [];
    const { seeder, dataMigrations } = orderedPhases(events, { applied: [ENTRY] });
    const ledger = new FakeLedger([...CHAIN.map(finished), finished('20260910_from_the_future')]);
    const logger = recordingLogger();

    const summary = await runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock: new FakeLock(),
      seeder,
      dataMigrations,
      logger,
      clock: new FakeClock(),
      migrator: new FakeMigrator(ledger),
    });

    expect(events).toEqual([]);
    expect(summary.dataMigrations).toBeUndefined();
    expect(logger.lines.some((line) => /data migrations.*skipped/i.test(line))).toBe(true);
  });

  it('a data migration that fails refuses the boot after the seeds ran, and the lock is still released', async () => {
    const events: string[] = [];
    const boom = new Error('backfill failed');
    const { seeder, dataMigrations } = orderedPhases(events, { error: boom });
    const ledger = new FakeLedger(CHAIN.map(finished));
    const lock = new FakeLock();

    const run = runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock,
      seeder,
      dataMigrations,
      logger: recordingLogger(),
      clock: new FakeClock(),
      migrator: new FakeMigrator(ledger),
    });

    await expect(run).rejects.toBe(boom);
    expect(events).toEqual(['seeds', 'data-migrations']);
    expect(lock.events).toEqual(['acquire', 'release']);
  });
});

describe('the migration credential', () => {
  const credential: MigrationCredential = {
    variable: 'DATABASE_MIGRATION_URL',
    user: 'bge_migrator',
    host: 'postgres-rw:5432',
  };

  const sequence = (ledger: FakeLedger, migrator: Migrator, migrationCredential: MigrationCredential) =>
    runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock: new FakeLock(),
      seeder: new FakeSeeder(),
      dataMigrations: noDataMigrations,
      logger: recordingLogger(),
      clock: new FakeClock(),
      migrator,
      migrationCredential,
    });

  it('is named in the summary when migrations were applied, so the log shows where they reached Postgres', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);

    const summary = await sequence(ledger, new FakeMigrator(ledger), credential);

    expect(summary.migrationCredential).toEqual({
      variable: 'DATABASE_MIGRATION_URL',
      user: 'bge_migrator',
      host: 'postgres-rw:5432',
    });
  });

  it('is left out of the summary when the schema was already in sync, since nothing reached Postgres through it', async () => {
    const ledger = new FakeLedger(CHAIN.map(finished));

    const summary = await sequence(ledger, new FakeMigrator(ledger), credential);

    expect(summary.migrationsApplied).toEqual([]);
    expect(summary).not.toHaveProperty('migrationCredential');
  });

  // A migration URL naming another database migrates that one cleanly, so
  // Prisma's output shows nothing wrong; only the read that follows can tell.
  // So does a schema the database role in DATABASE_URL may not use: Postgres
  // skips it when looking the ledger up, and the table reads as absent.
  it('from DATABASE_MIGRATION_URL: a run that leaves migrations pending is refused with the likely causes, the two URLs naming different databases or the schema hidden from the reader', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);
    const elsewhere: Migrator = { apply: async () => undefined };

    const run = sequence(ledger, elsewhere, credential);

    await expect(run).rejects.toBeInstanceOf(MigrationsStillPendingError);
    await expect(run).rejects.toThrow(/DATABASE_MIGRATION_URL and DATABASE_URL name different databases or schemas/);
    await expect(run).rejects.toThrow(/database role in DATABASE_URL lacks USAGE on the schema/);
  });

  it('from DATABASE_URL: the refusal suggests no mismatch, since there is only one URL', async () => {
    const ledger = new FakeLedger([finished('20260109_init')]);
    const elsewhere: Migrator = { apply: async () => undefined };

    const run = sequence(ledger, elsewhere, { variable: 'DATABASE_URL', user: 'bge', host: 'postgres:5432' });

    await expect(run).rejects.toBeInstanceOf(MigrationsStillPendingError);
    await expect(run).rejects.not.toThrow(/different databases/);
  });

  // A process without a migrator meets the hidden schema too, but only as a
  // ledger that never appears, which is also what an api that never started
  // looks like; its refusal cannot tell the two apart, so it names both.
  const waitingFor = (ledger: FakeLedger) =>
    runBootstrapSequence({
      expected: CHAIN,
      ledger,
      lock: new FakeLock(),
      seeder: new FakeSeeder(),
      dataMigrations: noDataMigrations,
      logger: recordingLogger(),
      clock: new FakeClock(),
      waitMs: 0,
    });

  it('without a migrator: a wait for a ledger that never appears is refused naming a schema hidden from the reader as well', async () => {
    const run = waitingFor(new FakeLedger([]));

    await expect(run).rejects.toBeInstanceOf(SchemaNotReadyError);
    await expect(run).rejects.toThrow(/Start the api/);
    await expect(run).rejects.toThrow(/database role in DATABASE_URL may lack USAGE on the schema/);
  });

  it('without a migrator: a wait that read some migrations applied does not suggest it, since the ledger was visible', async () => {
    const run = waitingFor(new FakeLedger([finished('20260109_init')]));

    await expect(run).rejects.toBeInstanceOf(SchemaNotReadyError);
    await expect(run).rejects.not.toThrow(/USAGE/);
  });
});
