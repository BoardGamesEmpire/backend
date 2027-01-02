import type { SystemActorScope } from '@bge/actor-context';
import type { DatabaseService, Plugin, Prisma } from '@bge/database';
import { buildPluginModuleOptions, pluginArtifactLockName, PluginLoadRecorder } from '@bge/plugin';
import {
  placePluginArtifactUnderLock,
  PLUGIN_ARTIFACT_SWEEP_GRACE_MS,
  PluginArtifactStore,
  PluginArtifactSweepService,
} from '@bge/plugin-artifacts';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { buildPluginArtifactSha256 as sha } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import { access, mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import type { Barrier } from '../support/lock-barrier';
import { expectAdvisoryWaiter, withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { pluginRowData } from './plugin-row-fixtures';

const SLUG = 'e2e.lock-sink';

/** How many times the sweeps and the re-post run at once: one round rarely meets in the narrow window. */
const ROUNDS = 10;

/**
 * One lock per plugin artifact, against Postgres (#1180): placement, plugin
 * load records and the artifact sweep take turns at a checksum, and each
 * decides from what the one before it committed.
 *
 * The services run on the test's own client, with a plugins root of the
 * spec's own. In the first three, the barrier's holder takes the lock by the
 * name the code exports and stands for the other side, so finding the service
 * queued behind it proves both use one key. The sweep's clock is the wall
 * clock, because placement touches directories with it.
 */
describe('the lock on a plugin artifact (#1180)', () => {
  let db: TestDatabase;
  let database: DatabaseService;
  let pluginsRoot: string;
  let warn: jest.SpyInstance;

  beforeAll(() => {
    db = createTestDatabase();
    database = db.client as unknown as DatabaseService;
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    pluginsRoot = await mkdtemp(join(tmpdir(), 'bge-artifact-lock-'));
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(pluginsRoot, { recursive: true, force: true });
  });

  // Neither `runSweep` nor `record` opens an actor scope: only the timers' entries do.
  const noScope = {} as SystemActorScope;

  const sweepService = (on = database) =>
    new PluginArtifactSweepService(on, new PluginArtifactStore(on), noScope, buildPluginModuleOptions({ pluginsRoot }));

  const pathOf = (sha256: string) => join(pluginsRoot, SLUG, sha256);

  /** Twice the grace period ago: old enough to sweep. */
  const longAgo = () => new Date(Date.now() - 2 * PLUGIN_ARTIFACT_SWEEP_GRACE_MS);

  /** An artifact directory with its manifest, too old for its age to keep it. */
  const agedDirectory = async (sha256: string): Promise<string> => {
    const dir = pathOf(sha256);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'manifest.json'), '{}');
    await utimes(dir, longAgo(), longAgo());
    return dir;
  };

  const hasManifest = (dir: string): Promise<boolean> =>
    access(join(dir, 'manifest.json')).then(
      () => true,
      () => false,
    );

  const arrangePlugin = (installedSha256: PluginArtifactSha256): Promise<Plugin> =>
    db.client.plugin.create({ data: pluginRowData({ slug: SLUG, enabled: true, installedSha256 }) });

  /** Starts a call without waiting for it, and says how it ended if it ends before it queues. */
  const start = <T>(call: Promise<T>) => {
    let outcome: string | undefined;
    call.then(
      (answer) => {
        outcome = `it answered ${JSON.stringify(answer)}`;
      },
      (err: unknown) => {
        outcome = `it failed: ${String(err)}`;
      },
    );

    return { call, settledEarly: () => outcome };
  };

  /** Runs `meanwhile` in the holder's transaction, under the checksum's lock, while `fire`'s call waits for it. */
  const whileItWaits = async <T>(
    description: string,
    sha256: PluginArtifactSha256,
    fire: () => Promise<T>,
    meanwhile: (holder: Barrier['holder']) => Promise<unknown>,
  ): Promise<T> =>
    withBarrier(async (barrier) => {
      const { holder, observer, waiter } = barrier;
      await holder.begin();
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [pluginArtifactLockName(sha256)]);

      const { call, settledEarly } = start(fire());
      await expectAdvisoryWaiter(barrier, {
        description,
        exclude: [waiter.pid, observer.pid],
        heldBy: holder.pid,
        settledEarly,
      });

      await meanwhile(holder);
      await holder.commit();

      return call;
    });

  it('a sweep that waited behind a re-post keeps its directory (#1180)', async () => {
    await arrangePlugin(sha('1'));
    const dir = await agedDirectory(sha('a'));

    const result = await whileItWaits(
      'the sweep',
      sha('a'),
      () => sweepService().runSweep(new Date()),
      // What placement does with a directory it finds already present.
      () => utimes(dir, new Date(), new Date()),
    );

    expect(result.removedDirectories).toBe(0);
    expect(await hasManifest(dir)).toBe(true);
  });

  it('a load recorded while the sweep waited keeps its directory (#1180)', async () => {
    const plugin = await arrangePlugin(sha('1'));
    const dir = await agedDirectory(sha('a'));

    const result = await whileItWaits(
      'the sweep',
      sha('a'),
      () => sweepService().runSweep(new Date()),
      (holder) =>
        holder.query(
          `INSERT INTO plugin_process_loads (process_id, process_role, slug, sha256, installed_at)
           VALUES ('process-1', 'api', $1, $2, $3)`,
          [SLUG, sha('a'), plugin.installedAt],
        ),
    );

    expect(result.removedDirectories).toBe(0);
    expect(await hasManifest(dir)).toBe(true);
  });

  it('a load that waited behind an approval is refused, and records nothing (#1180)', async () => {
    const plugin = await arrangePlugin(sha('a'));
    const recorder = new PluginLoadRecorder(database, noScope, buildPluginModuleOptions({ pluginsRoot }));
    const load = { installedAt: plugin.installedAt, pluginId: plugin.id, slug: SLUG };

    const recorded = await whileItWaits(
      'the load record',
      sha('a'),
      () => recorder.record({ ...load, sha256: sha('a') }),
      (holder) => holder.query('UPDATE plugins SET installed_sha256 = $1 WHERE id = $2', [sha('b'), plugin.id]),
    );

    expect(recorded).toBe(false);
    expect(await db.client.pluginProcessLoad.count()).toBe(0);

    // The same boot then records what the row names now.
    await expect(recorder.record({ ...load, sha256: sha('b') })).resolves.toBe(true);
    expect(await db.client.pluginProcessLoad.findMany({ select: { sha256: true, ready: true } })).toEqual([
      { sha256: sha('b'), ready: false },
    ]);
  });

  it('a sweep whose transaction runs out after its move puts the directory back (#1180)', async () => {
    await arrangePlugin(sha('1'));
    const dir = await agedDirectory(sha('a'));
    let movedAway = false;
    // Slow storage: the move is done, but the time is up before the commit.
    const slow = new Proxy(database, {
      get: (target, key) =>
        key === '$transaction'
          ? (work: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
              target.$transaction(
                async (tx) => {
                  const answer = await work(tx);
                  movedAway = !(await hasManifest(dir));
                  await setTimeout(1_000);
                  return answer;
                },
                { timeout: 500 },
              )
          : Reflect.get(target, key),
    });

    const result = await sweepService(slow).runSweep(new Date());

    expect(movedAway).toBe(true);
    expect(result.removedDirectories).toBe(0);
    expect(await hasManifest(dir)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${SLUG}/${sha('a')}`));
  });

  it('two sweeps and a re-post at once lose nothing that is named (#1180)', async () => {
    const plugin = await arrangePlugin(sha('1'));
    await new PluginArtifactStore(database).recordReceived(
      {
        sha256: sha('2'),
        slug: SLUG,
        version: '1.0.0',
        compressedBytes: 1,
        url: null,
        registrySlug: null,
        receivedById: 'e2e-admin',
        advisoryCheck: { outcome: 'NoLockfile' },
        advisoryStartedAt: new Date(),
      },
      new Date(),
    );
    await db.client.pluginProcessLoad.create({
      data: {
        processId: 'process-1',
        processRole: 'api',
        slug: SLUG,
        sha256: sha('3'),
        installedAt: plugin.installedAt,
      },
    });
    const named = [await agedDirectory(sha('1')), await agedDirectory(sha('2')), await agedDirectory(sha('3'))];

    for (let round = 0; round < ROUNDS; round += 1) {
      // An artifact nobody installed, long expired, and the copy its re-post extracted.
      const reposted = await agedDirectory(sha('a'));
      const extractDir = join(pluginsRoot, '.incoming', `round-${round}`);
      await mkdir(extractDir, { recursive: true });
      await writeFile(join(extractDir, 'manifest.json'), '{}');

      await Promise.all([
        sweepService().runSweep(new Date()),
        placePluginArtifactUnderLock(database, extractDir, pluginsRoot, SLUG, sha('a')),
        sweepService().runSweep(new Date()),
      ]);

      expect(await Promise.all([...named, reposted].map(hasManifest))).toEqual([true, true, true, true]);
    }

    expect(warn).not.toHaveBeenCalled();
  });
});
