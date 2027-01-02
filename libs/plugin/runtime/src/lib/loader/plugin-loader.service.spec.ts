import type { PluginActorScope, SystemActorScope } from '@bge/actor-context';
import type { DatabaseService, Plugin } from '@bge/database';
import {
  PluginCategory,
  PluginExecutionMode,
  PluginGrantScope,
  PluginNotRunningReason,
  PluginScope,
  Prisma,
} from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { PluginArtifactDirectory, PluginContext } from '@boardgamesempire/plugin-contract';
import { PluginEvent, buildPluginArtifactSha256 as sha } from '@boardgamesempire/plugin-contract';
import type { PluginManifest, PluginManifestValidationResult } from '@boardgamesempire/plugin-manifest';
import { validatePluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import type { PluginConfigService } from '../config/plugin-config.service';
import type { PluginContextFactory } from '../context/plugin-context.factory';
import { PluginUnitSwitchedOffEvent } from '../events/consent-unit.events';
import { PluginLoadFailedEvent } from '../events/plugin.events';
import { PluginExecutionPolicy } from '../execution/plugin-execution-policy.service';
import type { PluginModuleOptions } from '../plugin-module.options';
import type { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import { InProcessPluginStarter } from './in-process.starter';
import { PluginProcessProductMissingError, PluginsRootWildcardError } from './loader.errors';
import type { LoadedPlugin } from './plugin-definition';
import type { PluginDirectoryResolverService } from './plugin-directory-resolver.service';
import { PluginInstanceRegistry } from './plugin-instance-registry';
import type { PluginLoadRecorder } from './plugin-load-recorder.service';
import { PLUGIN_BOOT_LOAD_PASSES, PluginLoaderService } from './plugin-loader.service';
import type { PluginStarter } from './plugin-starter';

/** Stands in for the in-process starter's import of a plugin's entrypoint. */
interface ModuleImporter {
  importModule(entrypointPath: string): Promise<Record<string, unknown>>;
}

jest.mock('@boardgamesempire/plugin-manifest', () => ({
  ...jest.requireActual('@boardgamesempire/plugin-manifest'),
  validatePluginManifest: jest.fn(),
}));

describe('PluginLoaderService', () => {
  // The fields the boot check reads (#697): the server part whose schema the
  // server's document is judged against (#581), and the scope the rule asks
  // about.
  const manifest = {
    slug: 'acme.demo-sink',
    version: '1.2.3',
    scope: 'server',
    config: { server: { schema: { type: 'object' }, secrets: [] } },
    events: { subscribes: [], emits: [] },
    network: { outboundDomains: [] },
  } as unknown as PluginManifest;
  const options = buildPluginModuleOptions({ bgeVersion: '0.1.0' });

  let workDir: string;
  let db: MockDatabaseService;
  let directories: jest.Mocked<Pick<PluginDirectoryResolverService, 'resolve'>>;
  let importer: jest.Mocked<ModuleImporter>;
  let separateProcess: jest.Mocked<PluginStarter>;
  let contextFactory: jest.Mocked<Pick<PluginContextFactory, 'create'>>;
  let registry: PluginInstanceRegistry;
  let configService: jest.Mocked<Pick<PluginConfigService, 'prime' | 'evict'>>;
  let secretSnapshots: jest.Mocked<Pick<PluginSecretSnapshotService, 'prime' | 'evict'>>;
  let configSchema: PluginConfigSchemaService;
  let emitter: jest.Mocked<Pick<EventEmitter2, 'emit'>>;
  let systemActorScope: jest.Mocked<Pick<SystemActorScope, 'run'>>;
  let pluginActorScope: jest.Mocked<Pick<PluginActorScope, 'run'>>;
  let recorder: jest.Mocked<Pick<PluginLoadRecorder, 'record' | 'markReady' | 'recordNotRunning'>>;
  let loader: PluginLoaderService;

  const context: PluginContext = {} as PluginContext;
  const validateMock = validatePluginManifest as jest.MockedFunction<typeof validatePluginManifest>;

  /** When every row `makePluginRow` makes was installed, unless a case says otherwise. */
  const INSTALLED_AT = new Date('2026-10-01T00:00:00Z');

  /** The quarantine's guard on the copy that failed: its row, install and artifact, not uninstalled (#1094, #197). */
  const copyGuard = (id: string, installedAt = INSTALLED_AT) => ({
    id,
    installedSha256: 'a'.repeat(64),
    installedAt,
    uninstalledAt: null,
  });

  const makePluginRow = (overrides: Partial<Plugin> = {}): Plugin =>
    ({
      id: 'plugin-1',
      slug: 'acme.demo-sink',
      version: '1.2.3',
      category: PluginCategory.FeedbackSink,
      scope: PluginScope.Server,
      enabled: true,
      installedSha256: 'a'.repeat(64),
      installedAt: INSTALLED_AT,
      manifestJson: { slug: 'acme.demo-sink' },
      config: { apiKey: 'k' },
      loadFailed: false,
      loadError: null,
      restartRequired: false,
      executionModeOverride: null,
      ...overrides,
    }) as Plugin;

  /** What the loader asks the recorder to record for a row whose checksum is `a…`. */
  const loadOf = (row: Plugin) => ({
    installedAt: row.installedAt,
    pluginId: row.id,
    sha256: sha('a'),
    slug: row.slug,
  });

  /** The guard on clearing a load failure: this install, living and still switched on. */
  const stillOn = (row: Plugin) => ({ id: row.id, installedAt: INSTALLED_AT, enabled: true, uninstalledAt: null });

  /** Scaffolds a real on-disk plugin dir so descriptor reading + entrypoint resolution run unmocked. */
  const scaffoldDirectory = async (slug: string): Promise<PluginArtifactDirectory> => {
    const rootDir = join(workDir, slug);
    await mkdir(join(rootDir, 'dist'), { recursive: true });
    await writeFile(join(rootDir, 'package.json'), JSON.stringify({ exports: './dist/index.js' }));
    // The C3 disk-version containment check compares this against
    // Plugin.version — the scaffold must describe the version the row claims.
    await writeFile(join(rootDir, 'manifest.json'), JSON.stringify({ slug, version: '1.2.3' }));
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
    // realpath so importer-path assertions survive a symlinked tmpdir
    workDir = await realpath(await mkdtemp(join(tmpdir(), 'bge-loader-')));
    db = createMockDatabaseService();
    db.$transaction.mockImplementation((cb) => cb(db));
    db.plugin.updateMany.mockResolvedValue({ count: 1 });
    db.plugin.update.mockResolvedValue(makePluginRow({ enabled: false, loadFailed: true }));
    directories = { resolve: jest.fn() } as unknown as jest.Mocked<Pick<PluginDirectoryResolverService, 'resolve'>>;
    importer = { importModule: jest.fn() };
    separateProcess = { start: jest.fn() };
    contextFactory = { create: jest.fn().mockReturnValue(context) } as unknown as jest.Mocked<
      Pick<PluginContextFactory, 'create'>
    >;
    registry = new PluginInstanceRegistry();
    configService = { prime: jest.fn(), evict: jest.fn() } as unknown as jest.Mocked<
      Pick<PluginConfigService, 'prime' | 'evict'>
    >;
    secretSnapshots = { prime: jest.fn().mockResolvedValue(undefined), evict: jest.fn() };
    configSchema = new PluginConfigSchemaService();
    emitter = { emit: jest.fn() } as unknown as jest.Mocked<Pick<EventEmitter2, 'emit'>>;
    systemActorScope = {
      run: jest.fn(<T>(_reason: string, fn: () => T): T => fn()),
    } as unknown as jest.Mocked<Pick<SystemActorScope, 'run'>>;
    pluginActorScope = {
      run: jest.fn(<T>(_pluginId: string, _unit: unknown, _reason: string, fn: () => T): T => fn()),
    } as unknown as jest.Mocked<Pick<PluginActorScope, 'run'>>;
    recorder = {
      record: jest.fn().mockResolvedValue(true),
      markReady: jest.fn().mockResolvedValue(undefined),
      recordNotRunning: jest.fn().mockResolvedValue(undefined),
    };
    validateMock.mockReturnValue({
      manifest,
      permissionChecks: [],
      declaredPermissions: [],
      externalPermissionChecks: [],
      warnings: [],
    });

    loader = buildLoader(options);
  });

  /** No category runs apart and Node.js is new enough, unless a spec says otherwise. */
  const defaultPolicy = new PluginExecutionPolicy(new Set(), '26.14.0');

  const buildLoader = (
    loaderOptions: PluginModuleOptions,
    executionPolicy: PluginExecutionPolicy = defaultPolicy,
  ): PluginLoaderService =>
    new PluginLoaderService(
      db as unknown as DatabaseService,
      directories as unknown as PluginDirectoryResolverService,
      // The real in-process starter over a stand-in import, so the specs
      // below see the factory invoked and disposed as the plugin (#197).
      new InProcessPluginStarter(pluginActorScope as unknown as PluginActorScope, (entrypointPath) =>
        importer.importModule(entrypointPath),
      ),
      separateProcess,
      contextFactory as unknown as PluginContextFactory,
      registry,
      configService as unknown as PluginConfigService,
      secretSnapshots as unknown as PluginSecretSnapshotService,
      configSchema,
      emitter as unknown as EventEmitter2,
      systemActorScope as unknown as SystemActorScope,
      recorder as unknown as PluginLoadRecorder,
      executionPolicy,
      loaderOptions,
    );

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
    jest.clearAllMocks();
  });

  describe('happy path', () => {
    it('loads an enabled plugin: validates the manifest, resolves, imports, and registers enabled', async () => {
      const row = makePluginRow();
      const instance = { sink: true };
      const factory = jest.fn().mockReturnValue(instance);
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: factory });

      await loader.loadAllEnabled();

      expect(db.plugin.findMany).toHaveBeenCalledWith({
        where: { enabled: true, uninstalledAt: null, category: { in: Object.values(PluginCategory) } },
      });
      expect(validateMock).toHaveBeenCalledWith(row.manifestJson, { bgeVersion: '0.1.0', defaultLocale: 'en' });
      expect(importer.importModule).toHaveBeenCalledWith(join(workDir, row.slug, 'dist', 'index.js'));
      expect(factory).toHaveBeenCalledWith(context);
      expect(registry.isEnabled(row.slug)).toBe(true);
      expect(registry.resolve(row.slug)).toEqual(
        expect.objectContaining({
          pluginId: row.id,
          slug: row.slug,
          category: PluginCategory.FeedbackSink,
          scope: PluginScope.Server,
          manifest,
          instance,
        }),
      );
    });

    // The import scan and bge-plugin accept such a file, as npm and Node.js do (#1855).
    it('loads a plugin whose package.json starts with a byte order mark (#1855)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      const directory = await scaffoldDirectory(row.slug);
      await writeFile(directory.packageJsonPath, '\uFEFF{"exports":"./dist/index.js"}');
      directories.resolve.mockResolvedValue(directory);
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      expect(importer.importModule).toHaveBeenCalledWith(join(workDir, row.slug, 'dist', 'index.js'));
      expect(registry.isEnabled(row.slug)).toBe(true);
    });

    // A CommonJS entrypoint imported as ESM wraps its own `default` once more (#197).
    it('loads a plugin whose factory sits under a CommonJS double default (#197)', async () => {
      const row = makePluginRow();
      const instance = { sink: true };
      const factory = jest.fn().mockReturnValue(instance);
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: { default: factory } });

      await loader.loadAllEnabled();

      expect(factory).toHaveBeenCalledWith(context);
      expect(registry.resolve(row.slug)).toEqual(expect.objectContaining({ instance }));
    });

    it('registers the plugin with the install it loaded, as the row names it (#1083)', async () => {
      const row = makePluginRow({ installedAt: new Date('2026-11-02T08:30:00Z') });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      expect(registry.resolve(row.slug).installedAt).toEqual(new Date('2026-11-02T08:30:00Z'));
    });

    // The context counts the plugin's activity under the install it serves,
    // so a flush after a reinstall can leave this install's counts out (#67).
    it('builds the plugin context for the install it loaded (#67)', async () => {
      const row = makePluginRow({ installedAt: new Date('2026-11-02T08:30:00Z') });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      expect(contextFactory.create).toHaveBeenCalledWith(
        expect.objectContaining({ pluginId: row.id, installedAt: new Date('2026-11-02T08:30:00Z') }),
      );
    });

    it('primes the config snapshot BEFORE invoking the factory', async () => {
      const order: string[] = [];
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      configService.prime.mockImplementation(() => {
        order.push('prime');
      });
      importer.importModule.mockResolvedValue({
        default: jest.fn(() => {
          order.push('factory');
          return {};
        }),
      });

      await loader.loadAllEnabled();

      expect(configService.prime).toHaveBeenCalledWith(row.slug, row.config);
      expect(order).toEqual(['prime', 'factory']);
    });

    // A plugin reading a secret during construction sees it (#581).
    it('primes the server secrets snapshot BEFORE invoking the factory, from the manifest it loads (#581)', async () => {
      const order: string[] = [];
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      secretSnapshots.prime.mockImplementation(async () => {
        await Promise.resolve();
        order.push('prime secrets');
      });
      importer.importModule.mockResolvedValue({
        default: jest.fn(() => {
          order.push('factory');
          return {};
        }),
      });

      await loader.loadAllEnabled();

      expect(secretSnapshots.prime).toHaveBeenCalledWith({ slug: row.slug, pluginId: row.id, manifest });
      expect(order).toEqual(['prime secrets', 'factory']);
    });

    it('invokes the factory inside a plugin-actor scope for the plugin being loaded', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      expect(pluginActorScope.run).toHaveBeenCalledWith(
        row.id,
        { scopeType: 'Server' },
        'plugin-boot-load',
        expect.any(Function),
      );
    });

    it('awaits an async factory', async () => {
      const row = makePluginRow();
      const instance = { async: true };
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockResolvedValue(instance) });

      await loader.loadAllEnabled();

      expect(registry.resolve(row.slug).instance).toBe(instance);
    });

    it('resolves the artifact directory the row installed, by slug and checksum (#224)', async () => {
      const row = makePluginRow({ installedSha256: 'c'.repeat(64) });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      // A staged update's artifact sits beside the installed one; the row's
      // installedSha256 is what says which of them is running.
      expect(directories.resolve).toHaveBeenCalledWith('acme.demo-sink', 'c'.repeat(64));
    });

    it('clears stale failure flags when a previously quarantined plugin loads cleanly after re-enable', async () => {
      const row = makePluginRow({ loadFailed: true, loadError: 'old failure' });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: stillOn(row),
        data: { loadFailed: false, loadError: null },
      });
    });

    // A plugin in a separate process can crash its way into a new quarantine
    // while a slow write of its record holds up the end of its load. That
    // quarantine's failure is the one a server admin must see (#197).
    it('clears a failure only while the row is still switched on, and logs no recovery when it is not', async () => {
      const row = makePluginRow({ loadFailed: true, loadError: 'old failure' });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

      await loader.loadAllEnabled();

      expect(db.plugin.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: stillOn(row) }));
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('recovered from a prior load failure'));
      expect(registry.isEnabled(row.slug)).toBe(true);
      log.mockRestore();
    });

    it('is idempotent: a second run skips already-registered plugins without re-importing or quarantining', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();
      await loader.loadAllEnabled();

      expect(importer.importModule).toHaveBeenCalledTimes(1);
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(registry.isEnabled(row.slug)).toBe(true);
    });

    // A second pass that started while the first still loaded would find the
    // slug unregistered too, load a second copy, and quarantine the plugin
    // when the registry refused it. A plugin in a separate process takes
    // seconds to load (#197).
    it('runs a pass started while another loads once that one has ended, so the plugin loads once (#197)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      let imported!: (namespace: Record<string, unknown>) => void;
      let importing!: () => void;
      const reachedImport = new Promise<void>((reached) => {
        importing = reached;
      });
      importer.importModule.mockImplementation(() => {
        importing();

        return new Promise((resolveImport) => {
          imported = resolveImport;
        });
      });

      const first = loader.loadAllEnabled();
      const second = loader.loadAllEnabled();
      // The first pass reads the plugin's files before it imports, and a
      // second that ran beside it would be reading them too: it must not
      // have read the rows yet.
      await reachedImport;

      expect(db.plugin.findMany).toHaveBeenCalledTimes(1);

      imported({ default: jest.fn().mockReturnValue({}) });
      await Promise.all([first, second]);

      expect(importer.importModule).toHaveBeenCalledTimes(1);
      expect(db.plugin.findMany).toHaveBeenCalledTimes(2);
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(registry.isEnabled(row.slug)).toBe(true);
    });

    it('runs the next pass after one that rejected (#197)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await expect(loader.loadAllEnabled()).rejects.toThrow('connection lost');
      await loader.loadAllEnabled();

      expect(registry.isEnabled(row.slug)).toBe(true);
    });

    // Whatever registered the slug first keeps it, and nothing else would let
    // go of the copy the registry refused, or of its separate process (#197).
    it('disposes of a copy the registry refuses, and leaves the copy it holds running (#197)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      const disposeOfRefused = jest.fn();
      const disposeOfHeld = jest.fn().mockResolvedValue(undefined);
      importer.importModule.mockImplementation(async () => {
        // Another copy is registered while this one is imported.
        registry.register(row.slug, { slug: row.slug, dispose: disposeOfHeld } as unknown as LoadedPlugin, {
          enabled: true,
        });

        return { default: jest.fn().mockReturnValue({ dispose: disposeOfRefused }) };
      });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.loadAllEnabled();

      expect(disposeOfRefused).toHaveBeenCalledTimes(1);
      expect(disposeOfHeld).not.toHaveBeenCalled();
      expect(registry.get(row.slug)?.dispose).toBe(disposeOfHeld);
      error.mockRestore();
    });

    it('does not touch the row when a clean plugin loads cleanly', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('load records (#1094)', () => {
    const loadDemo = async (): Promise<Plugin> => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      return row;
    };

    it('records the artifact before anything is read from its directory, from the directory it runs (#1094)', async () => {
      const row = await loadDemo();
      // Captured, not asserted, inside the mock: the loader catches and logs
      // whatever the recorder throws, so an expect failing in there would
      // never fail the test.
      const atRecord: { imported: number; registered: boolean; resolved: number }[] = [];
      recorder.record.mockImplementation(() => {
        atRecord.push({
          resolved: directories.resolve.mock.calls.length,
          imported: importer.importModule.mock.calls.length,
          registered: registry.has(row.slug),
        });
        return Promise.resolve(true);
      });

      await loader.loadAllEnabled();

      // Not even resolved yet: resolving reads the directory, and a sweep
      // could remove it in the meantime.
      expect(atRecord).toEqual([{ resolved: 0, imported: 0, registered: false }]);
      expect(recorder.record).toHaveBeenCalledTimes(1);
      expect(recorder.record).toHaveBeenCalledWith(loadOf(row));
      expect(registry.resolve(row.slug).sha256).toBe(sha('a'));
    });

    it('marks the record ready once the plugin is registered, and not before (#1083)', async () => {
      const row = await loadDemo();
      // Captured, not asserted, inside the mock, as above.
      const atReady: boolean[] = [];
      recorder.markReady.mockImplementation(() => {
        atReady.push(registry.has(row.slug));
        return Promise.resolve();
      });

      await loader.loadAllEnabled();

      expect(recorder.markReady).toHaveBeenCalledTimes(1);
      expect(recorder.markReady).toHaveBeenCalledWith(row.slug);
      expect(atReady).toEqual([true]);
    });

    it('never marks ready a load that fails, which keeps its record (#1083)', async () => {
      const row = await loadDemo();
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const checked = buildLoader(
        buildPluginModuleOptions({ productChecks: { [PluginCategory.FeedbackSink]: () => 'not a sink' } }),
      );

      await checked.loadAllEnabled();

      expect(recorder.record).toHaveBeenCalledWith(loadOf(row));
      expect(recorder.markReady).not.toHaveBeenCalled();
      error.mockRestore();
    });

    it('a failed readiness write is logged and neither fails the load nor quarantines it (#1083)', async () => {
      const row = await loadDemo();
      recorder.markReady.mockRejectedValue(new Error('db down'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.loadAllEnabled();

      expect(registry.isEnabled(row.slug)).toBe(true);
      expect(configService.evict).not.toHaveBeenCalled();
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining(`'${row.slug}'`),
        expect.stringContaining('Error: db down'),
      );
      error.mockRestore();
    });

    it('a failed record is logged and neither retried nor quarantined: the heartbeat writes it again (#1094)', async () => {
      const row = await loadDemo();
      recorder.record.mockRejectedValue(new Error('db down'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.loadAllEnabled();

      expect(recorder.record).toHaveBeenCalledTimes(1);
      expect(registry.isEnabled(row.slug)).toBe(true);
      expect(configService.evict).not.toHaveBeenCalled();
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining(`'${row.slug}'`),
        expect.stringContaining('Error: db down'),
      );
      error.mockRestore();
    });

    it('keeps the record of a plugin whose import fails, whose code may be partly loaded (#1094)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockRejectedValue(new Error('import failed'));

      await loader.loadAllEnabled();

      expect(recorder.record).toHaveBeenCalledWith(loadOf(row));
      expect(db.plugin.update).toHaveBeenCalled();
    });

    it('keeps the record of a plugin whose directory cannot be resolved, as it keeps a failed import (#1094)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockRejectedValue(new Error('no such directory'));

      await loader.loadAllEnabled();

      expect(recorder.record).toHaveBeenCalledWith(loadOf(row));
      expect(db.plugin.update).toHaveBeenCalled();
    });

    it('records nothing for a checksum that is not one, and the resolver refuses it (#1094)', async () => {
      const row = makePluginRow({ installedSha256: 'not-a-checksum' });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockRejectedValue(new Error('checksum fails the pattern'));

      await loader.loadAllEnabled();

      expect(recorder.record).not.toHaveBeenCalled();
      expect(db.plugin.update).toHaveBeenCalled();
    });
  });

  describe('a plugin row that moves on while the process boots (#1180)', () => {
    const bootWhere = { enabled: true, uninstalledAt: null, category: { in: Object.values(PluginCategory) } };
    let log: jest.SpyInstance;
    let warn: jest.SpyInstance;
    let error: jest.SpyInstance;

    beforeEach(() => {
      log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });
    });

    afterEach(() => {
      log.mockRestore();
      warn.mockRestore();
      error.mockRestore();
    });

    it('loads what the plugin row names now when an update was approved while it booted (#1180)', async () => {
      const updated = makePluginRow({ installedSha256: sha('b') });
      db.plugin.findMany.mockResolvedValueOnce([makePluginRow()]).mockResolvedValueOnce([updated]);
      recorder.record.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      directories.resolve.mockResolvedValue({ ...(await scaffoldDirectory('acme.demo-sink')), sha256: sha('b') });

      await loader.loadAllEnabled();

      expect(db.plugin.findMany.mock.calls).toEqual([
        [{ where: bootWhere }],
        [{ where: { ...bootWhere, id: { in: ['plugin-1'] } } }],
      ]);
      expect(recorder.record.mock.calls.map(([load]) => load.sha256)).toEqual([sha('a'), sha('b')]);
      expect(directories.resolve.mock.calls).toEqual([['acme.demo-sink', sha('b')]]);
      expect(registry.resolve('acme.demo-sink').sha256).toBe(sha('b'));
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(log.mock.calls.filter(([line]) => String(line).startsWith("Loaded plugin 'acme.demo-sink'"))).toHaveLength(
        1,
      );
    });

    it('looks again only at the plugins whose row moved on (#1180)', async () => {
      const other = makePluginRow({ id: 'plugin-2', slug: 'other-sink' });
      db.plugin.findMany.mockResolvedValueOnce([makePluginRow(), other]).mockResolvedValueOnce([makePluginRow()]);
      recorder.record.mockResolvedValueOnce(false);
      const directory = {
        'acme.demo-sink': await scaffoldDirectory('acme.demo-sink'),
        'other-sink': await scaffoldDirectory('other-sink'),
      };
      directories.resolve.mockImplementation(async (slug) => directory[slug as keyof typeof directory]);

      await loader.loadAllEnabled();

      expect(recorder.record.mock.calls.map(([load]) => load.slug)).toEqual([
        'acme.demo-sink',
        'other-sink',
        'acme.demo-sink',
      ]);
      expect(registry.has('acme.demo-sink')).toBe(true);
      expect(registry.has('other-sink')).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });

    it('leaves a plugin switched off while it booted unloaded, and quarantines nothing (#1180)', async () => {
      db.plugin.findMany.mockResolvedValueOnce([makePluginRow()]).mockResolvedValueOnce([]);
      recorder.record.mockResolvedValue(false);

      await loader.loadAllEnabled();

      expect(recorder.record).toHaveBeenCalledTimes(1);
      expect(directories.resolve).not.toHaveBeenCalled();
      expect(registry.has('acme.demo-sink')).toBe(false);
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Loaded plugin'));
      expect(warn).not.toHaveBeenCalled();
    });

    it('stops after three passes over a plugin whose row keeps moving on, and says so (#1180)', async () => {
      db.plugin.findMany.mockResolvedValue([makePluginRow()]);
      recorder.record.mockResolvedValue(false);

      await loader.loadAllEnabled();

      expect(PLUGIN_BOOT_LOAD_PASSES).toBe(3);
      expect(recorder.record).toHaveBeenCalledTimes(3);
      expect(directories.resolve).not.toHaveBeenCalled();
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("'acme.demo-sink'"));
    });

    it('a failed second read leaves the plugin for the next restart instead of failing the boot (#1180)', async () => {
      db.plugin.findMany.mockResolvedValueOnce([makePluginRow()]).mockRejectedValueOnce(new Error('db down'));
      recorder.record.mockResolvedValue(false);

      await expect(loader.loadAllEnabled()).resolves.toBeUndefined();

      expect(registry.has('acme.demo-sink')).toBe(false);
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("'acme.demo-sink'"),
        expect.stringContaining('Error: db down'),
      );
    });
  });

  /** Options for a process that can start a separate process for a data-gateway plugin (#197). */
  const separateOptions = buildPluginModuleOptions({
    bgeVersion: '0.1.0',
    processProducts: { [PluginCategory.DataGateway]: jest.fn() },
    separateProcess: { childEntrypoint: '/srv/bge/plugin-child.cjs' },
  });

  describe('a plugin whose execution mode this process cannot run (#197)', () => {
    // DataGateway runs apart, and this process runs a Node.js too old for it.
    const oldNode = new PluginExecutionPolicy(new Set([PluginCategory.DataGateway]), '24.14.1');
    const gatewayRow = (overrides: Partial<Plugin> = {}) =>
      makePluginRow({ category: PluginCategory.DataGateway, ...overrides });

    it('skips a separate-process plugin on Node below 25 without quarantining it (#197)', async () => {
      const row = gatewayRow();
      db.plugin.findMany.mockResolvedValue([row]);
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await buildLoader(separateOptions, oldNode).loadAllEnabled();

      expect(recorder.recordNotRunning).toHaveBeenCalledWith(
        row.slug,
        sha('a'),
        row.installedAt,
        PluginNotRunningReason.SeparateProcessUnavailable,
      );
      expect(recorder.record).not.toHaveBeenCalled();
      expect(directories.resolve).not.toHaveBeenCalled();
      expect(importer.importModule).not.toHaveBeenCalled();
      expect(separateProcess.start).not.toHaveBeenCalled();
      expect(registry.has(row.slug)).toBe(false);
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalledWith(PluginLoadFailedEvent.eventName, expect.anything());
      expect(error).toHaveBeenCalledWith(
        "Plugin 'acme.demo-sink' runs in its own process, which needs Node.js 25 or later; this process runs " +
          'Node.js 24.14.1. It is switched on but not running.',
      );
      error.mockRestore();
    });

    it('loads it in-process when a server admin overrides it to InProcess (#197)', async () => {
      const row = gatewayRow({ executionModeOverride: PluginExecutionMode.InProcess });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await buildLoader(separateOptions, oldNode).loadAllEnabled();

      expect(recorder.recordNotRunning).not.toHaveBeenCalled();
      expect(recorder.record).toHaveBeenCalledWith(loadOf(row));
      expect(registry.has(row.slug)).toBe(true);
    });

    // A restart can't change what this process runs, so a restart owed from
    // the cold enable is cleared as a load clears it; the inventory's
    // notRunning says why the plugin isn't running (#197).
    it('clears restartRequired as a load does, and nothing else', async () => {
      const row = gatewayRow({ restartRequired: true, loadFailed: true, loadError: 'old failure' });
      db.plugin.findMany.mockResolvedValue([row]);
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await buildLoader(separateOptions, oldNode).loadAllEnabled();

      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).toHaveBeenCalledTimes(1);
      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: {
          id: row.id,
          uninstalledAt: null,
          installedSha256: 'a'.repeat(64),
          installedAt: INSTALLED_AT,
          // Either way it runs apart, which this process can't do.
          OR: [{ executionModeOverride: null }, { executionModeOverride: PluginExecutionMode.SeparateProcess }],
        },
        data: { restartRequired: false },
      });
      error.mockRestore();
    });

    it('keeps the restart notice of a row that moved on, and says nothing was cleared (#1180)', async () => {
      db.plugin.findMany.mockResolvedValue([gatewayRow({ restartRequired: true })]);
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

      await buildLoader(separateOptions, oldNode).loadAllEnabled();

      expect(db.plugin.updateMany).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('restartRequired cleared'));
      log.mockRestore();
      error.mockRestore();
    });

    it('a failed write of the skip is logged and quarantines nothing (#197)', async () => {
      db.plugin.findMany.mockResolvedValue([gatewayRow({ restartRequired: true })]);
      recorder.recordNotRunning.mockRejectedValue(new Error('db blip'));
      db.plugin.updateMany.mockRejectedValue(new Error('db down'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await buildLoader(separateOptions, oldNode).loadAllEnabled();

      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      // Through logFailure, so each record keeps its stack (#1426).
      expect(error).toHaveBeenCalledWith(expect.stringContaining('db blip'), expect.stringContaining('Error: db blip'));
      expect(error).toHaveBeenCalledWith(expect.stringContaining('db down'), expect.stringContaining('Error: db down'));
      error.mockRestore();
    });

    it('records no skip for a checksum that is not one, as a load records none (#197)', async () => {
      db.plugin.findMany.mockResolvedValue([gatewayRow({ installedSha256: 'not-a-checksum' })]);
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await buildLoader(separateOptions, oldNode).loadAllEnabled();

      expect(recorder.recordNotRunning).not.toHaveBeenCalled();
      expect(importer.importModule).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      error.mockRestore();
    });

    // The manifest is judged first: a fault in the plugin quarantines it
    // whatever this process can run, as it would on a new enough Node.js (#197).
    it('still quarantines one whose stored manifest fails re-validation (#197)', async () => {
      db.plugin.findMany.mockResolvedValue([gatewayRow()]);
      validateMock.mockImplementation(() => {
        throw new Error('manifest drifted');
      });

      await buildLoader(separateOptions, oldNode).loadAllEnabled();

      expect(recorder.recordNotRunning).not.toHaveBeenCalled();
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ loadError: 'manifest drifted' }) }),
      );
    });

    // A new enough Node.js never skips it, and runs it in its own process.
    it('starts a separate-process plugin in its own process on Node 25 or later (#197)', async () => {
      const row = gatewayRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      separateProcess.start.mockResolvedValue({ product: jest.fn(), dispose: jest.fn() });

      await buildLoader(
        separateOptions,
        new PluginExecutionPolicy(new Set([PluginCategory.DataGateway]), '25.0.0'),
      ).loadAllEnabled();

      expect(recorder.recordNotRunning).not.toHaveBeenCalled();
      expect(separateProcess.start).toHaveBeenCalledTimes(1);
      expect(importer.importModule).not.toHaveBeenCalled();
      expect(registry.has(row.slug)).toBe(true);
    });
  });

  describe('the execution mode a plugin is started in (#197)', () => {
    // DataGateway runs apart, and this process's Node.js can run it there.
    const newNode = new PluginExecutionPolicy(new Set([PluginCategory.DataGateway]), '26.14.0');
    const gatewayRow = (overrides: Partial<Plugin> = {}) =>
      makePluginRow({ category: PluginCategory.DataGateway, ...overrides });

    it('uses the separate-process starter when the effective mode is SeparateProcess (#197)', async () => {
      const row = gatewayRow();
      const product = jest.fn();
      const dispose = jest.fn().mockResolvedValue(undefined);
      const directory = await scaffoldDirectory(row.slug);
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(directory);
      separateProcess.start.mockResolvedValue({ product, dispose });

      await buildLoader(separateOptions, newNode).loadAllEnabled();

      expect(separateProcess.start).toHaveBeenCalledWith({
        plugin: row,
        manifest,
        entrypoint: join(workDir, row.slug, 'dist', 'index.js'),
        rootDir: directory.rootDir,
        context,
      });
      expect(importer.importModule).not.toHaveBeenCalled();
      expect(registry.resolve(row.slug)).toEqual(
        expect.objectContaining({ instance: product, executionMode: PluginExecutionMode.SeparateProcess }),
      );
      expect(recorder.markReady).toHaveBeenCalledWith(row.slug);

      // Dropping the plugin lets go of its process through the starter, never
      // by reading a dispose hook off what stands for it here (#1686).
      await registry.drop(row.slug);

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(pluginActorScope.run).not.toHaveBeenCalled();
    });

    // The process loads the plugin with its settings and secrets in the frame
    // that starts it, so both are primed before the starter runs (#581).
    it('primes the settings and secrets before the separate-process starter runs (#197)', async () => {
      const order: string[] = [];
      const row = gatewayRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      configService.prime.mockImplementation(() => {
        order.push('prime config');
      });
      secretSnapshots.prime.mockImplementation(async () => {
        order.push('prime secrets');
      });
      separateProcess.start.mockImplementation(async () => {
        order.push('start');

        return { product: jest.fn(), dispose: jest.fn() };
      });

      await buildLoader(separateOptions, newNode).loadAllEnabled();

      expect(order).toEqual(['prime config', 'prime secrets', 'start']);
    });

    it.each([
      ['a category that cannot run apart', makePluginRow()],
      ['a server admin override to InProcess', gatewayRow({ executionModeOverride: PluginExecutionMode.InProcess })],
    ])('uses the in-process starter otherwise: %s (#197)', async (_case, row) => {
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await buildLoader(separateOptions, newNode).loadAllEnabled();

      expect(separateProcess.start).not.toHaveBeenCalled();
      expect(importer.importModule).toHaveBeenCalledTimes(1);
      expect(registry.resolve(row.slug).executionMode).toBe(PluginExecutionMode.InProcess);
    });

    it("a refused product's child is stopped through started.dispose (#197, #1686)", async () => {
      const row = gatewayRow();
      const dispose = jest.fn().mockResolvedValue(undefined);
      // What stands for the plugin here; the loader never reads a hook off it.
      const product = { dispose: jest.fn() };
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      separateProcess.start.mockResolvedValue({ product, dispose });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const checked = buildLoader(
        { ...separateOptions, productChecks: { [PluginCategory.DataGateway]: () => 'not a driver factory' } },
        newNode,
      );

      await checked.loadAllEnabled();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(product.dispose).not.toHaveBeenCalled();
      expect(registry.has(row.slug)).toBe(false);
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { loadFailed: true, loadError: expect.stringContaining('not a driver factory') },
        }),
      );
      error.mockRestore();
    });

    it("a refused product's child is stopped when the check throws, and the check's failure stands (#197, #1686)", async () => {
      const row = gatewayRow();
      const dispose = jest.fn().mockResolvedValue(undefined);
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      separateProcess.start.mockResolvedValue({ product: jest.fn(), dispose });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const checked = buildLoader(
        {
          ...separateOptions,
          productChecks: {
            [PluginCategory.DataGateway]: () => {
              throw new Error('check exploded');
            },
          },
        },
        newNode,
      );

      await checked.loadAllEnabled();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { loadFailed: true, loadError: 'check exploded' } }),
      );
      error.mockRestore();
    });

    it('a separate-process load failure quarantines as any load failure does (#197)', async () => {
      const row = gatewayRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      separateProcess.start.mockRejectedValue(new TypeError('the fixture refuses to load'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await buildLoader(separateOptions, newNode).loadAllEnabled();

      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { ...copyGuard(row.id), enabled: true },
        data: { enabled: false },
      });
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { loadFailed: true, loadError: 'the fixture refuses to load' } }),
      );
      expect(emitter.emit).toHaveBeenCalledWith(PluginEvent.LoadFailed, expect.any(PluginLoadFailedEvent));
      expect(configService.evict).toHaveBeenCalledWith(row.slug);
      expect(secretSnapshots.evict).toHaveBeenCalledWith(row.slug);
      expect(registry.has(row.slug)).toBe(false);
      expect(recorder.markReady).not.toHaveBeenCalled();
      error.mockRestore();
    });

    // A wiring fault of the app, not any plugin's: every plugin of the
    // category would quarantine for it, so the boot fails instead (#197).
    it('refuses to start when a category this process loads can run apart but has no adapter or child bundle', async () => {
      const coordinator = (overrides: Partial<PluginModuleOptions>): PluginModuleOptions =>
        buildPluginModuleOptions({
          processRole: 'coordinator',
          loadCategories: [PluginCategory.DataGateway],
          ...overrides,
        });

      const noAdapter = buildLoader(
        coordinator({ separateProcess: { childEntrypoint: '/srv/bge/plugin-child.cjs' } }),
        newNode,
      );
      const noBundle = buildLoader(
        coordinator({ processProducts: { [PluginCategory.DataGateway]: jest.fn() } }),
        newNode,
      );

      await expect(noAdapter.loadAllEnabled()).rejects.toThrow(PluginProcessProductMissingError);
      await expect(noBundle.loadAllEnabled()).rejects.toThrow(
        new PluginProcessProductMissingError(PluginCategory.DataGateway, 'coordinator'),
      );
      expect(db.plugin.findMany).not.toHaveBeenCalled();

      // A category that runs apart in another process asks nothing of this one.
      db.plugin.findMany.mockResolvedValue([]);
      await expect(
        buildLoader(
          buildPluginModuleOptions({ loadCategories: [PluginCategory.FeedbackSink] }),
          newNode,
        ).loadAllEnabled(),
      ).resolves.toBeUndefined();
    });

    // Node's permission model reads a `*` in `--allow-fs-read` as a
    // wildcard, so a separate process under such a root could read more
    // than its plugin's folder. Only the operator's plugins root can hold
    // one, so the boot fails with a coded error rather than every plugin of
    // the category quarantining at its first start (#197).
    describe("a plugins root whose real path holds a '*'", () => {
      const apart = (pluginsRoot: string): PluginModuleOptions =>
        buildPluginModuleOptions({
          pluginsRoot,
          processRole: 'coordinator',
          loadCategories: [PluginCategory.DataGateway],
          processProducts: { [PluginCategory.DataGateway]: jest.fn() },
          separateProcess: { childEntrypoint: '/srv/bge/plugin-child.cjs' },
        });

      it('fails the boot of a process that loads a category running apart, before any plugin loads (#197)', async () => {
        const starred = join(workDir, 'plugins*');
        await mkdir(starred);

        const refused = buildLoader(apart(starred), newNode).loadAllEnabled();

        await expect(refused).rejects.toThrow(PluginsRootWildcardError);
        await expect(refused).rejects.toMatchObject({
          name: 'PluginsRootWildcardError',
          code: 'PLUGINS_ROOT_WILDCARD',
          pluginsRoot: starred,
        });
        expect(db.plugin.findMany).not.toHaveBeenCalled();
      });

      it('reads the real path, so a link to such a root is refused too (#197)', async () => {
        const starred = join(workDir, 'plugins*');
        await mkdir(starred);
        const linked = join(workDir, 'plugins');
        await symlink(starred, linked);

        await expect(buildLoader(apart(linked), newNode).loadAllEnabled()).rejects.toThrow(PluginsRootWildcardError);
      });

      it('asks nothing of a process whose categories run in-process (#197)', async () => {
        const starred = join(workDir, 'plugins*');
        await mkdir(starred);
        db.plugin.findMany.mockResolvedValue([]);

        await expect(
          buildLoader(
            buildPluginModuleOptions({ pluginsRoot: starred, loadCategories: [PluginCategory.FeedbackSink] }),
            newNode,
          ).loadAllEnabled(),
        ).resolves.toBeUndefined();
      });
    });
  });

  describe('quarantine on load failure', () => {
    it('force-disables in the DB, records the error, emits LoadFailed then UnitSwitchedOff, and continues to the next plugin (#1153)', async () => {
      const broken = makePluginRow({ id: 'plugin-broken', slug: 'broken-sink' });
      const healthy = makePluginRow({ id: 'plugin-ok', slug: 'healthy-sink' });
      db.plugin.findMany.mockResolvedValue([broken, healthy]);
      directories.resolve.mockImplementation(async (slug: string) => scaffoldDirectory(slug));
      importer.importModule.mockImplementation(async (entrypoint: string) => {
        if (entrypoint.includes('broken-sink')) {
          throw new Error('import exploded');
        }

        return { default: jest.fn().mockReturnValue({}) };
      });

      await loader.loadAllEnabled();

      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { ...copyGuard('plugin-broken'), enabled: true },
        data: { enabled: false },
      });
      expect(db.plugin.update).toHaveBeenCalledWith({
        where: copyGuard('plugin-broken'),
        data: { loadFailed: true, loadError: 'import exploded' },
        select: { id: true, slug: true, enabled: true, loadFailed: true, loadError: true },
      });
      expect(emitter.emit).toHaveBeenCalledWith(PluginEvent.LoadFailed, expect.any(PluginLoadFailedEvent));
      expect(emitter.emit).toHaveBeenCalledWith(PluginEvent.UnitSwitchedOff, expect.any(PluginUnitSwitchedOffEvent));
      expect(emitter.emit.mock.calls.map(([name]) => name)).toEqual([
        PluginEvent.LoadFailed,
        PluginEvent.UnitSwitchedOff,
      ]);
      expect(registry.has('broken-sink')).toBe(false);
      expect(registry.isEnabled('healthy-sink')).toBe(true);
    });

    it('records the load failure but no switch-off when the row was already off, a switch the loader did not make (#1153)', async () => {
      const row = makePluginRow({ id: 'plugin-off', slug: 'off-sink' });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockRejectedValue(new Error('directory missing'));
      db.plugin.updateMany.mockResolvedValue({ count: 0 });

      await loader.loadAllEnabled();

      expect(emitter.emit.mock.calls.map(([name]) => name)).toEqual([PluginEvent.LoadFailed]);
    });

    it('leaves a plugin whose row has moved on to another checksum enabled, and emits nothing (#1094)', async () => {
      // An update approved while this process loaded the old checksum: that
      // load failing says nothing about the version the row now names.
      const moved = makePluginRow({ id: 'plugin-moved', slug: 'moved-sink' });
      const healthy = makePluginRow({ id: 'plugin-ok', slug: 'healthy-sink' });
      db.plugin.findMany.mockResolvedValue([moved, healthy]);
      directories.resolve.mockImplementation(async (slug: string) => {
        if (slug === 'moved-sink') {
          throw new Error('no such directory');
        }

        return scaffoldDirectory(slug);
      });
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });
      db.plugin.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.loadAllEnabled();

      expect(db.plugin.update).toHaveBeenCalledTimes(1);
      expect(db.plugin.update).toHaveBeenCalledWith(expect.objectContaining({ where: copyGuard('plugin-moved') }));
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(configService.evict).toHaveBeenCalledWith('moved-sink');
      expect(registry.has('moved-sink')).toBe(false);
      expect(registry.isEnabled('healthy-sink')).toBe(true);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`'moved-sink'`));
      expect(error).not.toHaveBeenCalledWith(
        expect.stringContaining('Failed to persist quarantine'),
        expect.anything(),
      );
      warn.mockRestore();
      error.mockRestore();
    });

    it('logs a quarantine the database refuses for another reason as a failure (#1094)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockRejectedValue(new Error('no such directory'));
      db.plugin.update.mockRejectedValue(new Error('connection lost'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.loadAllEnabled();

      expect(emitter.emit).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to persist quarantine'),
        expect.stringContaining('Error: connection lost'),
      );
      error.mockRestore();
    });

    it('evicts any primed config snapshot so a quarantined plugin stops serving config', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({
        default: jest.fn(() => {
          throw new Error('factory exploded');
        }),
      });

      await loader.loadAllEnabled();

      expect(configService.prime).toHaveBeenCalledWith(row.slug, row.config);
      expect(configService.evict).toHaveBeenCalledWith(row.slug);
    });

    it('evicts the primed secrets snapshot too, so a quarantined plugin holds no decrypted secret (#581)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({
        default: jest.fn(() => {
          throw new Error('factory exploded');
        }),
      });

      await loader.loadAllEnabled();

      expect(secretSnapshots.prime).toHaveBeenCalledWith(expect.objectContaining({ slug: row.slug }));
      expect(secretSnapshots.evict).toHaveBeenCalledWith(row.slug);
    });

    it('carries the enablement flip in the UnitSwitchedOff event snapshots (#1153)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockRejectedValue(new Error('directory missing'));

      await loader.loadAllEnabled();

      const disabledCall = emitter.emit.mock.calls.find(([name]) => name === PluginEvent.UnitSwitchedOff);
      const event = disabledCall?.[1] as PluginUnitSwitchedOffEvent;

      expect(event.before).toEqual(expect.objectContaining({ enabled: true }));
      expect(event.after).toEqual(expect.objectContaining({ enabled: false }));
    });

    it('quarantines when the stored manifest fails re-validation', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockImplementation(() => {
        throw new Error('manifest drifted');
      });

      await loader.loadAllEnabled();

      expect(directories.resolve).not.toHaveBeenCalled();
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ loadError: 'manifest drifted' }) }),
      );
    });

    it('quarantines a non-object package.json with a plugin-attributed error', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      const dir = await scaffoldDirectory(row.slug);
      await writeFile(dir.packageJsonPath, JSON.stringify(['not', 'an', 'object']));
      directories.resolve.mockResolvedValue(dir);

      await loader.loadAllEnabled();

      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ loadError: expect.stringContaining('package.json is not a JSON object') }),
        }),
      );
    });

    it('quarantines when the entrypoint escapes the plugin root through a symlink', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      const dir = await scaffoldDirectory(row.slug);
      // Replace the real dist with a symlink out of the plugin root.
      await rm(join(dir.rootDir, 'dist'), { recursive: true, force: true });
      const outside = join(workDir, 'outside');
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, 'index.js'), '// smuggled');
      await symlink(outside, join(dir.rootDir, 'dist'));
      directories.resolve.mockResolvedValue(dir);

      await loader.loadAllEnabled();

      expect(importer.importModule).not.toHaveBeenCalled();
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            loadError: expect.stringContaining('resolves outside the plugin directory'),
          }),
        }),
      );
    });

    it('quarantines when the module has no default-exported factory', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ notDefault: true });

      await loader.loadAllEnabled();

      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ loadError: expect.stringContaining('default export') }),
        }),
      );
    });

    it('survives a quarantine persistence failure and still loads the remaining plugins', async () => {
      const broken = makePluginRow({ id: 'plugin-broken', slug: 'broken-sink' });
      const healthy = makePluginRow({ id: 'plugin-ok', slug: 'healthy-sink' });
      db.plugin.findMany.mockResolvedValue([broken, healthy]);
      db.plugin.update.mockRejectedValue(new Error('db down'));
      directories.resolve.mockImplementation(async (slug: string) => scaffoldDirectory(slug));
      importer.importModule.mockImplementation(async (entrypoint: string) => {
        if (entrypoint.includes('broken-sink')) {
          throw new Error('import exploded');
        }

        return { default: jest.fn().mockReturnValue({}) };
      });

      await expect(loader.loadAllEnabled()).resolves.toBeUndefined();
      expect(registry.isEnabled('healthy-sink')).toBe(true);
    });
  });

  describe('the categories this process loads (#1083)', () => {
    it('loads only the categories this process names (#1083)', async () => {
      db.plugin.findMany.mockResolvedValue([]);
      const narrowed = buildLoader(
        buildPluginModuleOptions({ loadCategories: [PluginCategory.DataGateway, PluginCategory.EventHook] }),
      );

      await narrowed.loadAllEnabled();

      expect(db.plugin.findMany).toHaveBeenCalledWith({
        where: {
          enabled: true,
          uninstalledAt: null,
          category: { in: [PluginCategory.DataGateway, PluginCategory.EventHook] },
        },
      });
    });

    it("quarantines a plugin whose product fails its category's check (#1083)", async () => {
      const row = makePluginRow();
      const product = { notASink: true };
      const check = jest.fn().mockReturnValue('the product has no send method');
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue(product) });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const checked = buildLoader(
        buildPluginModuleOptions({ productChecks: { [PluginCategory.FeedbackSink]: check } }),
      );

      await checked.loadAllEnabled();

      expect(check).toHaveBeenCalledWith(product);
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            loadFailed: true,
            loadError: expect.stringContaining('the product has no send method'),
          },
        }),
      );
      expect(registry.has(row.slug)).toBe(false);
      error.mockRestore();
    });

    it('a product the product check refuses is disposed (#1686)', async () => {
      const row = makePluginRow();
      const dispose = jest.fn();
      const product = { dispose };
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue(product) });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const checked = buildLoader(
        buildPluginModuleOptions({ productChecks: { [PluginCategory.FeedbackSink]: () => 'no send method' } }),
      );

      await checked.loadAllEnabled();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(pluginActorScope.run).toHaveBeenCalledWith(
        row.id,
        { scopeType: 'Server' },
        'plugin-dispose',
        expect.any(Function),
      );
      expect(registry.has(row.slug)).toBe(false);
      // Disposing the product changes nothing about why it was refused.
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { loadFailed: true, loadError: expect.stringContaining('no send method') },
        }),
      );
      error.mockRestore();
    });

    it('a product whose check throws is disposed, and the check\u2019s failure stands (#1686)', async () => {
      const row = makePluginRow();
      const dispose = jest.fn();
      const check = jest.fn(() => {
        throw new Error('check exploded');
      });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({ dispose }) });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const checked = buildLoader(
        buildPluginModuleOptions({ productChecks: { [PluginCategory.FeedbackSink]: check } }),
      );

      await checked.loadAllEnabled();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(registry.has(row.slug)).toBe(false);
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { loadFailed: true, loadError: 'check exploded' } }),
      );
      error.mockRestore();
    });

    it('a refused product whose dispose cannot be read is still refused for the check\u2019s reason (#1686)', async () => {
      const row = makePluginRow();
      const product = {
        get dispose(): never {
          throw new Error('getter exploded');
        },
      };
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue(product) });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const checked = buildLoader(
        buildPluginModuleOptions({ productChecks: { [PluginCategory.FeedbackSink]: () => 'no send method' } }),
      );

      await checked.loadAllEnabled();

      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { loadFailed: true, loadError: expect.stringContaining('no send method') },
        }),
      );
      error.mockRestore();
      warn.mockRestore();
    });

    it('dispose called twice runs the hook once (#1686)', async () => {
      const row = makePluginRow();
      const dispose = jest.fn();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({ dispose }) });

      await loader.loadAllEnabled();
      const loaded = registry.resolve(row.slug);

      const first = loaded.dispose();
      const second = loaded.dispose();
      await Promise.all([first, second]);
      await loaded.dispose();

      expect(second).toBe(first);
      expect(dispose).toHaveBeenCalledTimes(1);
    });

    it('drops, and so disposes, a plugin that failed after it registered (#1686)', async () => {
      const row = makePluginRow({ loadFailed: true, loadError: 'earlier failure' });
      const dispose = jest.fn();
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({ dispose }) });
      // The recovery write after `register` is the one step that can still fail the load.
      db.plugin.updateMany.mockRejectedValueOnce(new Error('recovery write failed'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.loadAllEnabled();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(registry.has(row.slug)).toBe(false);
      error.mockRestore();
    });

    // The copy that failed is the one let go of, never another the slug
    // names by then (#197).
    it('leaves alone another copy the slug names once a load fails after it registered (#197)', async () => {
      const row = makePluginRow({ loadFailed: true, loadError: 'earlier failure' });
      const dispose = jest.fn();
      const disposeOfOther = jest.fn().mockResolvedValue(undefined);
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({ dispose }) });
      db.plugin.updateMany.mockImplementationOnce((async () => {
        // Something let go of this copy, and registered another, meanwhile.
        await registry.drop(row.slug);
        registry.register(row.slug, { slug: row.slug, dispose: disposeOfOther } as unknown as LoadedPlugin, {
          enabled: true,
        });

        throw new Error('recovery write failed');
      }) as unknown as typeof db.plugin.updateMany);
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.loadAllEnabled();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(disposeOfOther).not.toHaveBeenCalled();
      expect(registry.get(row.slug)?.dispose).toBe(disposeOfOther);
      error.mockRestore();
    });

    it('quarantines a plugin whose product check throws, and registers nothing (#1083)', async () => {
      const row = makePluginRow();
      const check = jest.fn(() => {
        throw new Error('check exploded');
      });
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const checked = buildLoader(
        buildPluginModuleOptions({ productChecks: { [PluginCategory.FeedbackSink]: check } }),
      );

      await checked.loadAllEnabled();

      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: { loadFailed: true, loadError: 'check exploded' },
        }),
      );
      expect(registry.has(row.slug)).toBe(false);
      error.mockRestore();
    });

    it('adopts a product its check accepts', async () => {
      const row = makePluginRow();
      const product = { sink: true };
      const check = jest.fn().mockReturnValue(null);
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue(product) });
      const checked = buildLoader(
        buildPluginModuleOptions({ productChecks: { [PluginCategory.FeedbackSink]: check } }),
      );

      await checked.loadAllEnabled();

      expect(check).toHaveBeenCalledWith(product);
      expect(registry.resolve(row.slug).instance).toBe(product);
      expect(db.plugin.update).not.toHaveBeenCalled();
    });

    it('runs no check for a category without one', async () => {
      const row = makePluginRow();
      const product = { sink: true };
      const otherCategoryCheck = jest.fn().mockReturnValue('never adopted');
      db.plugin.findMany.mockResolvedValue([row]);
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue(product) });
      const checked = buildLoader(
        buildPluginModuleOptions({ productChecks: { [PluginCategory.DataGateway]: otherCategoryCheck } }),
      );

      await checked.loadAllEnabled();

      expect(otherCategoryCheck).not.toHaveBeenCalled();
      expect(registry.resolve(row.slug).instance).toBe(product);
      expect(db.plugin.update).not.toHaveBeenCalled();
    });
  });

  describe("the server's settings at boot (#697)", () => {
    const requiringSchema = {
      type: 'object',
      properties: { webhookUrl: { type: 'string' } },
      required: ['webhookUrl'],
    };

    /** The re-validated manifest the loader reads from the row, with `schema` as its server part's schema (#581). */
    const validatedWith = (schema: Record<string, unknown>): PluginManifestValidationResult => ({
      manifest: { ...manifest, config: { server: { schema, secrets: [] } } } as PluginManifest,
      permissionChecks: [],
      declaredPermissions: [],
      externalPermissionChecks: [],
      warnings: [],
    });

    /** What a skipped plugin must not leave: a load record, an import, a registration, a quarantine or an event. */
    const expectNothingLoadedOrQuarantined = (slug: string): void => {
      expect(recorder.record).not.toHaveBeenCalledWith(expect.objectContaining({ slug }));
      expect(recorder.markReady).not.toHaveBeenCalledWith(slug);
      expect(directories.resolve).not.toHaveBeenCalledWith(slug, expect.anything());
      expect(configService.prime).not.toHaveBeenCalledWith(slug, expect.anything());
      expect(registry.has(slug)).toBe(false);
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    };

    it('skips a plugin whose server document fails the active schema, recording no load and no quarantine (#697)', async () => {
      const unsettled = makePluginRow({ id: 'plugin-unsettled', slug: 'unsettled-sink', config: {} });
      const healthy = makePluginRow({
        id: 'plugin-ok',
        slug: 'healthy-sink',
        config: { webhookUrl: 'https://x.test' },
      });
      db.plugin.findMany.mockResolvedValue([unsettled, healthy]);
      validateMock.mockReturnValue(validatedWith(requiringSchema));
      directories.resolve.mockImplementation(async (slug: string) => scaffoldDirectory(slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await loader.loadAllEnabled();

      expectNothingLoadedOrQuarantined('unsettled-sink');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("'unsettled-sink'"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('webhookUrl'));
      // Skipped, not stopped: the boot goes on to the next plugin.
      expect(registry.isEnabled('healthy-sink')).toBe(true);
      warn.mockRestore();
    });

    // An update can start taking a host from a setting that already holds
    // something else. Loaded anyway, every request would fail with nothing
    // said to the server admin (#1293).
    it('skips a plugin whose stored settings name no host where it takes one from them, and says which (#1293)', async () => {
      const row = makePluginRow({ config: { address: 'tcp://nas:9000' } });
      db.plugin.findMany.mockResolvedValue([row]);
      const validated = validatedWith({
        type: 'object',
        properties: { address: { type: 'string', format: 'uri' } },
      });
      validateMock.mockReturnValue({
        ...validated,
        manifest: { ...validated.manifest, network: { outboundDomains: [{ setting: 'address' }] } },
      });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await loader.loadAllEnabled();

      expectNothingLoadedOrQuarantined(row.slug);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('/address: names no host'));
      warn.mockRestore();
    });

    // The runtime is judged first: no settings write lets this process run
    // the plugin, so the skip's record and reason come whatever the settings
    // say, and the inventory names the cause that holds after the fix (#197).
    it("records the skip of a plugin this process can't run though its settings fail too (#197)", async () => {
      const unsettled = makePluginRow({ category: PluginCategory.DataGateway, config: {} });
      db.plugin.findMany.mockResolvedValue([unsettled]);
      validateMock.mockReturnValue(validatedWith(requiringSchema));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await buildLoader(
        separateOptions,
        new PluginExecutionPolicy(new Set([PluginCategory.DataGateway]), '24.14.1'),
      ).loadAllEnabled();

      expect(recorder.recordNotRunning).toHaveBeenCalledWith(
        unsettled.slug,
        sha('a'),
        unsettled.installedAt,
        PluginNotRunningReason.SeparateProcessUnavailable,
      );
      expectNothingLoadedOrQuarantined(unsettled.slug);
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('webhookUrl'));
      error.mockRestore();
      warn.mockRestore();
    });

    it('the loader skips a plugin missing a required server secret (#581)', async () => {
      const missing = makePluginRow({ id: 'plugin-missing', slug: 'missing-sink', config: {} });
      const holding = makePluginRow({ id: 'plugin-holding', slug: 'holding-sink', config: {} });
      db.plugin.findMany.mockResolvedValue([missing, holding]);
      db.pluginSecret.findMany.mockResolvedValue([
        { pluginId: 'plugin-holding', scopeType: PluginGrantScope.Server, scopeId: '', name: 'token' },
      ] as never);
      validateMock.mockReturnValue({
        ...validatedWith({}),
        manifest: {
          ...manifest,
          config: { server: { schema: {}, secrets: [{ name: 'token', label: { en: 'Token' }, required: true }] } },
        } as PluginManifest,
      });
      directories.resolve.mockImplementation(async (slug: string) => scaffoldDirectory(slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await loader.loadAllEnabled();

      expectNothingLoadedOrQuarantined('missing-sink');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("'missing-sink'"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('secrets.token'));
      expect(registry.isEnabled('holding-sink')).toBe(true);
      // One read of the names for every plugin the boot judges, never of a value.
      expect(db.pluginSecret.findMany).toHaveBeenCalledTimes(1);
      expect(db.pluginSecret.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ pluginId: { in: ['plugin-missing', 'plugin-holding'] } }),
          select: { pluginId: true, scopeType: true, scopeId: true, name: true },
        }),
      );
      warn.mockRestore();
    });

    // One failed query is not every plugin's fault: before #581 nothing read
    // here could stop the boot, and a plugin that needs no secret still loads.
    it("skips only the plugins that require a server secret when the names can't be read, quarantining none (#581)", async () => {
      const requiring = makePluginRow({ id: 'plugin-requiring', slug: 'requiring-sink', config: {} });
      const plain = makePluginRow({ id: 'plugin-plain', slug: 'plain-sink', config: {} });
      db.plugin.findMany.mockResolvedValue([requiring, plain]);
      db.pluginSecret.findMany.mockRejectedValue(new Error('canceling statement due to statement timeout'));
      validateMock
        .mockReturnValueOnce({
          ...validatedWith({}),
          manifest: {
            ...manifest,
            config: { server: { schema: {}, secrets: [{ name: 'token', label: { en: 'Token' }, required: true }] } },
          } as PluginManifest,
        })
        .mockReturnValueOnce(validatedWith({}));
      directories.resolve.mockImplementation(async (slug: string) => scaffoldDirectory(slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await expect(loader.loadAllEnabled()).resolves.toBeUndefined();

      expectNothingLoadedOrQuarantined('requiring-sink');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('statement timeout'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("'requiring-sink'"));
      expect(registry.isEnabled('plain-sink')).toBe(true);
      warn.mockRestore();
    });

    it('names a failed secret-names read that rejects with something other than an Error (#581)', async () => {
      const requiring = makePluginRow({ id: 'plugin-requiring', slug: 'requiring-sink', config: {} });
      db.plugin.findMany.mockResolvedValue([requiring]);
      db.pluginSecret.findMany.mockRejectedValue('connection reset');
      validateMock.mockReturnValueOnce({
        ...validatedWith({}),
        manifest: {
          ...manifest,
          config: { server: { schema: {}, secrets: [{ name: 'token', label: { en: 'Token' }, required: true }] } },
        } as PluginManifest,
      });
      directories.resolve.mockImplementation(async (slug: string) => scaffoldDirectory(slug));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await expect(loader.loadAllEnabled()).resolves.toBeUndefined();

      expectNothingLoadedOrQuarantined('requiring-sink');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection reset'));
      warn.mockRestore();
    });

    it('reads no secret names at boot when no plugin requires a server secret (#581)', async () => {
      const row = makePluginRow({ config: { webhookUrl: 'https://x.test' } });
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockReturnValue(validatedWith(requiringSchema));
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      expect(registry.isEnabled(row.slug)).toBe(true);
      expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
    });

    it('skips a plugin whose server document is not an object, however permissive the schema (#697)', async () => {
      // The readers' rule rejects it (#1151), so the loader must too, or it
      // would run a plugin every reader calls unserved.
      const row = makePluginRow({ config: ['not', 'an', 'object'] });
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockReturnValue(validatedWith({}));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await loader.loadAllEnabled();

      expectNothingLoadedOrQuarantined(row.slug);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`'${row.slug}'`));
      warn.mockRestore();
    });

    it('skips a plugin whose settings schema cannot be used (#697)', async () => {
      const row = makePluginRow();
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockReturnValue(validatedWith({ type: 'no-such-type' }));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await loader.loadAllEnabled();

      expectNothingLoadedOrQuarantined(row.slug);
      expect(warn).toHaveBeenCalledTimes(1);
      const [logged] = warn.mock.calls[0];
      // Named once, with the compiler's reason and the cure: an update.
      expect(String(logged).split(`'${row.slug}'`)).toHaveLength(2);
      expect(logged).toEqual(expect.stringContaining('settings schema cannot be used ('));
      expect(logged).toEqual(expect.stringContaining('An update to a version'));
      warn.mockRestore();
    });

    it('names a rejected setting by its path, not as the root (#697)', async () => {
      const row = makePluginRow({ config: { webhookUrl: 42 } });
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockReturnValue(validatedWith(requiringSchema));
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await loader.loadAllEnabled();

      expectNothingLoadedOrQuarantined(row.slug);
      const [logged] = warn.mock.calls[0];
      expect(logged).toEqual(expect.stringContaining('/webhookUrl: '));
      expect(logged).not.toEqual(expect.stringContaining('<root>'));
      warn.mockRestore();
    });

    it('says what the rule read when the schema names no issue, should the two ever disagree (#697)', async () => {
      const row = makePluginRow({ config: {} });
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockReturnValue(validatedWith(requiringSchema));
      // The rule's judgement finds an issue, the reason's second look finds none.
      jest
        .spyOn(configSchema, 'validate')
        .mockReturnValueOnce([{ path: '', keyword: 'required', message: 'is required', params: {} }])
        .mockReturnValueOnce([]);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await loader.loadAllEnabled();

      expectNothingLoadedOrQuarantined(row.slug);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "reads its Server unit as 'needs_configuration', though its settings schema reports no issue",
        ),
      );
      warn.mockRestore();
    });

    it('quarantines a plugin when working out why its settings are refused fails unexpectedly (#697)', async () => {
      // Only a settings fault skips: any other failure is a failed load, as a
      // manifest that fails re-validation is.
      const row = makePluginRow({ config: {} });
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockReturnValue(validatedWith(requiringSchema));
      jest
        .spyOn(configSchema, 'validate')
        .mockReturnValueOnce([{ path: '', keyword: 'required', message: 'is required', params: {} }])
        .mockImplementationOnce(() => {
          throw new Error('validator broke');
        });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.loadAllEnabled();

      expect(registry.has(row.slug)).toBe(false);
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ loadFailed: true, loadError: 'validator broke' }) }),
      );
      error.mockRestore();
    });

    it('loads a plugin whose server document conforms (#697)', async () => {
      const row = makePluginRow({ config: { webhookUrl: 'https://x.test' } });
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockReturnValue(validatedWith(requiringSchema));
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      expect(registry.isEnabled(row.slug)).toBe(true);
      expect(recorder.markReady).toHaveBeenCalledWith(row.slug);
    });

    it('loads a plugin whose manifest has no server part, whatever its document: there are no server settings to fail (#581)', async () => {
      const row = makePluginRow({ config: ['not', 'an', 'object'] });
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockReturnValue({ ...validatedWith({}), manifest: { ...manifest, config: {} } as PluginManifest });
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });

      await loader.loadAllEnabled();

      expect(registry.isEnabled(row.slug)).toBe(true);
    });

    // The first reader after a restart would otherwise pay the compile inside
    // the permission catalog's lock window (#697).
    it('compiles the active settings schema at boot (#697)', async () => {
      const row = makePluginRow({ config: { webhookUrl: 'https://x.test' } });
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockReturnValue(validatedWith(requiringSchema));
      directories.resolve.mockResolvedValue(await scaffoldDirectory(row.slug));
      importer.importModule.mockResolvedValue({ default: jest.fn().mockReturnValue({}) });
      const assertUsable = jest.spyOn(configSchema, 'assertUsable');

      await loader.loadAllEnabled();

      expect(assertUsable).toHaveBeenCalledWith({
        slug: 'acme.demo-sink',
        version: '1.2.3',
        schema: requiringSchema,
        hostSettings: new Map(),
      });
    });

    describe('of the plugins another process loads (#697)', () => {
      // The api's permission catalog judges data-gateway plugins' settings
      // under its edit lock, though the api never loads them.
      const gatewayOnly = (): PluginLoaderService =>
        buildLoader(buildPluginModuleOptions({ bgeVersion: '0.1.0', loadCategories: [PluginCategory.DataGateway] }));

      it('compiles their active settings schemas, and does nothing else to them (#697)', async () => {
        const other = makePluginRow({ config: {} });
        // This process's own plugins first, then the others'.
        db.plugin.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([other]);
        validateMock.mockReturnValue(validatedWith(requiringSchema));
        const warm = jest.spyOn(configSchema, 'warm');
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

        await gatewayOnly().loadAllEnabled();

        expect(db.plugin.findMany).toHaveBeenLastCalledWith({
          where: {
            enabled: true,
            uninstalledAt: null,
            category: {
              in: Object.values(PluginCategory).filter((category) => category !== PluginCategory.DataGateway),
            },
          },
          select: { slug: true, manifestJson: true },
        });
        expect(warm).toHaveBeenCalledWith({
          slug: 'acme.demo-sink',
          version: '1.2.3',
          schema: requiringSchema,
          hostSettings: new Map(),
        });
        // Its `{}` document fails the schema, and that is its own process's to say.
        expectNothingLoadedOrQuarantined(other.slug);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
      });

      it('compiles every settings part their manifests declare, each under its own schema (#581)', async () => {
        const householdSchema = { type: 'object', properties: { channel: { type: 'string' } } };
        db.plugin.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([makePluginRow()]);
        validateMock.mockReturnValue({
          ...validatedWith(requiringSchema),
          manifest: {
            ...manifest,
            scope: 'household',
            config: {
              server: { schema: requiringSchema, secrets: [] },
              household: { schema: householdSchema, secrets: [], required: false },
            },
          } as PluginManifest,
        });
        const warm = jest.spyOn(configSchema, 'warm');

        await gatewayOnly().loadAllEnabled();

        expect(warm.mock.calls).toEqual([
          [{ slug: 'acme.demo-sink', version: '1.2.3', schema: householdSchema, hostSettings: new Map() }],
          [{ slug: 'acme.demo-sink', version: '1.2.3', schema: requiringSchema, hostSettings: new Map() }],
        ]);
      });

      it('skips one whose stored manifest fails re-validation, quietly (#697)', async () => {
        const other = makePluginRow();
        db.plugin.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([other]);
        validateMock.mockImplementation(() => {
          throw new Error('manifest drifted');
        });
        const warm = jest.spyOn(configSchema, 'warm');
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

        await gatewayOnly().loadAllEnabled();

        expect(warm).not.toHaveBeenCalled();
        expectNothingLoadedOrQuarantined(other.slug);
        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        warn.mockRestore();
        error.mockRestore();
      });

      it('logs a failed read of their plugins and finishes the boot, which costs only the head start (#697)', async () => {
        db.plugin.findMany.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('connection reset'));
        const warm = jest.spyOn(configSchema, 'warm');
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

        await expect(gatewayOnly().loadAllEnabled()).resolves.toBeUndefined();

        expect(warm).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection reset'));
        warn.mockRestore();
      });

      it('reads no other plugins when this process loads every category (#697)', async () => {
        db.plugin.findMany.mockResolvedValue([]);

        await loader.loadAllEnabled();

        expect(db.plugin.findMany).toHaveBeenCalledTimes(1);
      });
    });

    it('still quarantines a plugin whose stored manifest fails re-validation, before its settings are judged (#697)', async () => {
      const row = makePluginRow({ config: {} });
      db.plugin.findMany.mockResolvedValue([row]);
      validateMock.mockImplementation(() => {
        throw new Error('manifest drifted');
      });
      const assertUsable = jest.spyOn(configSchema, 'assertUsable');
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.loadAllEnabled();

      expect(assertUsable).not.toHaveBeenCalled();
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ loadFailed: true, loadError: 'manifest drifted' }) }),
      );
      error.mockRestore();
    });
  });

  // The supervisor of a plugin's separate process gives up on one that keeps
  // crashing, and the plugin is quarantined as one whose load failed, though
  // it had loaded and run.
  describe('a running plugin whose separate process keeps crashing (#197)', () => {
    const crashed = new Error("Plugin 'crashy-gateway' was stopped: its separate process crashed 3 times");
    let dispose: jest.Mock<Promise<void>, []>;

    beforeEach(() => {
      dispose = jest.fn().mockResolvedValue(undefined);
      registry.register(
        'crashy-gateway',
        {
          dispose,
          executionMode: PluginExecutionMode.SeparateProcess,
          pluginId: 'plugin-crashy',
          slug: 'crashy-gateway',
          category: PluginCategory.DataGateway,
          scope: PluginScope.Server,
          sha256: sha('a'),
          installedAt: INSTALLED_AT,
          manifest,
          instance: {},
        },
        { enabled: true },
      );
      db.plugin.findUnique.mockResolvedValue(
        makePluginRow({ id: 'plugin-crashy', slug: 'crashy-gateway', category: PluginCategory.DataGateway }),
      );
      db.plugin.update.mockResolvedValue(
        makePluginRow({ id: 'plugin-crashy', slug: 'crashy-gateway', enabled: false, loadFailed: true }),
      );
    });

    it('reads its row again, lets go of it, and quarantines it with the crashes as its load error', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.quarantineRunning('crashy-gateway', dispose, crashed);

      expect(db.plugin.findUnique).toHaveBeenCalledWith({ where: { id: 'plugin-crashy' } });
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(registry.has('crashy-gateway')).toBe(false);
      expect(configService.evict).toHaveBeenCalledWith('crashy-gateway');
      expect(secretSnapshots.evict).toHaveBeenCalledWith('crashy-gateway');
      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { ...copyGuard('plugin-crashy'), enabled: true },
        data: { enabled: false },
      });
      expect(db.plugin.update).toHaveBeenCalledWith({
        where: copyGuard('plugin-crashy'),
        data: { loadFailed: true, loadError: crashed.message },
        select: { id: true, slug: true, enabled: true, loadFailed: true, loadError: true },
      });
      expect(emitter.emit.mock.calls.map(([name]) => name)).toEqual([
        PluginEvent.LoadFailed,
        PluginEvent.UnitSwitchedOff,
      ]);
      // It had loaded, so the log doesn't say its load failed.
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("Plugin 'crashy-gateway' stopped running — quarantining"),
        expect.anything(),
      );
      error.mockRestore();
    });

    // Nobody is in scope when a process crashes for the third time: the
    // quarantine's writes and events are the system's.
    it('quarantines it in a system actor scope of its own', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation();
      let inScope = false;
      systemActorScope.run.mockImplementation(async (_reason: string, fn: () => unknown) => {
        inScope = true;

        try {
          return await fn();
        } finally {
          inScope = false;
        }
      });
      const seen: boolean[] = [];
      db.plugin.findUnique.mockImplementation((() => {
        seen.push(inScope);

        return Promise.resolve(makePluginRow({ id: 'plugin-crashy', slug: 'crashy-gateway' }));
      }) as unknown as typeof db.plugin.findUnique);
      emitter.emit.mockImplementation(() => {
        seen.push(inScope);

        return true;
      });

      await loader.quarantineRunning('crashy-gateway', dispose, crashed);

      expect(systemActorScope.run).toHaveBeenCalledWith('plugin-process-quarantine', expect.any(Function));
      expect(seen).toEqual([true, true, true]);
    });

    // An update approved while the old artifact ran moved the row on, and
    // waits for a restart. The old artifact's crashes say nothing about the
    // new one, so the row stays enabled; the plugin is let go of all the same.
    it('guards the switch-off on the artifact that ran, so a row that has moved on stays enabled (#1094)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePluginRow({ id: 'plugin-crashy', slug: 'crashy-gateway', installedSha256: 'b'.repeat(64) }),
      );
      db.plugin.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.quarantineRunning('crashy-gateway', dispose, crashed);

      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { ...copyGuard('plugin-crashy'), enabled: true },
        }),
      );
      expect(db.plugin.update).toHaveBeenCalledWith(expect.objectContaining({ where: copyGuard('plugin-crashy') }));
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(registry.has('crashy-gateway')).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        "Left plugin 'crashy-gateway' as it is: its row no longer names the install that stopped running",
      );
      warn.mockRestore();
      error.mockRestore();
    });

    // Uninstalled and installed again from the same artifact while the old
    // copy's process ran on: the row keeps its id and checksum, and only its
    // install time says it is another install, which the old copy's crashes
    // say nothing about. An uninstall that nothing followed leaves a
    // tombstone, which no quarantine writes on either (#197).
    it.each<[string, Partial<Plugin>]>([
      ['installed again from the same artifact', { installedAt: new Date('2026-11-01T00:00:00Z') }],
      ['uninstalled', { enabled: false, uninstalledAt: new Date('2026-11-01T00:00:00Z') }],
    ])('guards both writes on the install that ran, so a row %s since is left as it is', async (_since, moved) => {
      db.plugin.findUnique.mockResolvedValue(makePluginRow({ id: 'plugin-crashy', slug: 'crashy-gateway', ...moved }));
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      db.plugin.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await loader.quarantineRunning('crashy-gateway', dispose, crashed);

      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { ...copyGuard('plugin-crashy', INSTALLED_AT), enabled: true } }),
      );
      expect(db.plugin.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: copyGuard('plugin-crashy', INSTALLED_AT) }),
      );
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(dispose).toHaveBeenCalledTimes(1);
      warn.mockRestore();
      error.mockRestore();
    });

    // Disabled or uninstalled while its last process crashed: that switch is
    // its own record, and the loader must not claim it.
    it('quarantines nothing for a plugin the server has let go of already', async () => {
      await registry.drop('crashy-gateway');
      dispose.mockClear();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await loader.quarantineRunning('crashy-gateway', dispose, crashed);

      expect(db.plugin.findUnique).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(dispose).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("'crashy-gateway'"));
      warn.mockRestore();
    });

    // The supervisor names the copy whose process crashed by the `dispose`
    // its starter answered with. Another copy under the same slug, one a
    // second load registered say, is not the one that crashed.
    it('quarantines nothing when the slug names another copy than the one that crashed', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const disposeOfAnotherCopy = jest.fn().mockResolvedValue(undefined);

      await loader.quarantineRunning('crashy-gateway', disposeOfAnotherCopy, crashed);

      expect(registry.get('crashy-gateway')?.dispose).toBe(dispose);
      expect(dispose).not.toHaveBeenCalled();
      expect(disposeOfAnotherCopy).not.toHaveBeenCalled();
      expect(db.plugin.findUnique).not.toHaveBeenCalled();
      expect(configService.evict).not.toHaveBeenCalled();
      expect(secretSnapshots.evict).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('the server has let go of it already'));
      warn.mockRestore();
    });

    // Reading the row takes a while, and the server can let go of the copy
    // meanwhile. Whatever the slug names by then is not the copy whose
    // process crashed.
    describe('when the server lets go of it while its row is read', () => {
      const crashyRow = makePluginRow({ id: 'plugin-crashy', slug: 'crashy-gateway' });

      /** Answers the read of the row with `row`, once `act` has run. */
      const whileTheRowIsRead = (act: () => Promise<void>, row: typeof crashyRow | null = crashyRow): void => {
        db.plugin.findUnique.mockImplementation((async () => {
          await act();

          return row;
        }) as unknown as typeof db.plugin.findUnique);
      };

      /**
       * Lets go of the copy whose process crashed, and registers another
       * under its slug. Nothing loads a second copy into a running process
       * today; propagating a plugin's state between processes could (#332).
       */
      const loadAnotherCopy = async (disposeOfTheNewCopy: jest.Mock): Promise<void> => {
        const crashedCopy = registry.get('crashy-gateway');
        await registry.drop('crashy-gateway');
        registry.register('crashy-gateway', { ...crashedCopy, dispose: disposeOfTheNewCopy } as LoadedPlugin, {
          enabled: true,
        });
      };

      it('quarantines nothing: that switch is its own record', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        whileTheRowIsRead(() => registry.drop('crashy-gateway'));

        await loader.quarantineRunning('crashy-gateway', dispose, crashed);

        // Once, by the drop above, and not again by the loader.
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(db.plugin.updateMany).not.toHaveBeenCalled();
        expect(db.plugin.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('the server has let go of it already'));
        warn.mockRestore();
      });

      it('leaves alone another copy the slug names by then', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        const disposeOfTheNewCopy = jest.fn().mockResolvedValue(undefined);
        whileTheRowIsRead(() => loadAnotherCopy(disposeOfTheNewCopy));

        await loader.quarantineRunning('crashy-gateway', dispose, crashed);

        expect(registry.get('crashy-gateway')?.dispose).toBe(disposeOfTheNewCopy);
        expect(disposeOfTheNewCopy).not.toHaveBeenCalled();
        expect(configService.evict).not.toHaveBeenCalled();
        expect(secretSnapshots.evict).not.toHaveBeenCalled();
        expect(db.plugin.updateMany).not.toHaveBeenCalled();
        expect(db.plugin.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        warn.mockRestore();
      });

      it('leaves that other copy alone when the row is gone too', async () => {
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
        const disposeOfTheNewCopy = jest.fn().mockResolvedValue(undefined);
        whileTheRowIsRead(() => loadAnotherCopy(disposeOfTheNewCopy), null);

        await loader.quarantineRunning('crashy-gateway', dispose, crashed);

        expect(registry.get('crashy-gateway')?.dispose).toBe(disposeOfTheNewCopy);
        expect(disposeOfTheNewCopy).not.toHaveBeenCalled();
        expect(configService.evict).not.toHaveBeenCalled();
        expect(secretSnapshots.evict).not.toHaveBeenCalled();
        warn.mockRestore();
      });
    });

    // Nothing runs it any more, whatever the database says: it is let go of
    // before anything is written.
    it('lets go of it when its row cannot be read, logs that, and never rejects', async () => {
      db.plugin.findUnique.mockRejectedValue(new Error('connection lost'));
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();

      await expect(loader.quarantineRunning('crashy-gateway', dispose, crashed)).resolves.toBeUndefined();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(registry.has('crashy-gateway')).toBe(false);
      expect(configService.evict).toHaveBeenCalledWith('crashy-gateway');
      expect(secretSnapshots.evict).toHaveBeenCalledWith('crashy-gateway');
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining("Failed to read plugin 'crashy-gateway' to quarantine it"),
        expect.stringContaining('Error: connection lost'),
      );
      error.mockRestore();
    });

    it('lets go of it when its row is gone, and writes nothing', async () => {
      db.plugin.findUnique.mockResolvedValue(null);
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      await loader.quarantineRunning('crashy-gateway', dispose, crashed);

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(registry.has('crashy-gateway')).toBe(false);
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe('onApplicationBootstrap', () => {
    it('runs the whole pass inside a named system actor scope', async () => {
      db.plugin.findMany.mockResolvedValue([]);

      await loader.onApplicationBootstrap();

      expect(systemActorScope.run).toHaveBeenCalledWith('plugin-boot-load', expect.any(Function));
      expect(db.plugin.findMany).toHaveBeenCalled();
    });
  });
});
