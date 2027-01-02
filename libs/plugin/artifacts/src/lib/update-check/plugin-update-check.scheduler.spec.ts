import type { SystemActorScope } from '@bge/actor-context';
import type { DatabaseService, Plugin } from '@bge/database';
import { PluginCategory, PluginReleaseChannel, PluginScope } from '@bge/database';
import { NotificationsService } from '@bge/notifications-service';
import type { PluginGrantAuthorityService, PluginModuleOptions, PluginUpdateCheckCompletedEvent } from '@bge/plugin';
import {
  buildPluginModuleOptions,
  PluginInstallAuthorityError,
  PluginLifecycleNotFoundError,
  PluginLifecycleTombstonedError,
} from '@bge/plugin';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { PluginRegistryClient, PluginRegistryReadOutcome } from '../registry/plugin-registry.client';
import { PluginAdvisoryNotifier } from './plugin-advisory-notifier';
import type { PluginAuthorClient } from './plugin-author.client';
import { applyGuardedUpdate } from './plugin-row.fixture';
import {
  PLUGIN_UPDATE_CHECK_RELEASE_WAIT_MS,
  PLUGIN_UPDATE_CHECK_SHUTDOWN_WAIT_MS,
  PLUGIN_UPDATE_CHECK_TICK_MS,
  PluginUpdateCheckScheduler,
} from './plugin-update-check.scheduler';
import { PluginUpdateChecker } from './plugin-update-checker';

