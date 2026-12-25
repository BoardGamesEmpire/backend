import type { PluginActorScope, SystemActorScope } from '@bge/actor-context';
import type { DatabaseService, Plugin } from '@bge/database';
import { PluginCategory, PluginExecutionMode, PluginScope } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { PluginArtifactDirectory, PluginContext } from '@boardgamesempire/plugin-contract';
import { buildPluginArtifactSha256 as sha } from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { validatePluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import type { PluginConfigService } from '../config/plugin-config.service';
import type { PluginContextFactory } from '../context/plugin-context.factory';
import { PluginLoadFailedEvent } from '../events/plugin.events';
import { PluginExecutionPolicy } from '../execution/plugin-execution-policy.service';
import type { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import { InProcessPluginStarter } from './in-process.starter';
import type { PluginDirectoryResolverService } from './plugin-directory-resolver.service';
import { PluginInstanceRegistry } from './plugin-instance-registry';
import type { PluginLoadRecorder } from './plugin-load-recorder.service';
import { PluginLoaderService } from './plugin-loader.service';

jest.mock('@boardgamesempire/plugin-manifest', () => ({
  validatePluginManifest: jest.fn(),
  isPlainJsonObject: jest.requireActual('@boardgamesempire/plugin-manifest').isPlainJsonObject,
  PLUGIN_SETTINGS_PARTS: jest.requireActual('@boardgamesempire/plugin-manifest').PLUGIN_SETTINGS_PARTS,
  PLUGIN_SLUG_PATTERN: /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
}));

/**
 * The C3 loader deltas (#59): `restartRequired` clearing on the boot
 * that loads the activated version, the advisory disk-version comparison
 * behind it, and the tombstone predicate on the boot query. The
 * broader load/quarantine matrix lives in `plugin-loader.service.spec.ts`.
 */
describe('PluginLoaderService — restart-required and tombstones', () => {
  // The fields the boot check of the server's settings reads (#697).
  const manifest = {
    slug: 'demo-sink',
    version: '1.3.0',
    scope: 'server',
    config: { server: { schema: { type: 'object' }, secrets: [] } },
    events: { subscribes: [], emits: [] },
  } as unknown as PluginManifest;
  const options = buildPluginModuleOptions();

  let workDir: string;
  let db: MockDatabaseService;
  let directories: jest.Mocked<Pick<PluginDirectoryResolverService, 'resolve'>>;
  let importer: jest.Mocked<{ importModule(entrypointPath: string): Promise<Record<string, unknown>> }>;
  let registry: PluginInstanceRegistry;
  let emitter: jest.Mocked<Pick<EventEmitter2, 'emit'>>;
  let loader: PluginLoaderService;
  let separateProcess: { start: jest.Mock };

  const INSTALLED_AT = new Date('2026-10-01T00:00:00Z');
  const context: PluginContext = {} as PluginContext;
  const validateMock = validatePluginManifest as jest.MockedFunction<typeof validatePluginManifest>;

  /**
   * The guard on clearing the restart notice: the living install, artifact and
   * execution mode this process loaded (#1180). FeedbackSink runs in-process
   * by default, so no override and an in-process one name the same mode.
   */
  const loadedAs = {
    id: 'plugin-1',
    uninstalledAt: null,
    installedSha256: 'a'.repeat(64),
    installedAt: INSTALLED_AT,
    OR: [{ executionModeOverride: null }, { executionModeOverride: PluginExecutionMode.InProcess }],
  };

  const failureCleared = { loadFailed: false, loadError: null };

  const makePluginRow = (overrides: Partial<Plugin> = {}): Plugin =>
    ({
      id: 'plugin-1',
      slug: 'demo-sink',
      version: '1.3.0',
      category: PluginCategory.FeedbackSink,
      scope: PluginScope.Server,
      enabled: true,
      installedSha256: sha('a'),
      installedAt: INSTALLED_AT,
      manifestJson: { slug: 'demo-sink' },
      config: {},
      loadFailed: false,
      loadError: null,
      restartRequired: false,
      uninstalledAt: null,
      executionModeOverride: null,
      ...overrides,
    }) as Plugin;

  const scaffoldDirectory = async (slug: string, diskVersion: string | null): Promise<PluginArtifactDirectory> => {
    const rootDir = join(workDir, slug);
    await mkdir(join(rootDir, 'dist'), { recursive: true });
    await writeFile(join(rootDir, 'package.json'), JSON.stringify({ exports: './dist/index.js' }));
    await writeFile(
      join(rootDir, 'manifest.json'),
      diskVersion === null ? 'not json' : JSON.stringify({ slug, version: diskVersion }),
    );
    await writeFile(join(rootDir, 'dist', 'index.js'), '// entrypoint');

    return {
      slug,
      sha256: sha('a'),
      rootDir,
      manifestPath: join(rootDir, 'manifest.json'),
      packageJsonPath: join(rootDir, 'package.json'),
    };
  };

  beforeEach(async () => {
    workDir = await realpath(await mkdtemp(join(tmpdir(), 'bge-loader-c3-')));
    db = createMockDatabaseService();
    db.$transaction.mockImplementation((cb) => cb(db));
    db.plugin.updateMany.mockResolvedValue({ count: 1 });
    db.plugin.update.mockResolvedValue(makePluginRow());
    directories = { resolve: jest.fn() } as unknown as jest.Mocked<Pick<PluginDirectoryResolverService, 'resolve'>>;
    importer = { importModule: jest.fn().mockResolvedValue({ default: () => ({}) }) };
    registry = new PluginInstanceRegistry();
    emitter = { emit: jest.fn() } as unknown as jest.Mocked<Pick<EventEmitter2, 'emit'>>;
    validateMock.mockReturnValue({
      manifest,
      permissionChecks: [],
      declaredPermissions: [],
      externalPermissionChecks: [],
      warnings: [],
    });

    separateProcess = { start: jest.fn() };
    const recorder = {
      record: jest.fn().mockResolvedValue(true),
      markReady: jest.fn().mockResolvedValue(undefined),
    };
    const contextFactory = { create: jest.fn().mockReturnValue(context) };
    const configService = { prime: jest.fn(), evict: jest.fn() };
    const secretSnapshots = { prime: jest.fn().mockResolvedValue(undefined), evict: jest.fn() };
    const systemActorScope = { run: jest.fn(<T>(_reason: string, fn: () => T): T => fn()) };
    const pluginActorScope = {
      run: jest.fn(<T>(_pluginId: string, _unit: unknown, _reason: string, fn: () => T): T => fn()),
    };

    loader = new PluginLoaderService(
      db as unknown as DatabaseService,
      directories as unknown as PluginDirectoryResolverService,
      new InProcessPluginStarter(pluginActorScope as unknown as PluginActorScope, (entrypointPath) =>
        importer.importModule(entrypointPath),
      ),
      separateProcess,
      contextFactory as unknown as PluginContextFactory,
      registry,
      configService as unknown as PluginConfigService,
      secretSnapshots as unknown as PluginSecretSnapshotService,
      new PluginConfigSchemaService(),
      emitter as unknown as EventEmitter2,
      systemActorScope as unknown as SystemActorScope,
      recorder as unknown as PluginLoadRecorder,
      new PluginExecutionPolicy(new Set(), '26.14.0'),
      options,
    );
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
    jest.clearAllMocks();
  });

  it('queries only enabled, non-tombstoned rows', async () => {
    db.plugin.findMany.mockResolvedValue([]);

    await loader.loadAllEnabled();

    expect(db.plugin.findMany).toHaveBeenCalledWith({
      where: { enabled: true, uninstalledAt: null, category: { in: Object.values(PluginCategory) } },
    });
  });

  it('clears restartRequired on the boot that loads the matching disk version', async () => {
    const plugin = makePluginRow({ restartRequired: true });
    db.plugin.findMany.mockResolvedValue([plugin]);
    directories.resolve.mockResolvedValue(await scaffoldDirectory('demo-sink', '1.3.0'));

    await loader.loadAllEnabled();

    expect(registry.has('demo-sink')).toBe(true);
    expect(db.plugin.updateMany).toHaveBeenCalledWith({
      where: loadedAs,
      data: { restartRequired: false },
    });
  });

  // An update or an override during the load owes a restart, but the plugin
  // still loaded, so each flag is cleared on its own terms (#1180).
  it('clears the restart notice and the stale failure each under a guard of its own (#1180)', async () => {
    const plugin = makePluginRow({ restartRequired: true, loadFailed: true, loadError: 'old failure' });
    db.plugin.findMany.mockResolvedValue([plugin]);
    directories.resolve.mockResolvedValue(await scaffoldDirectory('demo-sink', '1.3.0'));

    await loader.loadAllEnabled();

    expect(db.plugin.update).not.toHaveBeenCalled();
    expect(db.plugin.updateMany.mock.calls).toEqual([
      [
        {
          where: { id: 'plugin-1', installedAt: INSTALLED_AT, enabled: true, uninstalledAt: null },
          data: failureCleared,
        },
      ],
      [{ where: loadedAs, data: { restartRequired: false } }],
    ]);
  });

  it.each([
    ['restart notice', 'restartRequired', 'recovered from a prior load failure', 'restartRequired cleared'],
    ['stale failure', 'loadFailed', 'restartRequired cleared', 'recovered from a prior load failure'],
  ])(
    'a %s the row keeps does not keep the other flag, nor claim to be cleared (#1180)',
    async (_what, kept, said, unsaid) => {
      db.plugin.findMany.mockResolvedValue([
        makePluginRow({ restartRequired: true, loadFailed: true, loadError: 'old failure' }),
      ]);
      db.plugin.updateMany.mockImplementation((async ({ data }: { data: object }) => ({
        count: kept in data ? 0 : 1,
      })) as never);
      directories.resolve.mockResolvedValue(await scaffoldDirectory('demo-sink', '1.3.0'));
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

      await loader.loadAllEnabled();

      expect(registry.has('demo-sink')).toBe(true);
      expect(log).toHaveBeenCalledWith(expect.stringContaining(said));
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining(unsaid));
      log.mockRestore();
    },
  );

  // An update approved, an uninstall, or a change of execution mode while
  // this process loaded the plugin asks for a restart of its own. A new
  // override that keeps the mode asks for none, so it keeps no notice either.
  it.each<[PluginExecutionMode | null, object[]]>([
    [null, loadedAs.OR],
    [PluginExecutionMode.InProcess, loadedAs.OR],
    [PluginExecutionMode.SeparateProcess, [{ executionModeOverride: PluginExecutionMode.SeparateProcess }]],
  ])(
    'clears restartRequired only while the row names what this process loaded, with the override %s (#1180)',
    async (executionModeOverride, sameMode) => {
      db.plugin.findMany.mockResolvedValue([makePluginRow({ restartRequired: true, executionModeOverride })]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory('demo-sink', '1.3.0'));
      separateProcess.start.mockResolvedValue({ product: {}, dispose: jest.fn() });

      await loader.loadAllEnabled();

      expect(db.plugin.updateMany.mock.calls.map(([{ where }]) => where)).toStrictEqual([
        { ...loadedAs, OR: sameMode },
      ]);
    },
  );

  it('says nothing was cleared when the row moved on during the load (#1180)', async () => {
    db.plugin.findMany.mockResolvedValue([makePluginRow({ restartRequired: true })]);
    db.plugin.updateMany.mockResolvedValue({ count: 0 });
    directories.resolve.mockResolvedValue(await scaffoldDirectory('demo-sink', '1.3.0'));
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

    await loader.loadAllEnabled();

    expect(registry.has('demo-sink')).toBe(true);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('restartRequired cleared'));
    log.mockRestore();
  });

  it('writes nothing after a clean load with neither flag set', async () => {
    db.plugin.findMany.mockResolvedValue([makePluginRow()]);
    directories.resolve.mockResolvedValue(await scaffoldDirectory('demo-sink', '1.3.0'));

    await loader.loadAllEnabled();

    expect(registry.has('demo-sink')).toBe(true);
    expect(db.plugin.update).not.toHaveBeenCalled();
    expect(db.plugin.updateMany).not.toHaveBeenCalled();
  });

  /**
   * Every plugin artifact has a directory of its own, named by its checksum
   * (#224), so the directory a row's installedSha256 names holds exactly the
   * version the row activated. Another version there is drift — activated in
   * the database with the code never placed, or a directory edited by hand —
   * so the plugin is quarantined before any of its code is imported.
   */
  describe('a disk version that does not match the row quarantines the plugin (#224)', () => {
    const quarantineWrite = () =>
      (db.plugin.update.mock.calls as [{ data: Record<string, unknown> }][]).find(
        ([args]) => args.data['loadFailed'] === true,
      )?.[0];

    /** The guard of the switch-off write: the loader switches the plugin off only while it is still on. */
    const switchOffGuard = () => db.plugin.updateMany.mock.calls[0]?.[0]?.where;

    it('quarantines when the artifact directory holds another version, without importing it', async () => {
      db.plugin.findMany.mockResolvedValue([makePluginRow({ version: '1.1.0', restartRequired: true })]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory('demo-sink', '1.0.0'));

      await loader.loadAllEnabled();

      expect(importer.importModule).not.toHaveBeenCalled();
      expect(registry.has('demo-sink')).toBe(false);
      expect(switchOffGuard()).toEqual(expect.objectContaining({ id: 'plugin-1', enabled: true }));
      expect(quarantineWrite()?.data).toEqual({
        loadFailed: true,
        loadError: expect.stringContaining('holds v1.0.0, but its version on record is v1.1.0'),
      });
      expect(emitter.emit).toHaveBeenCalledWith(PluginLoadFailedEvent.eventName, expect.anything());
    });

    it('quarantines when the on-disk manifest is unreadable', async () => {
      db.plugin.findMany.mockResolvedValue([makePluginRow({ restartRequired: true })]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory('demo-sink', null));

      await loader.loadAllEnabled();

      expect(importer.importModule).not.toHaveBeenCalled();
      expect(quarantineWrite()?.data).toEqual({
        loadFailed: true,
        loadError: expect.stringContaining('holds a manifest with no readable version'),
      });
    });

    it('quarantines when the on-disk manifest names no version string', async () => {
      db.plugin.findMany.mockResolvedValue([makePluginRow()]);
      const directory = await scaffoldDirectory('demo-sink', '1.3.0');
      await writeFile(directory.manifestPath, JSON.stringify({ slug: 'demo-sink', version: 130 }));
      directories.resolve.mockResolvedValue(directory);

      await loader.loadAllEnabled();

      expect(importer.importModule).not.toHaveBeenCalled();
      expect(quarantineWrite()?.data).toEqual(
        expect.objectContaining({ loadError: expect.stringContaining('holds a manifest with no readable version') }),
      );
    });

    it('quarantines a mismatch even when restartRequired is false', async () => {
      db.plugin.findMany.mockResolvedValue([makePluginRow()]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory('demo-sink', '9.9.9'));

      await loader.loadAllEnabled();

      expect(importer.importModule).not.toHaveBeenCalled();
      expect(registry.has('demo-sink')).toBe(false);
      expect(quarantineWrite()?.data).toEqual(expect.objectContaining({ loadFailed: true }));
      expect(switchOffGuard()).toEqual(expect.objectContaining({ enabled: true }));
    });
  });
});
