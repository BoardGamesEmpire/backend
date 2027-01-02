import type { SystemActorScope } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { PluginNotRunningReason } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { buildPluginArtifactSha256 as sha } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import { PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS } from './plugin-artifact-lock';
import type { LoadToRecord } from './plugin-load-recorder.service';
import {
  PLUGIN_LOAD_HEARTBEAT_MS,
  PLUGIN_LOAD_SHUTDOWN_WAIT_MS,
  PluginLoadRecorder,
} from './plugin-load-recorder.service';

describe('PluginLoadRecorder', () => {
  const installedAt = new Date('2026-10-01T00:00:00Z');

  let db: MockDatabaseService;
  let scope: { run: jest.Mock };
  let recorder: PluginLoadRecorder;

  /** A load of the plugin whose row is `<slug>-id`, as the loader read it. */
  const loadOf = (slug: string, sha256: PluginArtifactSha256, rowInstalledAt = installedAt): LoadToRecord => ({
    installedAt: rowInstalledAt,
    pluginId: `${slug}-id`,
    sha256,
    slug,
  });

  /** Holds the next upsert open until the returned function releases it. */
  const holdNextUpsert = (): (() => void) => {
    let release!: () => void;
    db.pluginProcessLoad.upsert.mockImplementationOnce(
      () => new Promise((resolve) => (release = () => resolve(undefined as never))) as never,
    );

    return () => release();
  };

  /** Lets every promise that can move on do so. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    db = createMockDatabaseService();
    scope = { run: jest.fn(<T>(_reason: string, fn: () => T): T => fn()) };
    db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 0 });
    db.$transaction.mockImplementation((cb) => cb(db));
    // The plugin row still names what is being recorded, unless a spec says otherwise.
    db.plugin.findFirst.mockResolvedValue({ id: 'acme.demo-sink-id' } as never);
    recorder = new PluginLoadRecorder(
      db as unknown as DatabaseService,
      scope as unknown as SystemActorScope,
      buildPluginModuleOptions({ processRole: 'api' }),
    );
  });

  it('refreshes every minute (#1094)', () => {
    expect(PLUGIN_LOAD_HEARTBEAT_MS).toBe(60_000);
  });

  it('gives each recorder its own process id (#1094)', () => {
    const other = new PluginLoadRecorder(
      db as unknown as DatabaseService,
      scope as unknown as SystemActorScope,
      buildPluginModuleOptions(),
    );

    expect(recorder.processId).toEqual(expect.any(String));
    expect(recorder.processId).not.toBe(other.processId);
  });

  it('records the artifact a plugin was loaded from, with this process and its role (#1094)', async () => {
    await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));

    expect(db.pluginProcessLoad.upsert).toHaveBeenCalledTimes(1);
    expect(db.pluginProcessLoad.upsert).toHaveBeenCalledWith({
      where: { processId_slug: { processId: recorder.processId, slug: 'acme.demo-sink' } },
      create: {
        processId: recorder.processId,
        processRole: 'api',
        slug: 'acme.demo-sink',
        sha256: sha('a'),
        installedAt,
        ready: false,
        notRunningReason: null,
        loadedAt: expect.any(Date),
        heartbeatAt: expect.any(Date),
      },
      update: {
        processRole: 'api',
        sha256: sha('a'),
        installedAt,
        ready: false,
        notRunningReason: null,
        loadedAt: expect.any(Date),
        heartbeatAt: expect.any(Date),
      },
    });
  });

  describe("under the checksum's lock (#1180)", () => {
    /** What the database saw, in order. */
    let seen: string[];

    beforeEach(() => {
      seen = [];
      db.$transaction.mockImplementation(async (cb) => {
        seen.push('begin');
        const answer = await cb(db);
        seen.push('commit');
        return answer;
      });
      db.$executeRaw.mockImplementation((async (_query: unknown, name: string) => {
        seen.push(`lock ${name}`);
        return 0;
      }) as never);
      db.plugin.findFirst.mockImplementation((() => {
        seen.push('ask plugin');
        return Promise.resolve({ id: 'acme.demo-sink-id' });
      }) as never);
      db.pluginProcessLoad.upsert.mockImplementation((() => {
        seen.push('upsert');
        return Promise.resolve(undefined);
      }) as never);
    });

    const lock = `lock bge:plugin-artifact:${sha('a')}`;

    it.each<[string, () => Promise<unknown>, string[]]>([
      [
        'record()',
        () => recorder.record(loadOf('acme.demo-sink', sha('a'))),
        ['begin', lock, 'ask plugin', 'upsert', 'commit'],
      ],
      [
        'recordNotRunning()',
        () =>
          recorder.recordNotRunning(
            'acme.demo-sink',
            sha('a'),
            installedAt,
            PluginNotRunningReason.SeparateProcessUnavailable,
          ),
        ['begin', lock, 'upsert', 'commit'],
      ],
      [
        'markReady()',
        async () => {
          await recorder.record(loadOf('acme.demo-sink', sha('a')));
          seen.length = 0;
          await recorder.markReady('acme.demo-sink');
        },
        ['begin', lock, 'upsert', 'commit'],
      ],
      [
        'a heartbeat rewrite',
        async () => {
          await recorder.record(loadOf('acme.demo-sink', sha('a')));
          seen.length = 0;
          await recorder.heartbeat();
        },
        ['begin', lock, 'upsert', 'commit'],
      ],
    ])('%s writes the load record in one transaction, after taking the lock (#1180)', async (_what, write, order) => {
      await write();

      expect(seen).toEqual(order);
      // Read Committed: the question after the wait needs a fresh snapshot.
      for (const call of db.$transaction.mock.calls) {
        expect(call).toEqual([expect.any(Function), { timeout: PLUGIN_ARTIFACT_LOCK_TRANSACTION_TIMEOUT_MS }]);
      }
    });

    it('records a load while the plugin row still names it (#1180)', async () => {
      await expect(recorder.record(loadOf('acme.demo-sink', sha('a')))).resolves.toBe(true);

      expect(db.plugin.findFirst).toHaveBeenCalledWith({
        where: { id: 'acme.demo-sink-id', enabled: true, uninstalledAt: null, installedSha256: sha('a'), installedAt },
        select: { id: true },
      });
      expect(seen).toContain('upsert');
    });

    it('refuses a load whose plugin row has moved on, and no heartbeat records it later (#1180)', async () => {
      db.plugin.findFirst.mockResolvedValue(null);

      await expect(recorder.record(loadOf('acme.demo-sink', sha('a')))).resolves.toBe(false);
      await recorder.heartbeat();
      await recorder.markReady('acme.demo-sink');

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it('a heartbeat writes nothing for a record still waiting for its lock (#1180)', async () => {
      let getLock!: () => void;
      db.$executeRaw.mockImplementationOnce((() => new Promise((resolve) => (getLock = () => resolve(0)))) as never);
      db.plugin.findFirst.mockResolvedValue(null);
      const recording = recorder.record(loadOf('acme.demo-sink', sha('a')));
      await settle();

      await recorder.heartbeat();
      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();

      getLock();
      await expect(recording).resolves.toBe(false);
      await recorder.heartbeat();
      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it("a refused record leaves the plugin's earlier record in place (#1180)", async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a')));
      db.plugin.findFirst.mockResolvedValue(null);
      await expect(recorder.record(loadOf('acme.demo-sink', sha('b')))).resolves.toBe(false);
      db.pluginProcessLoad.upsert.mockClear();

      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert.mock.calls.map(([args]) => args.create.sha256)).toEqual([sha('a')]);
    });

    it('a record that fails before its write is still written by the next heartbeat, though every row refreshes (#1180)', async () => {
      db.$transaction.mockRejectedValueOnce(new Error('timed out waiting for the lock'));
      await expect(recorder.record(loadOf('acme.demo-sink', sha('a')))).rejects.toThrow('timed out');
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });

      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert.mock.calls.map(([args]) => args.create.sha256)).toEqual([sha('a')]);
    });

    it('answers true once shutdown has begun, and writes nothing (#1180)', async () => {
      await recorder.beforeApplicationShutdown();

      await expect(recorder.record(loadOf('acme.demo-sink', sha('a')))).resolves.toBe(true);

      expect(seen).toEqual([]);
    });
  });

  describe('a plugin this process is not running (#197)', () => {
    const reasonOf = (args: { create: { notRunningReason?: unknown }; update: { notRunningReason?: unknown } }) => [
      args.create.notRunningReason,
      args.update.notRunningReason,
    ];

    it('recordNotRunning writes the reason with ready false and the heartbeat keeps it (#197)', async () => {
      await recorder.recordNotRunning(
        'demo-gateway',
        sha('a'),
        installedAt,
        PluginNotRunningReason.SeparateProcessUnavailable,
      );

      expect(db.pluginProcessLoad.upsert).toHaveBeenCalledWith({
        where: { processId_slug: { processId: recorder.processId, slug: 'demo-gateway' } },
        create: expect.objectContaining({
          slug: 'demo-gateway',
          sha256: sha('a'),
          installedAt,
          ready: false,
          notRunningReason: PluginNotRunningReason.SeparateProcessUnavailable,
        }),
        update: expect.objectContaining({
          ready: false,
          notRunningReason: PluginNotRunningReason.SeparateProcessUnavailable,
        }),
      });

      // The row is there: the heartbeat refreshes it with the others.
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });
      await recorder.heartbeat();
      expect(db.pluginProcessLoad.updateMany).toHaveBeenCalledWith({
        where: { processId: recorder.processId },
        data: { heartbeatAt: expect.any(Date) },
      });
      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();

      // The row went missing: the rewrite brings it back with its reason.
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 0 });
      await recorder.heartbeat();
      const [[rewrite]] = db.pluginProcessLoad.upsert.mock.calls;
      expect(rewrite.create.ready).toBe(false);
      expect(reasonOf(rewrite)).toEqual([
        PluginNotRunningReason.SeparateProcessUnavailable,
        PluginNotRunningReason.SeparateProcessUnavailable,
      ]);
    });

    it('a later record clears the reason (#197)', async () => {
      await recorder.recordNotRunning(
        'demo-gateway',
        sha('a'),
        installedAt,
        PluginNotRunningReason.SeparateProcessUnavailable,
      );
      db.pluginProcessLoad.upsert.mockClear();

      await recorder.record(loadOf('demo-gateway', sha('a'), installedAt));
      await recorder.markReady('demo-gateway');

      expect(db.pluginProcessLoad.upsert.mock.calls.map(([args]) => reasonOf(args))).toEqual([
        [null, null],
        [null, null],
      ]);
    });

    it('records nothing once shutdown has begun (#197)', async () => {
      await recorder.beforeApplicationShutdown();

      await recorder.recordNotRunning(
        'demo-gateway',
        sha('a'),
        installedAt,
        PluginNotRunningReason.SeparateProcessUnavailable,
      );

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });
  });

  describe('readiness (#1083)', () => {
    /** The `ready` each upsert wrote, in order. */
    const readiness = () => db.pluginProcessLoad.upsert.mock.calls.map(([args]) => args.create.ready);

    it('records a load as not ready, and ready once the loader says so (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');

      expect(readiness()).toEqual([false, true]);
      expect(db.pluginProcessLoad.upsert).toHaveBeenLastCalledWith({
        where: { processId_slug: { processId: recorder.processId, slug: 'acme.demo-sink' } },
        create: expect.objectContaining({ slug: 'acme.demo-sink', sha256: sha('a'), installedAt, ready: true }),
        update: expect.objectContaining({ sha256: sha('a'), installedAt, ready: true }),
      });
    });

    it('keeps the original load time when it marks a load ready (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');

      const [recorded, marked] = db.pluginProcessLoad.upsert.mock.calls.map(([args]) => args.create.loadedAt);
      expect(marked).toBe(recorded);
    });

    it('writes nothing for a plugin it never recorded (#1083)', async () => {
      await recorder.markReady('acme.demo-sink');

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it('a failed readiness write rejects, and the next heartbeat writes it again though every row refreshes (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      db.pluginProcessLoad.upsert.mockRejectedValueOnce(new Error('db blip'));
      await expect(recorder.markReady('acme.demo-sink')).rejects.toThrow('db blip');
      db.pluginProcessLoad.upsert.mockClear();
      // The row is there, holding the `ready: false` the record wrote.
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });

      await recorder.heartbeat();

      expect(readiness()).toEqual([true]);
    });

    it('rewrites only once after a failed write, while every row refreshes (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      db.pluginProcessLoad.upsert.mockRejectedValueOnce(new Error('db blip'));
      await expect(recorder.markReady('acme.demo-sink')).rejects.toThrow('db blip');
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });
      await recorder.heartbeat();
      db.pluginProcessLoad.upsert.mockClear();

      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it('a load marked ready while a rewrite is writing its row is written again by the next heartbeat (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      db.pluginProcessLoad.upsert.mockClear();
      // The row has gone missing, so this heartbeat rewrites it; its write
      // is held open, carrying the `ready: false` memory held when it began.
      let release!: () => void;
      db.pluginProcessLoad.upsert.mockImplementationOnce(
        () => new Promise((resolve) => (release = () => resolve(undefined as never))) as never,
      );
      const rewriting = recorder.heartbeat();
      await new Promise((resolve) => setImmediate(resolve));
      expect(readiness()).toEqual([false]);

      // The ready write lands first, then the held rewrite lands over it.
      await recorder.markReady('acme.demo-sink');
      release();
      await rewriting;
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });

      await recorder.heartbeat();

      expect(readiness()).toEqual([true]);
    });

    it('a rewrite that reaches a record after it was marked ready writes it ready (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      db.pluginProcessLoad.upsert.mockClear();
      // markReady sets memory before its write, which is held open; a
      // rewrite starting then reads the record from memory.
      let release!: () => void;
      db.pluginProcessLoad.upsert.mockImplementationOnce(
        () => new Promise((resolve) => (release = () => resolve(undefined as never))) as never,
      );
      const marking = recorder.markReady('acme.demo-sink');

      await recorder.heartbeat();
      release();
      await marking;

      expect(readiness()).toEqual([true, true]);
    });

    it('a failed rewrite of a failed write is tried again by the next heartbeat (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      db.pluginProcessLoad.upsert.mockRejectedValueOnce(new Error('db blip'));
      await expect(recorder.markReady('acme.demo-sink')).rejects.toThrow('db blip');
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.upsert.mockRejectedValueOnce(new Error('db down'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await recorder.heartbeat();
      await recorder.heartbeat();

      expect(readiness()).toEqual([true, true]);
      error.mockRestore();
    });

    it('a tick that finds a rewrite under way refreshes the heartbeat and skips the rewrite (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      db.pluginProcessLoad.upsert.mockClear();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const release = holdNextUpsert();
      const first = recorder.heartbeat();

      try {
        await settle();

        await recorder.heartbeat();

        // The refresh ran twice; the only rewrite write is the first tick's.
        expect(db.pluginProcessLoad.updateMany).toHaveBeenCalledTimes(2);
        expect(db.pluginProcessLoad.upsert).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('still under way'));
      } finally {
        release();
        await first;
        warn.mockRestore();
      }
    });

    it("a tick still refreshes the heartbeat while an earlier tick's rewrite never settles (#1083)", async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      // A rewrite stuck on a half-open connection.
      db.pluginProcessLoad.upsert.mockImplementationOnce(() => new Promise(() => undefined) as never);

      try {
        void recorder.heartbeat();
        await settle();

        await recorder.heartbeat();
        await recorder.heartbeat();

        expect(db.pluginProcessLoad.updateMany).toHaveBeenCalledTimes(3);
      } finally {
        warn.mockRestore();
      }
    });

    it('a rewrite needed while one is under way runs on a later tick once the first has finished (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      try {
        const release = holdNextUpsert();
        const first = recorder.heartbeat();
        await settle();
        // Rows missing again (count 0): a rewrite is needed, and one is running.
        await recorder.heartbeat();
        release();
        await first;
        db.pluginProcessLoad.upsert.mockClear();
        // Every row refreshes now, so only the need left pending can ask for it.
        db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });

        await recorder.heartbeat();

        expect(db.pluginProcessLoad.upsert).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('a load recorded again while a rewrite is writing its row is written again by the next heartbeat (#1083)', async () => {
      const reinstalledAt = new Date('2026-11-02T00:00:00Z');
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      // The rewrite's write of the first record is held open.
      const release = holdNextUpsert();
      const rewriting = recorder.heartbeat();
      await settle();

      await recorder.record(loadOf('acme.demo-sink', sha('b'), reinstalledAt));
      release();
      await rewriting;
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });

      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert).toHaveBeenCalledTimes(1);
      expect(db.pluginProcessLoad.upsert.mock.calls[0][0].create).toEqual(
        expect.objectContaining({ sha256: sha('b'), installedAt: reinstalledAt, ready: false }),
      );
    });
  });

  // A plugin in a separate process stays loaded while the server starts its
  // process again after a crash. Until the new process has loaded it nothing
  // runs it, and no other process may route to it.
  describe('a plugin whose separate process has gone (#197)', () => {
    /** The `ready` each upsert wrote, in order. */
    const readiness = () => db.pluginProcessLoad.upsert.mock.calls.map(([args]) => args.create.ready);

    it('marks a ready load not ready, and ready again once the loader or the supervisor says so', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      await recorder.markNotReady('acme.demo-sink');

      expect(readiness()).toEqual([false, true, false]);
      expect(db.pluginProcessLoad.upsert).toHaveBeenLastCalledWith({
        where: { processId_slug: { processId: recorder.processId, slug: 'acme.demo-sink' } },
        create: expect.objectContaining({ slug: 'acme.demo-sink', sha256: sha('a'), installedAt, ready: false }),
        update: expect.objectContaining({ sha256: sha('a'), installedAt, ready: false, notRunningReason: null }),
      });

      await recorder.markReady('acme.demo-sink');

      expect(readiness()).toEqual([false, true, false, true]);
    });

    // The plugin was loaded once, and stays so: its artifact directory is
    // kept by the same record throughout.
    it('keeps the original load time when it marks a load not ready', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      await recorder.markNotReady('acme.demo-sink');

      const loadedAt = db.pluginProcessLoad.upsert.mock.calls.map(([args]) => args.create.loadedAt);
      expect(loadedAt[2]).toBe(loadedAt[0]);
    });

    it('writes nothing for a plugin it never recorded', async () => {
      await recorder.markNotReady('acme.demo-sink');

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it('writes nothing once shutdown has begun', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      await recorder.withdrawLoadRecords();
      db.pluginProcessLoad.upsert.mockClear();

      await recorder.markNotReady('acme.demo-sink');

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it('a failed not-ready write rejects, and the next heartbeat writes it again though every row refreshes', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      db.pluginProcessLoad.upsert.mockRejectedValueOnce(new Error('db blip'));
      await expect(recorder.markNotReady('acme.demo-sink')).rejects.toThrow('db blip');
      db.pluginProcessLoad.upsert.mockClear();
      // The row is there, holding the `ready: true` written before.
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });

      await recorder.heartbeat();

      expect(readiness()).toEqual([false]);
    });

    // One row that keeps failing must not keep another, of a plugin whose
    // process has gone, saying ready until the first can be written (#197).
    it("a heartbeat rewrite goes on past a row it can't write, and writes the not-ready rows after it", async () => {
      await recorder.record(loadOf('first-sink', sha('a'), installedAt));
      await recorder.record(loadOf('acme.demo-sink', sha('b'), installedAt));
      await recorder.markReady('acme.demo-sink');
      db.pluginProcessLoad.upsert.mockRejectedValueOnce(new Error('db blip'));
      await expect(recorder.markNotReady('acme.demo-sink')).rejects.toThrow('db blip');
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.upsert.mockImplementation((async (args: { create: { slug: string } }) => {
        if (args.create.slug === 'first-sink') {
          throw new Error('row locked');
        }

        return {};
      }) as unknown as typeof db.pluginProcessLoad.upsert);
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 2 });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert.mock.calls.map(([args]) => [args.create.slug, args.create.ready])).toEqual([
        ['first-sink', false],
        ['acme.demo-sink', false],
      ]);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('first-sink'), expect.stringContaining('row locked'));
      error.mockRestore();
    });

    it('a heartbeat rewrite that reaches a record marked not ready writes it not ready', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      await recorder.markNotReady('acme.demo-sink');
      db.pluginProcessLoad.upsert.mockClear();
      // The row has gone missing, so the heartbeat writes it again.
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 0 });

      await recorder.heartbeat();

      expect(readiness()).toEqual([false]);
    });

    // The supervisor doesn't wait for one write before the next: the process
    // starts again a second after a crash, however slow the database is. Two
    // writes of one row can land in either order, and the later one in the
    // database need not be the later one asked for.
    it('a write of a record while another of it is still in flight is written again by the next heartbeat', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      db.pluginProcessLoad.upsert.mockClear();
      // The not-ready write is held open, and lands after the ready one.
      const release = holdNextUpsert();
      const markingNotReady = recorder.markNotReady('acme.demo-sink');
      await settle();

      await recorder.markReady('acme.demo-sink');
      release();
      await markingNotReady;
      expect(readiness()).toEqual([false, true]);
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });

      await recorder.heartbeat();

      expect(readiness()).toEqual([true]);

      // And once: the two writes have landed, so nothing is left to repair.
      db.pluginProcessLoad.upsert.mockClear();
      await recorder.heartbeat();
      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it("writes of different plugins' records in flight together need no rewrite", async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.record(loadOf('other-sink', sha('b'), installedAt));
      const release = holdNextUpsert();
      const first = recorder.markReady('acme.demo-sink');
      await settle();

      await recorder.markReady('other-sink');
      release();
      await first;
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 2 });

      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });
  });

  // The coordinator loads its plugins in Nest's bootstrap hooks, which run
  // before its gRPC server listens; a gateway worker that read a ready record
  // then would dial nothing and count the failure (#1083).
  describe('a host that says when it serves (#1083)', () => {
    const readiness = () => db.pluginProcessLoad.upsert.mock.calls.map(([args]) => args.create.ready);
    const updatedReadiness = () => db.pluginProcessLoad.upsert.mock.calls.map(([args]) => args.update.ready);

    beforeEach(() => {
      recorder = new PluginLoadRecorder(
        db as unknown as DatabaseService,
        scope as unknown as SystemActorScope,
        buildPluginModuleOptions({ processRole: 'coordinator', readyOnceServing: true }),
      );
    });

    it('writes a load marked ready as not ready until the host serves (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');

      expect(readiness()).toEqual([false, false]);
      expect(updatedReadiness()).toEqual([false, false]);
    });

    it('writes the loads already marked ready as ready once the host serves, and no other (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      await recorder.record(loadOf('half-loaded', sha('b'), installedAt));
      db.pluginProcessLoad.upsert.mockClear();

      await recorder.markServing();

      expect(db.pluginProcessLoad.upsert).toHaveBeenCalledTimes(1);
      expect(db.pluginProcessLoad.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { processId_slug: { processId: recorder.processId, slug: 'acme.demo-sink' } },
          create: expect.objectContaining({ ready: true }),
          update: expect.objectContaining({ ready: true }),
        }),
      );
    });

    it('writes a load marked ready after the host serves as ready at once (#1083)', async () => {
      await recorder.markServing();
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');

      expect(readiness()).toEqual([false, true]);
    });

    it('a heartbeat rewrite before the host serves keeps a ready load not ready, and one after writes it ready (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 0 });

      await recorder.heartbeat();
      expect(readiness()).toEqual([false]);

      await recorder.markServing();
      db.pluginProcessLoad.upsert.mockClear();
      await recorder.heartbeat();

      expect(readiness()).toEqual([true]);
    });

    it('logs a failed write and resolves, and the next heartbeat writes it again (#1083)', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      db.pluginProcessLoad.upsert.mockRejectedValueOnce(new Error('db blip'));

      await expect(recorder.markServing()).resolves.toBeUndefined();
      // Through logFailure, so the record keeps the stack (#1426).
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("plugin 'acme.demo-sink' is served"),
        expect.stringContaining('Error: db blip'),
      );

      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });
      await recorder.heartbeat();

      expect(readiness()).toEqual([true]);
      error.mockRestore();
    });

    it('writes nothing once the records are withdrawn (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      await recorder.withdrawLoadRecords();
      db.pluginProcessLoad.upsert.mockClear();

      await recorder.markServing();

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it('writes nothing on a second call (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      await recorder.markServing();
      db.pluginProcessLoad.upsert.mockClear();

      await recorder.markServing();

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });
  });

  it('a host that says nothing of when it serves writes a load ready as soon as it is marked, and markServing() writes nothing (#1083)', async () => {
    await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
    await recorder.markReady('acme.demo-sink');
    db.pluginProcessLoad.upsert.mockClear();

    await recorder.markServing();

    expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
  });

  it("the heartbeat touches only this process's records (#1094)", async () => {
    await recorder.heartbeat();

    expect(scope.run).toHaveBeenCalledWith('plugin-load-heartbeat', expect.any(Function));
    expect(db.pluginProcessLoad.updateMany).toHaveBeenCalledWith({
      where: { processId: recorder.processId },
      data: { heartbeatAt: expect.any(Date) },
    });
  });

  describe('a record that has gone missing (#1094)', () => {
    /** The upserts the heartbeat made, as (slug, sha256, installedAt, ready, loadedAt, heartbeatAt). */
    const rewrites = () =>
      db.pluginProcessLoad.upsert.mock.calls.map(([args]) => ({
        slug: args.where.processId_slug?.slug,
        sha256: args.create.sha256,
        installedAt: args.create.installedAt,
        ready: args.create.ready,
        loadedAt: args.create.loadedAt,
        heartbeatAt: args.create.heartbeatAt,
      }));

    it('is written again by the heartbeat, with its original load time, when fewer rows refresh than were recorded', async () => {
      const otherInstalledAt = new Date('2026-10-02T00:00:00Z');
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.record(loadOf('other-sink', sha('b'), otherInstalledAt));
      await recorder.markReady('other-sink');
      const [first, second] = rewrites();
      db.pluginProcessLoad.upsert.mockClear();
      // A sweep deleted one row as stale while the database was out of reach.
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });

      await recorder.heartbeat();

      // The install marker and readiness come back with the row (#1083).
      expect(rewrites()).toEqual([
        {
          slug: 'acme.demo-sink',
          sha256: sha('a'),
          installedAt,
          ready: false,
          loadedAt: first.loadedAt,
          heartbeatAt: expect.any(Date),
        },
        {
          slug: 'other-sink',
          sha256: sha('b'),
          installedAt: otherInstalledAt,
          ready: true,
          loadedAt: second.loadedAt,
          heartbeatAt: expect.any(Date),
        },
      ]);
      const [{ heartbeatAt }] = rewrites();
      expect(db.pluginProcessLoad.updateMany).toHaveBeenCalledWith({
        where: { processId: recorder.processId },
        data: { heartbeatAt },
      });
      expect(scope.run).toHaveBeenCalledWith('plugin-load-heartbeat', expect.any(Function));
    });

    it('is written by the next heartbeat when its first write failed', async () => {
      db.pluginProcessLoad.upsert.mockRejectedValueOnce(new Error('db blip'));
      await expect(recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt))).rejects.toThrow('db blip');

      await recorder.heartbeat();

      expect(rewrites()).toEqual([
        expect.anything(),
        {
          slug: 'acme.demo-sink',
          sha256: sha('a'),
          installedAt,
          ready: false,
          loadedAt: expect.any(Date),
          heartbeatAt: expect.any(Date),
        },
      ]);
    });

    it('is not written again while every row refreshes', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.updateMany.mockResolvedValue({ count: 1 });

      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it('is not written again once shutdown has deleted the rows', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.beforeApplicationShutdown();
      db.pluginProcessLoad.upsert.mockClear();

      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it('a failed rewrite is swallowed, and the next heartbeat tries again', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      db.pluginProcessLoad.upsert.mockClear();
      db.pluginProcessLoad.upsert.mockRejectedValueOnce(new Error('db down'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await expect(recorder.heartbeat()).resolves.toBeUndefined();
      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert).toHaveBeenCalledTimes(2);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'), expect.stringContaining('Error: db down'));
      error.mockRestore();
    });
  });

  it('a failed heartbeat is swallowed so the scheduler survives it (#1094)', async () => {
    db.pluginProcessLoad.updateMany.mockRejectedValue(new Error('db down'));

    await expect(recorder.heartbeat()).resolves.toBeUndefined();
  });

  it("a clean shutdown deletes this process's records (#1094)", async () => {
    await recorder.beforeApplicationShutdown();

    expect(scope.run).toHaveBeenCalledWith('plugin-load-shutdown', expect.any(Function));
    expect(db.pluginProcessLoad.deleteMany).toHaveBeenCalledWith({ where: { processId: recorder.processId } });
  });

  it('a failed shutdown delete is swallowed so the other shutdown hooks still run (#1094)', async () => {
    db.pluginProcessLoad.deleteMany.mockRejectedValue(new Error('db down'));

    await expect(recorder.beforeApplicationShutdown()).resolves.toBeUndefined();
  });

  // The coordinator withdraws its records before `app.close()`, which stops
  // its gRPC server before the shutdown hooks run; the hook then runs too.
  describe('withdrawing the load records ahead of shutdown (#1083)', () => {
    it("deletes this process's records once, however often it is called, the shutdown hook included (#1083)", async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));

      await recorder.withdrawLoadRecords();
      await recorder.withdrawLoadRecords();
      await recorder.beforeApplicationShutdown();

      expect(scope.run).toHaveBeenCalledWith('plugin-load-shutdown', expect.any(Function));
      expect(db.pluginProcessLoad.deleteMany).toHaveBeenCalledTimes(1);
      expect(db.pluginProcessLoad.deleteMany).toHaveBeenCalledWith({ where: { processId: recorder.processId } });
    });

    it('writes nothing after the records are withdrawn (#1083)', async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.withdrawLoadRecords();
      db.pluginProcessLoad.upsert.mockClear();

      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');
      await recorder.heartbeat();

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
      expect(db.pluginProcessLoad.updateMany).not.toHaveBeenCalled();
    });

    it('a failed delete is swallowed (#1083)', async () => {
      db.pluginProcessLoad.deleteMany.mockRejectedValue(new Error('db down'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      try {
        await expect(recorder.withdrawLoadRecords()).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledWith(
          expect.stringContaining('db down'),
          expect.stringContaining('Error: db down'),
        );
      } finally {
        error.mockRestore();
      }
    });
  });

  // A process that reads these rows takes a fresh one as loaded, and no
  // process is left to repair one that outlives a clean shutdown.
  describe('once shutdown begins (#1083)', () => {
    /** What the database saw, in order: each upsert landing and the delete. */
    let seen: string[];

    beforeEach(() => {
      seen = [];
      db.pluginProcessLoad.deleteMany.mockImplementation((() => {
        seen.push('delete');
        return Promise.resolve({ count: 1 });
      }) as never);
    });

    /** Holds the next upsert open, and notes when it lands. */
    const holdAndNote = (): (() => void) => {
      let release!: () => void;
      db.pluginProcessLoad.upsert.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => {
              seen.push('upsert landed');
              resolve(undefined as never);
            };
          }) as never,
      );

      return () => release();
    };

    it("waits for a record's write in flight before it deletes the rows, so none outlives a clean shutdown (#1083)", async () => {
      const release = holdAndNote();
      const recording = recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      const stopping = recorder.beforeApplicationShutdown();
      await settle();
      expect(seen).toEqual([]);

      release();
      await recording;
      await stopping;

      expect(seen).toEqual(['upsert landed', 'delete']);
    });

    it("waits for a heartbeat's rewrite in flight before it deletes the rows (#1083)", async () => {
      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      const release = holdAndNote();
      const ticking = recorder.heartbeat();
      await settle();
      const stopping = recorder.beforeApplicationShutdown();
      await settle();
      expect(seen).toEqual([]);

      release();
      await ticking;
      await stopping;

      expect(seen).toEqual(['upsert landed', 'delete']);
    });

    it('writes nothing for a record() or markReady() after shutdown began (#1083)', async () => {
      await recorder.beforeApplicationShutdown();

      await recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));
      await recorder.markReady('acme.demo-sink');

      expect(db.pluginProcessLoad.upsert).not.toHaveBeenCalled();
    });

    it('a heartbeat after shutdown began touches nothing (#1083)', async () => {
      await recorder.beforeApplicationShutdown();

      await recorder.heartbeat();

      expect(db.pluginProcessLoad.updateMany).not.toHaveBeenCalled();
    });

    it('stops waiting for a write that never settles, deletes the rows and says so (#1083)', async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      db.pluginProcessLoad.upsert.mockImplementationOnce(() => new Promise(() => undefined) as never);
      void recorder.record(loadOf('acme.demo-sink', sha('a'), installedAt));

      try {
        const stopping = recorder.beforeApplicationShutdown();
        await jest.advanceTimersByTimeAsync(PLUGIN_LOAD_SHUTDOWN_WAIT_MS);
        await stopping;

        expect(seen).toEqual(['delete']);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('plugin load record'));
      } finally {
        warn.mockRestore();
        jest.useRealTimers();
      }
    });

    it('waits at most five seconds (#1083)', () => {
      expect(PLUGIN_LOAD_SHUTDOWN_WAIT_MS).toBe(5_000);
    });
  });
});