const ADMIN = 'admin-1';
const NOW = new Date('2026-12-27T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const AUTHOR_URL = 'https://updates.example.test/demo.json';

/** A manifest that asks its author, rewritten for `slug`, which it names throughout. */
const authored = (pollIntervalHours?: number, slug = 'acme.demo-sink'): Plugin['manifestJson'] =>
  JSON.parse(
    JSON.stringify(buildPluginManifest({ updateCheck: { url: AUTHOR_URL, pollIntervalHours } })).replaceAll(
      'acme.demo-sink',
      slug,
    ),
  ) as Plugin['manifestJson'];

const pluginRow = (overrides: Partial<Plugin> = {}): Plugin =>
  ({
    id: 'plugin-1',
    slug: 'acme.demo-sink',
    version: '1.2.0',
    category: PluginCategory.FeedbackSink,
    scope: PluginScope.Server,
    enabled: true,
    manifestJson: authored(undefined, overrides.slug),
    installedSha256: 'f'.repeat(64),
    installedAt: new Date('2026-12-01T00:00:00.000Z'),
    registrySlug: null,
    uninstalledAt: null,
    updateCheckEnabled: true,
    extraReleaseChannels: [],
    lastUpdateCheckAt: null,
    latestKnownVersion: null,
    latestKnownChannel: null,
    latestKnownUrl: null,
    latestKnownSha256: null,
    latestKnownRegistrySlug: null,
    latestKnownReleaseNotes: null,
    latestKnownBgeCompat: null,
    securityAdvisory: null,
    knownAdvisories: [],
    updateCheckProblems: [],
    ...overrides,
  }) as Plugin;

const OFFERED = {
  version: '1.3.0',
  tarballUrl: 'https://example.test/demo-1.3.0.tgz',
  sha256: 'a'.repeat(64),
};

/** Resolves when `release` is called, to hold a check in flight. */
const gate = () => {
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });

  return { opened, release: () => release() };
};

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('PluginUpdateCheckScheduler (#1099)', () => {
  let db: MockDatabaseService;
  let rows: Plugin[];
  let ask: jest.Mock;
  let emit: jest.Mock;
  let scope: { run: jest.Mock };
  let authority: { isServerAdmin: jest.Mock };
  let error: jest.SpyInstance;
  let warn: jest.SpyInstance;

  const stored = (id = 'plugin-1') => rows.find((candidate) => candidate.id === id) as Plugin;
  const offering = () => ({ kind: 'read', releases: { stable: OFFERED }, unreadable: [] });
  /** Each claim: a write of the stamp, on a plugin that is still installed. */
  const claims = () =>
    db.plugin.updateMany.mock.calls
      .map(([args]) => args as { data: Record<string, unknown>; where: Record<string, unknown> })
      .filter(({ data, where }) => Object.keys(data).join() === 'lastUpdateCheckAt' && 'uninstalledAt' in where);
  const checkedSlugs = () => ask.mock.calls.map(([, slug]) => slug as string);
  const events = () => emit.mock.calls.map(([, event]) => event as PluginUpdateCheckCompletedEvent);

  const scheduler = () => {
    const checker = new PluginUpdateChecker(
      db as unknown as DatabaseService,
      { ask } as unknown as PluginAuthorClient,
      { emit } as unknown as EventEmitter2,
      new PluginAdvisoryNotifier(
        db as unknown as DatabaseService,
        new NotificationsService(db as unknown as DatabaseService),
        buildPluginModuleOptions() as PluginModuleOptions,
      ),
      buildPluginModuleOptions() as PluginModuleOptions,
    );

    return new PluginUpdateCheckScheduler(
      db as unknown as DatabaseService,
      checker,
      { readSource: jest.fn<Promise<PluginRegistryReadOutcome>, []>() } as unknown as PluginRegistryClient,
      authority as unknown as PluginGrantAuthorityService,
      scope as unknown as SystemActorScope,
    );
  };

  beforeEach(() => {
    rows = [pluginRow()];
    db = createMockDatabaseService();
    // Each read hands out a copy, as a database does.
    db.plugin.findMany.mockImplementation((() =>
      Promise.resolve(
        rows.filter((row) => row.updateCheckEnabled && row.uninstalledAt === null).map((row) => ({ ...row })),
      )) as never);
    db.plugin.findUnique.mockImplementation((({ where }: { where: { id?: string; slug?: string } }) => {
      const row = rows.find((candidate) => candidate.id === where.id || candidate.slug === where.slug);

      return Promise.resolve(row === undefined ? null : { ...row });
    }) as never);
    db.plugin.updateMany.mockImplementation(((args: { data: object; where: { id: string } }) =>
      Promise.resolve(applyGuardedUpdate(stored(args.where.id), args))) as never);
    db.systemSetting.findUniqueOrThrow.mockResolvedValue({
      pluginReleaseChannels: [PluginReleaseChannel.Stable],
    } as never);
    db.pluginRegistrySource.findMany.mockResolvedValue([]);
    ask = jest.fn().mockImplementation(() => Promise.resolve(offering()));
    emit = jest.fn();
    scope = { run: jest.fn((_reason: string, fn: () => unknown) => fn()) };
    authority = { isServerAdmin: jest.fn().mockResolvedValue(true) };
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('which plugins are due', () => {
    const lastChecked = (ago: number) => new Date(NOW.getTime() - ago);
    const run = async (overrides: Partial<Plugin>) => {
      rows = [pluginRow(overrides)];

      return (await scheduler().runDue(NOW)).checked;
    };

    it.each([
      ['one never checked', {}, 1],
      [
        'one checked 23 h 55 min ago, within the slack of a day',
        { lastUpdateCheckAt: lastChecked(23 * HOUR + 55 * MINUTE) },
        1,
      ],
      ['not one checked 23 h 54 min ago', { lastUpdateCheckAt: lastChecked(23 * HOUR + 54 * MINUTE) }, 0],
      [
        "one past its author's interval of an hour",
        { manifestJson: authored(1), lastUpdateCheckAt: lastChecked(HOUR) },
        1,
      ],
      [
        "not one inside its author's interval of 48 hours",
        { manifestJson: authored(48), lastUpdateCheckAt: lastChecked(25 * HOUR) },
        0,
      ],
      [
        'one with an unreadable manifest after a day',
        { manifestJson: { nonsense: true }, lastUpdateCheckAt: lastChecked(24 * HOUR) },
        1,
      ],
      ['a switched-off plugin with its check on', { enabled: false }, 1],
      ['not one with its check off', { updateCheckEnabled: false }, 0],
      ['not an uninstalled one', { uninstalledAt: NOW }, 0],
    ] as [string, Partial<Plugin>, number][])('checks %s', async (_label, overrides, checked) => {
      await expect(run(overrides)).resolves.toBe(checked);
    });
  });

  describe('a scheduled run', () => {
    it('claims a plugin with the time of the run, and saves what the check finds', async () => {
      await expect(scheduler().runDue(NOW)).resolves.toEqual({ checked: 1 });

      expect(claims()).toEqual([
        {
          where: { id: 'plugin-1', uninstalledAt: null, updateCheckEnabled: true, lastUpdateCheckAt: null },
          data: { lastUpdateCheckAt: NOW },
        },
      ]);
      expect(stored().latestKnownVersion).toBe('1.3.0');
      expect(stored().lastUpdateCheckAt).toEqual(NOW);
    });

    // Both list the row before either claims it, as two api replicas can.
    it('lets only one of two replicas check a plugin', async () => {
      const [first, second] = [scheduler(), scheduler()];

      const [a, b] = await Promise.all([first.runDue(NOW), second.runDue(new Date(NOW.getTime() + 1))]);

      expect(a.checked + b.checked).toBe(1);
      expect(ask).toHaveBeenCalledTimes(1);
    });

    /** Changes the row once the run has listed it, before it is claimed. */
    const afterListing = (change: () => void) => {
      const list = db.plugin.findMany.getMockImplementation();
      db.plugin.findMany.mockImplementation((async (args: never) => {
        const listed = await list?.(args);
        change();

        return listed;
      }) as never);
    };

    it('works from the row as read after the claim', async () => {
      // Both times `lastUpdateCheckAt` is null, so the claim still matches.
      afterListing(() => Object.assign(stored(), { extraReleaseChannels: [PluginReleaseChannel.Beta] }));
      ask.mockResolvedValue({ kind: 'read', releases: { beta: OFFERED }, unreadable: [] });

      await scheduler().runDue(NOW);

      expect(stored().latestKnownVersion).toBe('1.3.0');
    });

    it.each<[string, Partial<Plugin>]>([
      ['switched off', { updateCheckEnabled: false }],
      ['uninstalled', { uninstalledAt: NOW }],
    ])('does not check a plugin %s after it was listed', async (_label, change) => {
      afterListing(() => Object.assign(stored(), change));

      await expect(scheduler().runDue(NOW)).resolves.toEqual({ checked: 0 });

      expect(ask).not.toHaveBeenCalled();
    });

    it('goes on with the others when one check fails', async () => {
      rows = [1, 2, 3].map((n) => pluginRow({ id: `plugin-${n}`, slug: `acme.demo-${n}` }));
      ask.mockImplementation((_url: string, slug: string) =>
        slug === 'acme.demo-2' ? Promise.reject(new TypeError('a defect')) : Promise.resolve(offering()),
      );

      await expect(scheduler().runDue(NOW)).resolves.toEqual({ checked: 2 });

      expect(error).toHaveBeenCalledWith(expect.stringContaining('acme.demo-2'));
    });

    // `isDue` reads the manifest, so a defect there is one plugin's too.
    it('goes on with the others when one plugin cannot even be judged due', async () => {
      const lastUpdateCheckAt = new Date(NOW.getTime() - 48 * HOUR);
      rows = [1, 2].map((n) => pluginRow({ id: `plugin-${n}`, slug: `acme.demo-${n}`, lastUpdateCheckAt }));
      const readManifest = PluginUpdateChecker.prototype.manifestOf;
      jest.spyOn(PluginUpdateChecker.prototype, 'manifestOf').mockImplementation(function (
        this: PluginUpdateChecker,
        plugin: Plugin,
      ) {
        if (plugin.slug === 'acme.demo-1') {
          throw new TypeError('a defect');
        }

        return readManifest.call(this, plugin);
      });

      await expect(scheduler().runDue(NOW)).resolves.toEqual({ checked: 1 });

      expect(checkedSlugs()).toEqual(['acme.demo-2']);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('acme.demo-1'));
    });

    it('checks no more than four plugins at once', async () => {
      rows = [1, 2, 3, 4, 5].map((n) => pluginRow({ id: `plugin-${n}`, slug: `acme.demo-${n}` }));
      const held = gate();
      ask.mockImplementation(() => held.opened.then(offering));

      const run = scheduler().runDue(NOW);
      await settle();
      expect(ask).toHaveBeenCalledTimes(4);

      held.release();

      await expect(run).resolves.toEqual({ checked: 5 });
    });

    it('does nothing while an earlier run is still going', async () => {
      const held = gate();
      ask.mockImplementation(() => held.opened.then(offering));
      const service = scheduler();

      const first = service.runDue(NOW);
      await settle();

      await expect(service.runDue(new Date(NOW.getTime() + 25 * HOUR))).resolves.toEqual({ checked: 0 });
      expect(db.plugin.findMany).toHaveBeenCalledTimes(1);

      held.release();
      await first;
    });
  });

  // Left stamped, the plugin would read as checked with nothing to report.
  describe('a check that fails after its claim', () => {
    const previous = new Date(NOW.getTime() - 48 * HOUR);
    const failing = () => Promise.reject(new TypeError('a defect'));
    const checkNow = () => scheduler().checkNow({ actorId: ADMIN, slug: 'acme.demo-sink' });

    beforeEach(() => {
      rows = [pluginRow({ lastUpdateCheckAt: previous })];
      ask.mockImplementationOnce(failing);
    });

    it('leaves the plugin due at the next run', async () => {
      const service = scheduler();

      await expect(service.runDue(NOW)).resolves.toEqual({ checked: 0 });
      expect(stored().lastUpdateCheckAt).toBeNull();

      await expect(service.runDue(new Date(NOW.getTime() + HOUR))).resolves.toEqual({ checked: 1 });
    });

    it('is thrown to the admin who asked, and leaves the plugin due', async () => {
      await expect(checkNow()).rejects.toThrow('a defect');

      expect(stored().lastUpdateCheckAt).toBeNull();
    });

    // The later check replaced the earlier one's stamp, so that stamp is no
    // time a check finished, whichever of the two ends first.
    it.each([
      ['the earlier failing first', [0, 1]],
      ['the later failing first', [1, 0]],
    ])('leaves the plugin due when two overlapping checks fail, %s', async (_label, order) => {
      const held = [gate(), gate()];
      ask.mockReset().mockImplementation(() => Promise.resolve(offering()));
      held.forEach(({ opened }) => ask.mockImplementationOnce(() => opened.then(failing)));
      const service = scheduler();
      const failure = () => service.checkNow({ actorId: ADMIN, slug: 'acme.demo-sink' }).catch((err: unknown) => err);
      const earlier = failure();
      await settle();
      const later = failure();
      await settle();

      for (const position of order) {
        held[position]?.release();
        await settle();
      }

      await expect(Promise.all([earlier, later])).resolves.toEqual([expect.any(TypeError), expect.any(TypeError)]);
      await expect(service.runDue(new Date())).resolves.toEqual({ checked: 1 });
    });

    it('leaves the stamp of a later check alone', async () => {
      const later = new Date(NOW.getTime() + HOUR);
      ask.mockReset().mockImplementation(() => {
        Object.assign(stored(), { lastUpdateCheckAt: later });

        return failing();
      });

      await expect(scheduler().runDue(NOW)).resolves.toEqual({ checked: 0 });

      expect(stored().lastUpdateCheckAt).toEqual(later);
    });

    it('is still the error thrown when its claim cannot be given back', async () => {
      const claim = db.plugin.updateMany.getMockImplementation();
      db.plugin.updateMany
        .mockImplementationOnce(claim as never)
        .mockRejectedValueOnce(new Error('connection reset') as never);

      await expect(checkNow()).rejects.toThrow('a defect');

      expect(error).toHaveBeenCalledWith(expect.stringContaining('could not be given back'));
    });

    it('covers a row that cannot be read back after the claim', async () => {
      ask.mockReset().mockImplementation(() => Promise.resolve(offering()));
      db.plugin.findUnique.mockRejectedValueOnce(new Error('connection reset'));

      await expect(scheduler().runDue(NOW)).resolves.toEqual({ checked: 0 });

      expect(ask).not.toHaveBeenCalled();
      expect(stored().lastUpdateCheckAt).toBeNull();
    });
  });

  describe('boot and hourly runs', () => {
    it('the boot run is in a system actor scope named for it, and boot does not wait for it', async () => {
      const held = gate();
      ask.mockImplementation(() => held.opened.then(offering));
      const service = scheduler();

      expect(service.onApplicationBootstrap()).toBeUndefined();
      await settle();

      expect(scope.run).toHaveBeenCalledWith('plugin-update-check', expect.any(Function));
      expect(stored().latestKnownVersion).toBeNull();

      held.release();
      await settle();

      expect(stored().latestKnownVersion).toBe('1.3.0');
    });

    it('logs a run that fails, and never throws it into Nest', async () => {
      db.plugin.findMany.mockRejectedValue(new Error('connection refused'));
      const service = scheduler();

      expect(() => service.onApplicationBootstrap()).not.toThrow();
      await expect(service.checkOnInterval()).resolves.toBeUndefined();
      await settle();

      expect(error).toHaveBeenCalled();
    });

    // The metadata `@Interval` writes, which `ScheduleModule` registers from.
    it('runs every hour, under the name of the schedule', () => {
      const handler = PluginUpdateCheckScheduler.prototype.checkOnInterval;

      expect(PLUGIN_UPDATE_CHECK_TICK_MS).toBe(HOUR);
      expect(Reflect.getMetadata('SCHEDULER_NAME', handler)).toBe('plugin-update-check');
      expect(Reflect.getMetadata('SCHEDULE_INTERVAL_OPTIONS', handler)).toEqual({ timeout: HOUR });
    });
  });

  describe('at shutdown', () => {
    it('starts no further check, and waits for those in flight', async () => {
      rows = [1, 2, 3, 4, 5].map((n) => pluginRow({ id: `plugin-${n}`, slug: `acme.demo-${n}` }));
      const held = gate();
      ask.mockImplementation(() => held.opened.then(offering));
      const service = scheduler();

      const run = service.runDue(NOW);
      await settle();
      let shutDown = false;
      const shutdown = service.beforeApplicationShutdown().then(() => {
        shutDown = true;
      });
      await settle();
      expect(shutDown).toBe(false);

      held.release();
      await shutdown;

      await expect(run).resolves.toEqual({ checked: 4 });
      expect(checkedSlugs()).not.toContain('demo-5');
      await expect(service.runDue(new Date(NOW.getTime() + 25 * HOUR))).resolves.toEqual({ checked: 0 });
    });

    it('stops waiting after five seconds, and says so', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'Date'] });
      const held = gate();
      ask.mockImplementation(() => held.opened.then(offering));
      const service = scheduler();
      const run = service.runDue(NOW);
      await settle();
      let shutDown = false;
      const shutdown = service.beforeApplicationShutdown().then(() => {
        shutDown = true;
      });

      await jest.advanceTimersByTimeAsync(PLUGIN_UPDATE_CHECK_SHUTDOWN_WAIT_MS - 1);
      expect(shutDown).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await shutdown;

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('stopped waiting for the plugin update check'));

      held.release();
      await run;
    });

    /** A run holding one check, then a shutdown that has given up on it. */
    const abandon = async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'Date'] });
      const held = gate();
      ask.mockImplementation(() => held.opened.then(offering));
      const service = scheduler();
      const run = service.runDue(NOW);
      await settle();
      const shutdown = service.beforeApplicationShutdown();
      await jest.advanceTimersByTimeAsync(PLUGIN_UPDATE_CHECK_SHUTDOWN_WAIT_MS);

      return { held, run, shutdown };
    };

    it('makes a plugin it gives up on due again, and that check saves nothing', async () => {
      rows = [pluginRow({ lastUpdateCheckAt: new Date(NOW.getTime() - 48 * HOUR) })];

      const { held, run, shutdown } = await abandon();
      await shutdown;
      expect(stored().lastUpdateCheckAt).toBeNull();

      held.release();
      await run;

      expect(stored().lastUpdateCheckAt).toBeNull();
      expect(stored().latestKnownVersion).toBeNull();
      expect(events()).toHaveLength(0);
    });

    it('does not wait for a database that will not take the claim back', async () => {
      const claim = db.plugin.updateMany.getMockImplementation();
      db.plugin.updateMany
        .mockImplementationOnce(claim as never)
        .mockImplementationOnce((() => new Promise(() => undefined)) as never);
      let shutDown = false;

      const { held, run, shutdown } = await abandon();
      void shutdown.then(() => {
        shutDown = true;
      });
      await jest.advanceTimersByTimeAsync(PLUGIN_UPDATE_CHECK_RELEASE_WAIT_MS - 1);
      expect(shutDown).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await shutdown;

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not make'));
      held.release();
      await run;
    });
  });

  describe('check now', () => {
    const checkNow = (service = scheduler(), slug = 'acme.demo-sink') => service.checkNow({ actorId: ADMIN, slug });

    it('checks a plugin at once, with the switch off, and answers what it left', async () => {
      rows = [pluginRow({ updateCheckEnabled: false, lastUpdateCheckAt: new Date(NOW.getTime() - MINUTE) })];

      const answer = await checkNow();

      expect(answer.outcome).toBe('saved');
      expect(answer.updateCheck).toEqual(
        expect.objectContaining({
          enabled: false,
          problems: [],
          lastCheckedAt: stored().lastUpdateCheckAt,
          available: expect.objectContaining({ version: '1.3.0' }),
        }),
      );
      // The event is the requesting admin's, so no system actor is put over it.
      expect(scope.run).not.toHaveBeenCalled();
      expect(events()).toHaveLength(1);
    });

    it('refuses a caller who is not a server admin before any read or request', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(checkNow()).rejects.toBeInstanceOf(PluginInstallAuthorityError);
      expect(db.plugin.findUnique).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    });

    it('refuses an unknown plugin and an uninstalled one', async () => {
      await expect(checkNow(scheduler(), 'acme.no-such-plugin')).rejects.toBeInstanceOf(PluginLifecycleNotFoundError);

      rows = [pluginRow({ uninstalledAt: NOW })];

      await expect(checkNow()).rejects.toBeInstanceOf(PluginLifecycleTombstonedError);
      expect(ask).not.toHaveBeenCalled();
    });

    it('refuses a plugin uninstalled during the check', async () => {
      ask.mockImplementation(() => {
        Object.assign(stored(), { uninstalledAt: NOW });

        return Promise.resolve(offering());
      });

      await expect(checkNow()).rejects.toBeInstanceOf(PluginLifecycleTombstonedError);
    });

    it('answers for a plugin whose stored manifest cannot be read', async () => {
      rows = [pluginRow({ manifestJson: { nonsense: true } })];

      const { updateCheck } = await checkNow();

      expect(updateCheck.problems.map((problem) => problem.code)).toEqual(['PLUGIN_UPDATE_CHECK_MANIFEST_UNREADABLE']);
      expect(updateCheck.authorHost).toBeNull();
    });

    // Both claims carry one clock reading, the worst case for telling them apart.
    it('saves only the later of two overlapping checks, and announces once', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'], now: NOW });
      const first = gate();
      const advised = () => ({
        kind: 'read',
        releases: { stable: { ...OFFERED, securityAdvisory: 'Fixes a leak.' } },
        unreadable: [],
      });
      ask.mockImplementation(() => Promise.resolve(advised()));
      ask.mockImplementationOnce(() => first.opened.then(advised));
      db.user.findMany.mockResolvedValue([{ id: 'admin-1' }, { id: 'admin-2' }] as never);
      db.notification.findMany.mockResolvedValue([]);
      const service = scheduler();

      const earlier = checkNow(service);
      await settle();
      const later = await checkNow(service);

      first.release();

      expect(later.outcome).toBe('saved');
      await expect(earlier).resolves.toEqual(expect.objectContaining({ outcome: 'superseded' }));
      expect(events()).toHaveLength(1);
      // One write of one row for each server admin.
      expect(db.notification.createMany).toHaveBeenCalledTimes(1);
      expect(db.notification.createMany.mock.calls[0]?.[0]?.data).toHaveLength(2);
      expect(stored().latestKnownVersion).toBe('1.3.0');
      expect(stored().lastUpdateCheckAt).not.toBeNull();
    });

    it('gives each of three claims in one millisecond its own stamp', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate'], now: NOW });
      const service = scheduler();

      await checkNow(service);
      await checkNow(service);
      await checkNow(service);

      expect(claims().map(({ data }) => data['lastUpdateCheckAt'])).toEqual(
        [0, 1, 2].map((ms) => new Date(NOW.getTime() + ms)),
      );
    });

    it('answers superseded, without asking, when another check claims the plugin first', async () => {
      const claim = db.plugin.updateMany.getMockImplementation();
      db.plugin.updateMany.mockImplementationOnce(((args: never) => {
        Object.assign(stored(), { lastUpdateCheckAt: NOW });

        return claim?.(args);
      }) as never);

      await expect(checkNow()).resolves.toEqual(expect.objectContaining({ outcome: 'superseded' }));
      expect(ask).not.toHaveBeenCalled();
    });
  });
});
