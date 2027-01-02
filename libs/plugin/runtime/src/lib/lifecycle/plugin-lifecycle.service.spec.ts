import type { Plugin } from '@bge/database';
import { PluginCategory, PluginExecutionMode, PluginScope, Prisma } from '@bge/database';
import type { PluginLoadRecordRow } from '@bge/database/testing';
import { fakePluginLoadRecords } from '@bge/database/testing';
import { EncryptionService } from '@bge/services';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import { PluginEvent } from '@boardgamesempire/plugin-contract';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { PluginConfigValidationError, PluginSettingsUndeclaredError } from '../config/config-schema.errors';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { PluginUnitSwitchedOffEvent, PluginUnitSwitchedOnEvent } from '../events/consent-unit.events';
import {
  PluginConfigUpdatedEvent,
  PluginExecutionModeChangedEvent,
  PluginUninstalledEvent,
} from '../events/plugin.events';
import { PluginExecutionPolicy } from '../execution/plugin-execution-policy.service';
import type { PluginGrantAuthorityService } from '../grants/plugin-grant-authority.service';
import type { PluginInstanceRegistry } from '../loader/plugin-instance-registry';
import type { ClaimedPluginRow } from '../manifest/manifest-move';
import type { PluginModuleOptions } from '../plugin-module.options';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import { CLEARED_UPDATE_CHECK_RESULT } from '../update-check/update-check-reading';
import {
  PluginExecutionModeUnsupportedError,
  PluginLifecycleAuthorityError,
  PluginLifecycleManifestError,
  PluginLifecycleNotFoundError,
  PluginLifecyclePluginChangedError,
  PluginLifecycleTombstonedError,
} from './lifecycle.errors';
import { PluginLifecycleService } from './plugin-lifecycle.service';

describe('PluginLifecycleService', () => {
  const options = buildPluginModuleOptions();

  /** Data-gateway plugins can run apart, as in the shipped set; named here so the specs don't hang on it (#197). */
  const executionPolicy = new PluginExecutionPolicy(new Set([PluginCategory.DataGateway]), '26.14.0');

  /** The server part's schema types webhookUrl as a string (#581). */
  const activeManifest = buildPluginManifest({
    config: { server: { schema: { type: 'object', properties: { webhookUrl: { type: 'string' } } } } },
  });

  const makePlugin = (overrides: Partial<Plugin> = {}): Plugin => ({
    id: 'plugin-1',
    slug: 'acme.demo-sink',
    version: '1.2.0',
    category: PluginCategory.FeedbackSink,
    scope: PluginScope.Server,
    executionModeOverride: null,
    enabled: false,
    manifestJson: activeManifest as unknown as Prisma.JsonValue,
    config: {},
    loadFailed: false,
    loadError: null,
    installedById: null,
    installedAt: new Date(0),
    updateCheckEnabled: false,
    lastUpdateCheckAt: null,
    latestKnownVersion: null,
    latestKnownChannel: null,
    securityAdvisory: null,
    latestKnownUrl: null,
    latestKnownSha256: null,
    latestKnownRegistrySlug: null,
    latestKnownReleaseNotes: null,
    latestKnownBgeCompat: null,
    knownAdvisories: [],
    updateCheckProblems: [],
    extraReleaseChannels: [],
    installedFromUrl: null,
    installedSha256: 'sha-1',
    registrySlug: null,
    pendingVersion: null,
    pendingManifestJson: null,
    pendingSha256: null,
    pendingSince: null,
    pendingStagingId: null,
    pendingFromUrl: null,
    pendingRegistrySlug: null,
    restartRequired: false,
    uninstalledAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  });

  /**
   * A row of `updateConfig`'s in-transaction claim of the plugin row.
   * `manifest_matches` is the comparison the database performs against the
   * plugin manifest the caller validated; it defaults TRUE because an
   * unmoved plugin manifest is the ordinary case (#578).
   */
  const claimedRow = (
    overrides: Partial<ClaimedPluginRow & { config: Prisma.JsonValue; enabled: boolean }> = {},
  ): ClaimedPluginRow & { config: Prisma.JsonValue; enabled: boolean } => ({
    uninstalled_at: null,
    version: '1.2.0',
    installed_at: new Date(0),
    config: {},
    enabled: false,
    manifest_matches: true,
    ...overrides,
  });

  let db: MockDatabaseService;
  let authority: jest.Mocked<Pick<PluginGrantAuthorityService, 'isServerAdmin'>>;
  let registry: jest.Mocked<Pick<PluginInstanceRegistry, 'has' | 'setEnabled' | 'drop'>>;
  let emitter: { emit: jest.Mock };
  let secrets: PluginSecretService;
  let service: PluginLifecycleService;

  /** The service over this spec's mocks, in a process with `moduleOptions`. */
  const lifecycleService = (moduleOptions: PluginModuleOptions): PluginLifecycleService =>
    new PluginLifecycleService(
      db as never,
      authority as unknown as PluginGrantAuthorityService,
      registry as unknown as PluginInstanceRegistry,
      new PluginConfigSchemaService(),
      secrets,
      emitter as never,
      moduleOptions,
      executionPolicy,
    );

  /** The api's: it loads every category but data-gateway, which the coordinator loads (#1083). */
  const API_OPTIONS = buildPluginModuleOptions({
    loadCategories: Object.values(PluginCategory).filter((c) => c !== PluginCategory.DataGateway),
  });

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  beforeEach(() => {
    db = createMockDatabaseService();
    authority = { isServerAdmin: jest.fn().mockResolvedValue(true) };
    registry = {
      has: jest.fn().mockReturnValue(true),
      setEnabled: jest.fn(),
      drop: jest.fn().mockResolvedValue(undefined),
    };
    emitter = { emit: jest.fn() };
    secrets = new PluginSecretService(
      new EncryptionService({ get: () => 'the-servers-own-key' } as unknown as ConstructorParameters<
        typeof EncryptionService
      >[0]),
    );

    service = lifecycleService(options);

    db.$transaction.mockImplementation((cb) => cb(db));
    db.plugin.updateMany.mockResolvedValue({ count: 1 });
    db.plugin.update.mockResolvedValue(makePlugin());
    db.$queryRaw.mockResolvedValue([claimedRow()] as never);
    db.householdPlugin.findMany.mockResolvedValue([]);
    db.userPlugin.findMany.mockResolvedValue([]);
    db.pluginGrant.deleteMany.mockResolvedValue({ count: 0 });
    db.pluginPermission.deleteMany.mockResolvedValue({ count: 0 });
    db.householdPlugin.deleteMany.mockResolvedValue({ count: 0 });
    db.userPlugin.deleteMany.mockResolvedValue({ count: 0 });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  const emittedEvent = <T>(routingKey: string): T => {
    const call = emitter.emit.mock.calls.find(([key]) => key === routingKey);
    if (!call) {
      throw new Error(`no event emitted on '${routingKey}'`);
    }

    return call[1] as T;
  };

  describe('shared guards', () => {
    it.each(['enable', 'disable', 'uninstall'] as const)('%s requires a server admin', async (method) => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(service[method]({ slug: 'acme.demo-sink', actorId: 'intruder' })).rejects.toThrow(
        PluginLifecycleAuthorityError,
      );
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('updateConfig requires a server admin', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(service.updateConfig({ slug: 'acme.demo-sink', actorId: 'intruder', config: {} })).rejects.toThrow(
        PluginLifecycleAuthorityError,
      );
    });

    it('rejects an unknown slug', async () => {
      db.plugin.findUnique.mockResolvedValue(null);

      await expect(service.enable({ slug: 'ghost', actorId: 'admin-1' })).rejects.toThrow(PluginLifecycleNotFoundError);
    });

    it.each(['enable', 'disable', 'uninstall'] as const)('%s rejects a tombstoned plugin', async (method) => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ uninstalledAt: new Date('2026-08-01T00:00:00Z') }));

      await expect(service[method]({ slug: 'acme.demo-sink', actorId: 'admin-1' })).rejects.toThrow(
        PluginLifecycleTombstonedError,
      );
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('enable / disable', () => {
    it('enable writes the flag under a not-already-enabled guard and emits PluginUnitSwitchedOnEvent for the server unit (#1153)', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: false }));
      db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin({ enabled: true }));

      const result = await service.enable({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(result.enabled).toBe(true);
      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { id: 'plugin-1', enabled: false, uninstalledAt: null },
        data: { enabled: true },
      });

      const event = emittedEvent<PluginUnitSwitchedOnEvent>(PluginEvent.UnitSwitchedOn);
      expect(event).toBeInstanceOf(PluginUnitSwitchedOnEvent);
      expect(event.unit).toEqual({ scopeType: 'Server', pluginId: 'plugin-1', pluginSlug: 'acme.demo-sink' });
      expect(event.act).toBeNull();
      expect(event.before).toEqual(expect.objectContaining({ enabled: false }));
      expect(event.after).toEqual(expect.objectContaining({ enabled: true }));
    });

    it('disable writes the flag and emits PluginUnitSwitchedOffEvent for the server unit (#1153)', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: true }));
      db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin({ enabled: false }));

      const result = await service.disable({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(result.enabled).toBe(false);
      const event = emittedEvent<PluginUnitSwitchedOffEvent>(PluginEvent.UnitSwitchedOff);
      expect(event).toBeInstanceOf(PluginUnitSwitchedOffEvent);
      expect(event.unit).toEqual({ scopeType: 'Server', pluginId: 'plugin-1', pluginSlug: 'acme.demo-sink' });
      expect(event.before).toEqual(expect.objectContaining({ enabled: true }));
      expect(event.after).toEqual(expect.objectContaining({ enabled: false }));
    });

    it('enable is idempotent: state already matches → no write, no event', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: true }));

      const result = await service.enable({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(result.enabled).toBe(true);
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(registry.setEnabled).not.toHaveBeenCalled();
    });

    it('flips the in-process registry so serving follows the DB write without a restart', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: true }));
      db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin({ enabled: false }));

      await service.disable({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(registry.setEnabled).toHaveBeenCalledWith('acme.demo-sink', false);
    });

    it('cold enable — the loader never registered the plugin, so serving needs a restart and the row says so', async () => {
      registry.has.mockReturnValue(false);
      db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: false }));
      db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin({ enabled: true, restartRequired: true }));

      await expect(service.enable({ slug: 'acme.demo-sink', actorId: 'admin-1' })).resolves.toBeDefined();

      expect(registry.setEnabled).not.toHaveBeenCalled();
      // The DB now says enabled but this process holds no instance — without
      // restartRequired that gap would be invisible to diagnostics. The
      // loader's success path clears it on the boot that loads the plugin.
      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { id: 'plugin-1', enabled: false, uninstalledAt: null },
        data: { enabled: true, restartRequired: true },
      });
    });

    it('a warm enable does not demand a restart — the registry flip serves immediately', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: false }));
      db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin({ enabled: true }));

      await service.enable({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { id: 'plugin-1', enabled: false, uninstalledAt: null },
        data: { enabled: true },
      });
    });

    describe('a plugin this process does not load (#1083)', () => {
      const installedAt = new Date('2026-11-01T00:00:00Z');

      // A table that answers the lookup's filter, so the specs assert what a
      // record means rather than the query's shape.
      const loads = fakePluginLoadRecords();
      let apiService: PluginLifecycleService;

      const loadRecord = (overrides: Partial<PluginLoadRecordRow> = {}): PluginLoadRecordRow => ({
        slug: 'demo-gateway',
        processRole: 'coordinator',
        installedAt,
        ready: true,
        heartbeatAt: new Date(),
        ...overrides,
      });

      const gateway = (overrides: Partial<Plugin> = {}): Plugin =>
        makePlugin({ slug: 'demo-gateway', category: PluginCategory.DataGateway, installedAt, ...overrides });

      /** The `data` of the guarded enable write. */
      const enableWrite = () => db.plugin.updateMany.mock.calls[0]?.[0]?.data;

      beforeEach(() => {
        loads.rows = [];
        apiService = lifecycleService(API_OPTIONS);
        // This process never registered it; only a load record can say it is loaded.
        registry.has.mockReturnValue(false);
        db.pluginProcessLoad.findFirst.mockImplementation(loads.findFirst as never);
        db.plugin.findUnique.mockResolvedValue(gateway({ enabled: false }));
        db.plugin.findUniqueOrThrow.mockResolvedValue(gateway({ enabled: true }));
      });

      it("enabling a plugin this process doesn't load needs no restart while a live load record names its install (#1083)", async () => {
        loads.rows = [loadRecord()];

        await apiService.enable({ slug: 'demo-gateway', actorId: 'admin-1' });

        expect(enableWrite()).toEqual({ enabled: true });
      });

      it("enabling a plugin this process doesn't load needs one when no record does (#1083)", async () => {
        await apiService.enable({ slug: 'demo-gateway', actorId: 'admin-1' });

        expect(enableWrite()).toEqual({ enabled: true, restartRequired: true });
      });

      it("enabling a plugin this process doesn't load needs one after a reinstall, whatever the old copy's record says (#1083)", async () => {
        loads.rows = [loadRecord({ installedAt: new Date('2026-10-01T00:00:00Z') })];

        await apiService.enable({ slug: 'demo-gateway', actorId: 'admin-1' });

        expect(enableWrite()).toEqual({ enabled: true, restartRequired: true });
      });

      it("enabling a plugin this process doesn't load needs a restart while its only record is of a load that failed (#1083)", async () => {
        loads.rows = [loadRecord({ ready: false })];

        await apiService.enable({ slug: 'demo-gateway', actorId: 'admin-1' });

        expect(enableWrite()).toEqual({ enabled: true, restartRequired: true });
      });

      it("enabling a plugin updated into data-gateway needs a restart while only the api's old record names its install (#1083)", async () => {
        loads.rows = [loadRecord({ processRole: 'api' })];

        await apiService.enable({ slug: 'demo-gateway', actorId: 'admin-1' });

        expect(enableWrite()).toEqual({ enabled: true, restartRequired: true });
      });

      it('a category this process loads still goes by its own memory', async () => {
        // A feedback sink loads in the api; a live record of another api
        // process says nothing about this one.
        const sink = makePlugin({ slug: 'demo-gateway', installedAt, enabled: false });
        db.plugin.findUnique.mockResolvedValue(sink);
        db.plugin.findUniqueOrThrow.mockResolvedValue({ ...sink, enabled: true });
        loads.rows = [loadRecord({ processRole: 'api' })];

        await apiService.enable({ slug: 'demo-gateway', actorId: 'admin-1' });

        expect(enableWrite()).toEqual({ enabled: true, restartRequired: true });
        expect(db.pluginProcessLoad.findFirst).not.toHaveBeenCalled();
      });

      it("disabling a plugin this process doesn't load asks no load record (#1083)", async () => {
        db.plugin.findUnique.mockResolvedValue(gateway({ enabled: true }));
        db.plugin.findUniqueOrThrow.mockResolvedValue(gateway({ enabled: false }));

        await apiService.disable({ slug: 'demo-gateway', actorId: 'admin-1' });

        expect(enableWrite()).toEqual({ enabled: false });
        expect(db.pluginProcessLoad.findFirst).not.toHaveBeenCalled();
      });
    });

    it('a lost write race resolves idempotently — no event from the losing call', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: false }));
      db.plugin.updateMany.mockResolvedValue({ count: 0 });

      const result = await service.enable({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(result).toBeDefined();
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('updateConfig', () => {
    // The active manifest's server part: { type: 'object', properties: { webhookUrl: { type: 'string' } } }.

    it('persists a schema-valid payload and emits PluginConfigUpdatedEvent with both snapshots', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ config: { webhookUrl: 'https://old.example.test' } }));
      db.$queryRaw.mockResolvedValue([claimedRow({ config: { webhookUrl: 'https://old.example.test' } })] as never);
      db.plugin.update.mockResolvedValue(makePlugin({ config: { webhookUrl: 'https://new.example.test' } }));

      const result = await service.updateConfig({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        config: { webhookUrl: 'https://new.example.test' },
      });

      expect(result.plugin.config).toEqual({ webhookUrl: 'https://new.example.test' });
      // Last-writer-wins by decision: no version/updatedAt fencing, and no
      // uninstalled-plugin guard either, because the row claim before it has
      // already refused an uninstalled plugin and holds the row (#578).
      expect(db.plugin.update).toHaveBeenCalledWith({
        where: { id: 'plugin-1' },
        data: { config: { webhookUrl: 'https://new.example.test' } },
      });

      const event = emittedEvent<PluginConfigUpdatedEvent>(PluginEvent.ConfigUpdated);
      expect(event).toBeInstanceOf(PluginConfigUpdatedEvent);
      expect(event.before.config).toEqual({ webhookUrl: 'https://old.example.test' });
      expect(event.after.config).toEqual({ webhookUrl: 'https://new.example.test' });
    });

    it('reports the document the claim found as the before-snapshot, not the pre-transaction read (#578)', async () => {
      // A second PATCH queued behind a first: it read the config before the
      // first committed, and its claim then returns what the first wrote. The
      // event has to report the change from that document, or the record
      // skips the first PATCH's write.
      db.plugin.findUnique.mockResolvedValue(makePlugin({ config: { webhookUrl: 'https://x.example.test' } }));
      db.$queryRaw.mockResolvedValue([claimedRow({ config: { webhookUrl: 'https://y.example.test' } })] as never);
      db.plugin.update.mockResolvedValue(makePlugin({ config: { webhookUrl: 'https://z.example.test' } }));

      await service.updateConfig({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        config: { webhookUrl: 'https://z.example.test' },
      });

      const event = emittedEvent<PluginConfigUpdatedEvent>(PluginEvent.ConfigUpdated);
      expect(event.before.config).toEqual({ webhookUrl: 'https://y.example.test' });
      expect(event.after.config).toEqual({ webhookUrl: 'https://z.example.test' });
    });

    // Compared with the document the claim read, in the transaction: key
    // order is no change, and the row served is the one read there (#903).
    it('a document equal to the stored one writes nothing and emits nothing (#903)', async () => {
      const stored = { webhookUrl: 'https://same.example.test', retries: 2 };
      db.plugin.findUnique.mockResolvedValue(makePlugin({ config: { webhookUrl: 'https://stale.example.test' } }));
      db.$queryRaw.mockResolvedValue([claimedRow({ config: stored })] as never);
      const current = makePlugin({ config: stored });
      db.plugin.findUniqueOrThrow.mockResolvedValue(current);

      const result = await service.updateConfig({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        config: { retries: 2, webhookUrl: 'https://same.example.test' },
      });

      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(result.plugin).toBe(current);
      expect(db.plugin.findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: 'plugin-1' } });
    });

    /**
     * Server settings the active schema rejects keep the plugin from loading,
     * so an enabled plugin can be switched on and still not run. The write
     * that cures them is what can bring it back, and only a restart loads it:
     * the write says so on the row (#697).
     */
    describe('restart required after a settings write (#697)', () => {
      const cure = { webhookUrl: 'https://cured.example.test' };

      it('a conforming settings write sets restart required when the plugin is enabled and not loaded (#697)', async () => {
        registry.has.mockReturnValue(false);
        db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: true, config: { webhookUrl: 42 } }));
        db.$queryRaw.mockResolvedValue([claimedRow({ enabled: true, config: { webhookUrl: 42 } })] as never);

        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: cure });

        expect(db.plugin.update).toHaveBeenCalledWith({
          where: { id: 'plugin-1' },
          data: { config: cure, restartRequired: true },
        });
      });

      it('a settings write leaves restart required alone when the plugin is loaded (#697)', async () => {
        registry.has.mockReturnValue(true);
        db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: true }));
        db.$queryRaw.mockResolvedValue([claimedRow({ enabled: true })] as never);

        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: cure });

        expect(db.plugin.update).toHaveBeenCalledWith({ where: { id: 'plugin-1' }, data: { config: cure } });
      });

      it('a settings write on a switched-off plugin asks for no restart: switching it on decides that (#697)', async () => {
        registry.has.mockReturnValue(false);
        db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: false }));

        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: cure });

        expect(db.plugin.update).toHaveBeenCalledWith({ where: { id: 'plugin-1' }, data: { config: cure } });
        expect(registry.has).not.toHaveBeenCalled();
      });

      it('asks for no restart when the plugin was switched off while the write waited for the row (#697)', async () => {
        // The pre-transaction read saw it on; the claim sees what a concurrent
        // switch-off committed, and a switched-off plugin owes no restart.
        registry.has.mockReturnValue(false);
        db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: true }));
        db.$queryRaw.mockResolvedValue([claimedRow({ enabled: false })] as never);

        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: cure });

        expect(db.plugin.update).toHaveBeenCalledWith({ where: { id: 'plugin-1' }, data: { config: cure } });
      });

      it('a document equal to the stored one asks for no restart either: it writes nothing (#697, #903)', async () => {
        registry.has.mockReturnValue(false);
        db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: true, config: cure }));
        db.$queryRaw.mockResolvedValue([claimedRow({ enabled: true, config: cure })] as never);
        db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin({ enabled: true, config: cure }));

        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: cure });

        expect(db.plugin.update).not.toHaveBeenCalled();
      });
    });

    describe('the plugin-row claim (#578)', () => {
      it('claims the plugin row FOR NO KEY UPDATE, comparing the plugin manifest it validated against, before the write', async () => {
        db.plugin.findUnique.mockResolvedValue(makePlugin());

        // A document other than the stored `{}`, which would write nothing (#903).
        await service.updateConfig({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          config: { webhookUrl: 'https://x.test' },
        });

        const [strings, ...values] = db.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];
        expect(rawQueryText(strings)).toBe(
          'SELECT uninstalled_at, version, installed_at, config, enabled, manifest_json = ?::jsonb AS manifest_matches ' +
            'FROM plugins WHERE id = ? FOR NO KEY UPDATE',
        );
        expect(values).toEqual([JSON.stringify(activeManifest), 'plugin-1']);
        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.plugin.update.mock.invocationCallOrder[0]);
      });

      it('refuses a document validated against a plugin manifest that was replaced at the same version', async () => {
        db.plugin.findUnique.mockResolvedValue(makePlugin());
        db.$queryRaw.mockResolvedValue([claimedRow({ manifest_matches: false })] as never);

        const refusal = await service
          .updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: {} })
          .catch((err: unknown) => err);

        expect(refusal).toBeInstanceOf(PluginLifecyclePluginChangedError);
        expect((refusal as PluginLifecyclePluginChangedError).kind).toBe('version-activated');
        expect(db.plugin.update).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('refuses a moved version as an activation, naming both versions', async () => {
        db.plugin.findUnique.mockResolvedValue(makePlugin());
        db.$queryRaw.mockResolvedValue([claimedRow({ version: '1.3.0', manifest_matches: false })] as never);

        const refusal = await service
          .updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: {} })
          .catch((err: unknown) => err);

        expect(refusal).toBeInstanceOf(PluginLifecyclePluginChangedError);
        expect(refusal).toMatchObject({ kind: 'version-activated', expectedVersion: '1.2.0', actualVersion: '1.3.0' });
        expect(db.plugin.update).not.toHaveBeenCalled();
      });

      it('refuses after a reinstall over an uninstalled plugin as reinstalled', async () => {
        db.plugin.findUnique.mockResolvedValue(makePlugin());
        db.$queryRaw.mockResolvedValue([claimedRow({ installed_at: new Date(1) })] as never);

        const refusal = await service
          .updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: {} })
          .catch((err: unknown) => err);

        expect(refusal).toBeInstanceOf(PluginLifecyclePluginChangedError);
        expect((refusal as PluginLifecyclePluginChangedError).kind).toBe('reinstalled');
        expect(db.plugin.update).not.toHaveBeenCalled();
      });

      it('refuses a plugin uninstalled after the read with the uninstalled-plugin error', async () => {
        db.plugin.findUnique.mockResolvedValue(makePlugin());
        db.$queryRaw.mockResolvedValue([claimedRow({ uninstalled_at: new Date('2026-08-01T00:00:00Z') })] as never);

        await expect(service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: {} })).rejects.toThrow(
          PluginLifecycleTombstonedError,
        );
        expect(db.plugin.update).not.toHaveBeenCalled();
      });

      it('refuses a plugin whose row vanished after the read as not installed', async () => {
        db.plugin.findUnique.mockResolvedValue(makePlugin());
        db.$queryRaw.mockResolvedValue([] as never);

        await expect(service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: {} })).rejects.toThrow(
          PluginLifecycleNotFoundError,
        );
      });

      it('binds the retry to the plugin manifest now stored and writes against it', async () => {
        const manifestB = { ...activeManifest, version: '1.3.0' };
        const pluginB = makePlugin({ version: '1.3.0', manifestJson: manifestB as unknown as Prisma.JsonValue });

        db.plugin.findUnique.mockResolvedValueOnce(makePlugin()).mockResolvedValueOnce(pluginB);
        db.plugin.update.mockResolvedValue(pluginB);
        db.$queryRaw
          .mockResolvedValueOnce([claimedRow({ manifest_matches: false })] as never)
          .mockResolvedValueOnce([claimedRow({ version: '1.3.0' })] as never);

        await expect(service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: {} })).rejects.toThrow(
          PluginLifecyclePluginChangedError,
        );
        expect(db.plugin.update).not.toHaveBeenCalled();

        await service.updateConfig({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          config: { webhookUrl: 'https://x.test' },
        });

        expect(db.plugin.update).toHaveBeenCalledTimes(1);
        const [, ...retryValues] = db.$queryRaw.mock.calls[1] as unknown as [TemplateStringsArray, ...unknown[]];
        expect(retryValues).toEqual([JSON.stringify(manifestB), 'plugin-1']);
      });
    });

    /**
     * The server's plugin secrets ride the same write as its document, in its
     * transaction, and come back only as status (#581). The table below
     * answers the service's calls the way Postgres would, stamping
     * `updatedAt` from a clock the test moves.
     */
    describe('plugin secrets (#581)', () => {
      const API_KEY = 'sk-live-the-value-itself';
      const STORED_AT = new Date('2026-12-01T09:00:00.000Z');
      const WRITTEN_AT = new Date('2026-12-05T10:00:00.000Z');

      /** The server part declares a required `apiKey` and an optional `webhookUrl` beside its schema. */
      const withSecrets = buildPluginManifest({
        config: {
          server: {
            schema: { type: 'object', properties: { retries: { type: 'number' } } },
            secrets: [
              { name: 'apiKey', label: 'API key', required: true },
              { name: 'webhookUrl', label: 'Webhook URL', required: false },
            ],
          },
        },
      });

      let rows: { ciphertext: string; name: string; updatedAt: Date }[];
      let clock: Date;

      beforeEach(() => {
        rows = [];
        clock = WRITTEN_AT;
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({ manifestJson: withSecrets as unknown as Prisma.JsonValue, config: { retries: 1 } }),
        );
        db.$queryRaw.mockResolvedValue([claimedRow({ config: { retries: 1 } })] as never);
        db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin({ config: { retries: 1 } }));
        db.pluginSecret.findMany.mockImplementation((({ where }: { where: { name: { in: string[] } } }) =>
          Promise.resolve(
            rows.filter((row) => where.name.in.includes(row.name)).map(({ name, updatedAt }) => ({ name, updatedAt })),
          )) as never);
        db.pluginSecret.upsert.mockImplementation((({
          create,
          update,
        }: {
          create: { ciphertext: string; name: string };
          update: { ciphertext: string };
        }) => {
          const existing = rows.find((row) => row.name === create.name);
          if (existing) {
            Object.assign(existing, update, { updatedAt: clock });
          } else {
            rows.push({ name: create.name, ciphertext: create.ciphertext, updatedAt: clock });
          }

          return Promise.resolve({ name: create.name });
        }) as never);
        db.pluginSecret.deleteMany.mockImplementation((({ where }: { where: { name: string } }) => {
          const before = rows.length;
          rows = rows.filter((row) => row.name !== where.name);

          return Promise.resolve({ count: before - rows.length });
        }) as never);
      });

      it('writes a secret alone without touching the document (#581)', async () => {
        const result = await service.updateConfig({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          secrets: { apiKey: API_KEY },
        });

        expect(db.plugin.update).not.toHaveBeenCalled();
        expect(rows.map((row) => row.name)).toEqual(['apiKey']);
        // Encrypted on the way in: the stored ciphertext is not the value.
        expect(rows[0].ciphertext).not.toContain(API_KEY);
        expect(result.secrets).toEqual([
          { name: 'apiKey', set: true, updatedAt: WRITTEN_AT },
          { name: 'webhookUrl', set: false, updatedAt: null },
        ]);
        expect(emitter.emit).toHaveBeenCalledTimes(1);
      });

      it('a request that changes nothing writes and emits nothing (#903)', async () => {
        // The document it holds, and a clear of a secret that is not set.
        const result = await service.updateConfig({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          config: { retries: 1 },
          secrets: { webhookUrl: null },
        });

        expect(db.plugin.update).not.toHaveBeenCalled();
        expect(db.pluginSecret.upsert).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(result.secrets).toEqual([
          { name: 'apiKey', set: false, updatedAt: null },
          { name: 'webhookUrl', set: false, updatedAt: null },
        ]);
      });

      it('a sent secret always writes and emits, even when the value is the same (#581)', async () => {
        rows = [{ name: 'apiKey', ciphertext: 'stored', updatedAt: STORED_AT }];

        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', secrets: { apiKey: API_KEY } });
        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', secrets: { apiKey: API_KEY } });

        // Values are never decrypted to compare: each sent value is a rotation.
        expect(db.pluginSecret.upsert).toHaveBeenCalledTimes(2);
        expect(emitter.emit).toHaveBeenCalledTimes(2);
      });

      it('the settings event names secrets with their times, never values (#581)', async () => {
        rows = [{ name: 'webhookUrl', ciphertext: 'stored', updatedAt: STORED_AT }];
        db.plugin.update.mockResolvedValue(makePlugin({ config: { retries: 2 } }));

        await service.updateConfig({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          config: { retries: 2 },
          secrets: { apiKey: API_KEY },
        });

        const event = emittedEvent<PluginConfigUpdatedEvent>(PluginEvent.ConfigUpdated);
        expect(event.before).toEqual({
          id: 'plugin-1',
          slug: 'acme.demo-sink',
          config: { retries: 1 },
          secrets: { webhookUrl: STORED_AT.toISOString() },
        });
        expect(event.after).toEqual({
          id: 'plugin-1',
          slug: 'acme.demo-sink',
          config: { retries: 2 },
          secrets: { apiKey: WRITTEN_AT.toISOString(), webhookUrl: STORED_AT.toISOString() },
        });
        expect(JSON.stringify(event)).not.toContain(API_KEY);
      });

      it('a clear names the secret it removed on the event, so the change is on record (#581)', async () => {
        rows = [{ name: 'webhookUrl', ciphertext: 'stored', updatedAt: STORED_AT }];

        const result = await service.updateConfig({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          secrets: { webhookUrl: null },
        });

        const event = emittedEvent<PluginConfigUpdatedEvent>(PluginEvent.ConfigUpdated);
        expect(event.before.secrets).toEqual({ webhookUrl: STORED_AT.toISOString() });
        expect(event.after.secrets).toEqual({});
        expect(result.secrets).toEqual([
          { name: 'apiKey', set: false, updatedAt: null },
          { name: 'webhookUrl', set: false, updatedAt: null },
        ]);
      });

      it("refuses the document's and the secrets' issues together in one 422, before any transaction (#581)", async () => {
        const refused = service.updateConfig({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          config: { retries: 'many' },
          secrets: { apiKey: '', token: 'x', webhookUrl: 5 },
        });

        await expect(refused).rejects.toBeInstanceOf(PluginConfigValidationError);
        const { issues } = (await refused.catch((error: unknown) => error)) as PluginConfigValidationError;
        expect(issues.map(({ path, keyword }) => [path, keyword])).toEqual([
          ['/retries', 'type'],
          ['secrets.apiKey', 'secret-empty'],
          ['secrets.token', 'secret-undeclared'],
          ['secrets.webhookUrl', 'secret-not-string'],
        ]);
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it('refuses secrets for a plugin whose manifest has no server part, before any lock (#581)', async () => {
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({
            manifestJson: buildPluginManifest({ config: { server: undefined } }) as unknown as Prisma.JsonValue,
          }),
        );

        await expect(
          service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', secrets: { apiKey: API_KEY } }),
        ).rejects.toEqual(expect.objectContaining({ constructor: PluginSettingsUndeclaredError, part: 'server' }));
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it('a secret written alone sets restart required when the plugin is enabled and not loaded, as a document does (#581, #697)', async () => {
        // A required secret the loader found missing kept the plugin from
        // loading; the write that supplies it is what a restart then loads.
        registry.has.mockReturnValue(false);
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({
            manifestJson: withSecrets as unknown as Prisma.JsonValue,
            enabled: true,
            config: { retries: 1 },
          }),
        );
        db.$queryRaw.mockResolvedValue([claimedRow({ enabled: true, config: { retries: 1 } })] as never);
        db.plugin.update.mockResolvedValue(makePlugin({ enabled: true, restartRequired: true }));

        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', secrets: { apiKey: API_KEY } });

        expect(db.plugin.update).toHaveBeenCalledWith({ where: { id: 'plugin-1' }, data: { restartRequired: true } });
      });

      it('writes the secrets after the plugin-row claim, in its transaction (#581)', async () => {
        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', secrets: { apiKey: API_KEY } });

        const claimAt = db.$queryRaw.mock.invocationCallOrder[0];
        const writeAt = db.pluginSecret.upsert.mock.invocationCallOrder[0];
        expect(claimAt).toBeLessThan(writeAt);
      });

      it("reads the secrets once before a changed write and once after: the event's after-snapshot comes from the status read (#581)", async () => {
        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', secrets: { apiKey: API_KEY } });

        expect(db.pluginSecret.findMany).toHaveBeenCalledTimes(2);
        expect(emittedEvent<PluginConfigUpdatedEvent>(PluginEvent.ConfigUpdated).after.secrets).toEqual({
          apiKey: WRITTEN_AT.toISOString(),
        });
      });

      describe('serverSecretStatus', () => {
        it('lists each declared server secret in declaration order, with whether it is set and since when (#581)', async () => {
          rows = [{ name: 'webhookUrl', ciphertext: 'stored', updatedAt: STORED_AT }];

          await expect(
            service.serverSecretStatus(makePlugin({ manifestJson: withSecrets as unknown as Prisma.JsonValue })),
          ).resolves.toEqual([
            { name: 'apiKey', set: false, updatedAt: null },
            { name: 'webhookUrl', set: true, updatedAt: STORED_AT },
          ]);
        });

        it('runs no query for a plugin whose server part declares no secret (#581)', async () => {
          await expect(service.serverSecretStatus(makePlugin())).resolves.toEqual([]);
          expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
        });

        it('answers null and logs the slug when the read fails: the write it follows has committed (#581)', async () => {
          const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
          db.pluginSecret.findMany.mockRejectedValue(new Error('connection lost'));

          await expect(
            service.serverSecretStatus(makePlugin({ manifestJson: withSecrets as unknown as Prisma.JsonValue })),
          ).resolves.toBeNull();
          expect(logged).toHaveBeenCalledWith(expect.stringContaining("'acme.demo-sink'"), expect.any(String));
          logged.mockRestore();
        });

        it('answers null for a stored manifest that no longer re-validates, rather than throwing (#581)', async () => {
          const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

          await expect(
            service.serverSecretStatus(makePlugin({ manifestJson: { not: 'a manifest' } as Prisma.JsonValue })),
          ).resolves.toBeNull();
          expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
          logged.mockRestore();
        });
      });
    });

    it('rejects a schema-violating payload with the collected issues — no write, no event', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin());

      await expect(
        service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: { webhookUrl: 42 } }),
      ).rejects.toThrow(PluginConfigValidationError);

      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('carries the violations on the error for the 422 body', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin());

      try {
        await service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: { webhookUrl: 42 } });
        fail('expected PluginConfigValidationError');
      } catch (err) {
        expect(err).toBeInstanceOf(PluginConfigValidationError);
        expect((err as PluginConfigValidationError).issues).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: '/webhookUrl', keyword: 'type' })]),
        );
      }
    });

    it('refuses a write to a plugin whose manifest has no server part, before any lock: it has no server settings (#581)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          manifestJson: buildPluginManifest({ config: { server: undefined } }) as unknown as Prisma.JsonValue,
        }),
      );

      await expect(
        service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: { webhookUrl: 'https://x.test' } }),
      ).rejects.toEqual(expect.objectContaining({ constructor: PluginSettingsUndeclaredError, part: 'server' }));
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('treats an unreadable stored manifest as corrupted server state, never a payload problem', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ manifestJson: { not: 'a manifest' } }));

      await expect(service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: {} })).rejects.toThrow(
        PluginLifecycleManifestError,
      );
      expect(db.plugin.update).not.toHaveBeenCalled();
    });

    it('rejects a tombstoned plugin before validating anything', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ uninstalledAt: new Date('2026-08-01T00:00:00Z') }));

      await expect(service.updateConfig({ slug: 'acme.demo-sink', actorId: 'admin-1', config: {} })).rejects.toThrow(
        PluginLifecycleTombstonedError,
      );
    });
  });

  describe('readServerSettings (#581)', () => {
    const STORED_AT = new Date('2026-12-01T09:00:00.000Z');
    const VALUE = 'sk-live-the-value-itself';

    const SCHEMA = { type: 'object', properties: { retries: { type: 'number' } } };

    /** The server part declares a `retries` setting and two secrets, one of them required. */
    const withSecrets = buildPluginManifest({
      config: {
        server: {
          schema: SCHEMA,
          secrets: [
            { name: 'apiKey', label: { en: 'API key', de: 'API-Schlüssel' }, required: true },
            { name: 'webhookUrl', label: 'Webhook URL', description: 'Where events go', required: false },
          ],
        },
      },
    });

    const withSecretsRow = (overrides: Partial<Plugin> = {}) =>
      makePlugin({ manifestJson: withSecrets as unknown as Prisma.JsonValue, config: { retries: 3 }, ...overrides });

    // A form is drawn from the read alone: the part's schema, and each
    // secret's declaration beside its status (#581).
    it('reads the schema, the stored document and each declared secret in declaration order, never a value', async () => {
      db.plugin.findUnique.mockResolvedValue(withSecretsRow());
      db.pluginSecret.findMany.mockResolvedValue([{ name: 'webhookUrl', updatedAt: STORED_AT }] as never);

      const settings = await service.readServerSettings('acme.demo-sink', 'admin-1');

      expect(settings).toEqual({
        schema: SCHEMA,
        config: { retries: 3 },
        outboundHosts: ['api.example.com'],
        secrets: [
          { name: 'apiKey', label: 'API key', description: null, required: true, set: false, updatedAt: null },
          {
            name: 'webhookUrl',
            label: 'Webhook URL',
            description: 'Where events go',
            required: false,
            set: true,
            updatedAt: STORED_AT,
          },
        ],
      });
      // The Server switch takes no settings document, so the server part has no `required` (#581).
      expect(settings).not.toHaveProperty('required');
      expect(JSON.stringify(settings)).not.toContain(VALUE);
      // The status read never selects the ciphertext column (#581).
      expect(db.pluginSecret.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ select: { name: true, updatedAt: true } }),
      );
    });

    it('lists the hosts the plugin may reach with the stored document (#1293)', async () => {
      const manifest = buildPluginManifest({
        network: { outboundDomains: ['api.example.com', { setting: 'address' }] },
        config: { server: { schema: { type: 'object', properties: { address: { type: 'string', format: 'uri' } } } } },
      });
      const row = (config: Prisma.JsonValue) =>
        makePlugin({ manifestJson: manifest as unknown as Prisma.JsonValue, config });

      db.plugin.findUnique.mockResolvedValueOnce(row({ address: 'http://nas:8000/base' }));
      await expect(service.readServerSettings('acme.demo-sink', 'admin-1')).resolves.toMatchObject({
        outboundHosts: ['api.example.com', 'nas:8000'],
      });

      db.plugin.findUnique.mockResolvedValueOnce(row(null));
      await expect(service.readServerSettings('acme.demo-sink', 'admin-1')).resolves.toMatchObject({
        outboundHosts: ['api.example.com'],
      });
    });

    it("labels each secret in the reader's language, falling back to the server's default (#581)", async () => {
      db.plugin.findUnique.mockResolvedValue(withSecretsRow());
      db.pluginSecret.findMany.mockResolvedValue([]);

      const german = await service.readServerSettings('acme.demo-sink', 'admin-1', 'de');
      const french = await service.readServerSettings('acme.demo-sink', 'admin-1', 'fr');

      expect(german.secrets.map((secret) => secret.label)).toEqual(['API-Schlüssel', 'Webhook URL']);
      expect(french.secrets.map((secret) => secret.label)).toEqual(['API key', 'Webhook URL']);
    });

    it('requires a server admin before reading anything', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(service.readServerSettings('acme.demo-sink', 'intruder')).rejects.toThrow(
        PluginLifecycleAuthorityError,
      );
      expect(db.plugin.findUnique).not.toHaveBeenCalled();
      expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
    });

    it('refuses an unknown slug as not installed', async () => {
      db.plugin.findUnique.mockResolvedValue(null);

      await expect(service.readServerSettings('ghost', 'admin-1')).rejects.toThrow(PluginLifecycleNotFoundError);
    });

    it('refuses an uninstalled plugin, as the write does', async () => {
      db.plugin.findUnique.mockResolvedValue(withSecretsRow({ uninstalledAt: new Date('2026-08-01T00:00:00Z') }));

      await expect(service.readServerSettings('acme.demo-sink', 'admin-1')).rejects.toThrow(
        PluginLifecycleTombstonedError,
      );
      expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
    });

    it('refuses a plugin whose manifest has no server part: it has no server settings to read', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          manifestJson: buildPluginManifest({ config: { server: undefined } }) as unknown as Prisma.JsonValue,
        }),
      );

      await expect(service.readServerSettings('acme.demo-sink', 'admin-1')).rejects.toEqual(
        expect.objectContaining({ constructor: PluginSettingsUndeclaredError, part: 'server' }),
      );
    });

    it('runs no secrets query for a server part that declares no secret', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ config: { webhookUrl: 'https://x.test' } }));

      await expect(service.readServerSettings('acme.demo-sink', 'admin-1')).resolves.toEqual(
        expect.objectContaining({ config: { webhookUrl: 'https://x.test' }, secrets: [] }),
      );
      expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
    });

    it('treats an unreadable stored manifest as corrupted server state', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ manifestJson: { not: 'a manifest' } }));

      await expect(service.readServerSettings('acme.demo-sink', 'admin-1')).rejects.toThrow(
        PluginLifecycleManifestError,
      );
    });

    it('reads a stored document that is not an object as an empty one', async () => {
      db.plugin.findUnique.mockResolvedValue(withSecretsRow({ config: null }));
      db.pluginSecret.findMany.mockResolvedValue([]);

      await expect(service.readServerSettings('acme.demo-sink', 'admin-1')).resolves.toEqual(
        expect.objectContaining({ config: {} }),
      );
    });
  });

  describe('uninstall', () => {
    beforeEach(() => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: true }));
      db.plugin.findUniqueOrThrow.mockResolvedValue(
        makePlugin({ enabled: false, uninstalledAt: new Date('2026-08-16T00:00:00Z'), restartRequired: true }),
      );
    });

    it('tombstones with force-disable, restartRequired, and the staged update cleared — one guarded write', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { id: 'plugin-1', uninstalledAt: null },
        data: {
          enabled: false,
          uninstalledAt: expect.any(Date),
          restartRequired: true,
          pendingVersion: null,
          pendingManifestJson: Prisma.DbNull,
          pendingSha256: null,
          pendingSince: null,
          pendingStagingId: null,
          pendingFromUrl: null,
          pendingRegistrySlug: null,
          extraReleaseChannels: [],
          updateCheckEnabled: false,
          ...CLEARED_UPDATE_CHECK_RESULT,
        },
      });
    });

    it.each([
      ['without purge', undefined],
      ['with purge', true],
    ])("every uninstall clears the plugin's extra release channels, %s (#1099)", async (_label, purgeData) => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData });

      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ extraReleaseChannels: [] }) }),
      );
    });

    // ?includeUninstalled=true shows nothing stale (#1099).
    it.each([
      ['without purge', undefined],
      ['with purge', true],
    ])('every uninstall turns the update check off and clears what it found, %s (#1099)', async (_label, purgeData) => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData });

      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ updateCheckEnabled: false, ...CLEARED_UPDATE_CHECK_RESULT }),
        }),
      );
    });

    it('purges every grant (durable denials included) and the declared-permission catalog — reinstall is fresh consent', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(db.pluginGrant.deleteMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1' } });
      expect(db.pluginPermission.deleteMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1' } });
    });

    it.each([
      ['without purge', undefined],
      ['with purge', true],
    ])("every uninstall deletes the plugin's secrets at every unit, %s (#581)", async (_label, purgeData) => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData });

      // Every unit: the where names the plugin and no scope.
      expect(db.pluginSecret.deleteMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1' } });
      // After the claim, inside the transaction: a lost uninstall race deletes nothing.
      expect(db.plugin.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        db.pluginSecret.deleteMany.mock.invocationCallOrder[0],
      );
      // After the unit rows, so a secret is touched last, as an account
      // deletion's cascade touches `user_plugins` before `plugin_secrets`.
      const unitWrite = purgeData === true ? db.userPlugin.deleteMany : db.userPlugin.updateMany;
      expect(unitWrite.mock.invocationCallOrder[0]).toBeLessThan(
        db.pluginSecret.deleteMany.mock.invocationCallOrder[0],
      );
    });

    it('a concurrent uninstall deletes no secret (#581)', async () => {
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin({ enabled: true }))
        .mockResolvedValueOnce(makePlugin({ uninstalledAt: new Date('2026-08-16T01:00:00Z') }));

      await expect(service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' })).rejects.toThrow(
        PluginLifecycleTombstonedError,
      );
      expect(db.pluginSecret.deleteMany).not.toHaveBeenCalled();
    });

    it('purge resets Plugin.config to an empty document (#581)', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData: true });

      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { id: 'plugin-1', uninstalledAt: null },
        data: expect.objectContaining({ config: {}, uninstalledAt: expect.any(Date) }),
      });
    });

    it('a plain uninstall keeps Plugin.config for a reinstall (#697)', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      const [{ data }] = db.plugin.updateMany.mock.calls[0] as [{ data: Record<string, unknown> }];
      expect(data).not.toHaveProperty('config');
    });

    it("uninstall disables the plugin's DataGateway row and keeps it (#1083)", async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ enabled: true, category: PluginCategory.DataGateway }));
      db.dataGateway.updateMany.mockResolvedValue({ count: 1 });

      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      // Only the flag moves: the row keeps its id and everything on it,
      // because the game sources imported through it hang on it.
      expect(db.dataGateway.updateMany).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1' },
        data: { enabled: false },
      });
      expect(db.dataGateway.delete).not.toHaveBeenCalled();
      expect(db.dataGateway.deleteMany).not.toHaveBeenCalled();
      // Inside the transaction, after the claim: a lost uninstall race moves no row.
      expect(db.plugin.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        db.dataGateway.updateMany.mock.invocationCallOrder[0],
      );
    });

    it('a concurrent uninstall leaves the DataGateway row alone (#1083)', async () => {
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin({ enabled: true, category: PluginCategory.DataGateway }))
        .mockResolvedValueOnce(makePlugin({ uninstalledAt: new Date('2026-08-16T01:00:00Z') }));

      await expect(service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' })).rejects.toThrow(
        PluginLifecycleTombstonedError,
      );
      expect(db.dataGateway.updateMany).not.toHaveBeenCalled();
    });

    it('asks the same of a plugin of another category, which has no row to match (#1083)', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(db.dataGateway.updateMany).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1' },
        data: { enabled: false },
      });
    });

    it('retains household/user config rows by default — they are what the tombstone preserves', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(db.householdPlugin.deleteMany).not.toHaveBeenCalled();
      expect(db.userPlugin.deleteMany).not.toHaveBeenCalled();
    });

    it('purgeData: true deletes the unit config rows too', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData: true });

      expect(db.householdPlugin.deleteMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1' } });
      expect(db.userPlugin.deleteMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1' } });
    });

    // Plugin activity is history: a plain uninstall keeps it, so a reinstall
    // finds it, and a purge takes it with the unit rows (#67).
    it('keeps the plugin activity buckets on a plain uninstall (#67)', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(db.pluginActivityBucket.deleteMany).not.toHaveBeenCalled();
    });

    it('purgeData: true deletes the plugin activity buckets in the uninstall transaction (#67)', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData: true });

      expect(db.pluginActivityBucket.deleteMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1' } });
      // After the claim, inside the transaction: a lost uninstall race deletes nothing.
      expect(db.plugin.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        db.pluginActivityBucket.deleteMany.mock.invocationCallOrder[0],
      );
    });

    it('a concurrent uninstall under purgeData deletes no plugin activity (#67)', async () => {
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin({ enabled: true }))
        .mockResolvedValueOnce(makePlugin({ uninstalledAt: new Date('2026-08-16T01:00:00Z') }));

      await expect(service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData: true })).rejects.toThrow(
        PluginLifecycleTombstonedError,
      );
      expect(db.pluginActivityBucket.deleteMany).not.toHaveBeenCalled();
    });

    it('switches every household and user unit enablement off, after reading the affected units, and keeps their configuration (#1328)', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      // Only `enabled` moves: each unit keeps its configuration, and a
      // reinstall finds every unit off, so switching on again is a consent
      // act under the new sha.
      expect(db.householdPlugin.updateMany).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1', enabled: true },
        data: { enabled: false },
      });
      expect(db.userPlugin.updateMany).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1', enabled: true },
        data: { enabled: false },
      });

      // After both reads: switched off first, the units that were on would
      // be missing from the uninstall event that announces them.
      const lastRead = Math.max(
        db.householdPlugin.findMany.mock.invocationCallOrder[0],
        db.userPlugin.findMany.mock.invocationCallOrder[0],
      );

      expect(lastRead).toBeLessThan(db.householdPlugin.updateMany.mock.invocationCallOrder[0]);
      expect(lastRead).toBeLessThan(db.userPlugin.updateMany.mock.invocationCallOrder[0]);
    });

    it('switches nothing off under purgeData, which deletes the unit enablements (#1328)', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData: true });

      expect(db.householdPlugin.updateMany).not.toHaveBeenCalled();
      expect(db.userPlugin.updateMany).not.toHaveBeenCalled();
    });

    it('snapshots the units AFTER the tombstone claim — a first enable racing this must not be purged unannounced', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData: true });

      // The claim's row lock is what orders a concurrent unit writer (whose
      // path reads the plugin row FOR SHARE) against this snapshot; read
      // before it, a unit committing in that window is purged without ever
      // reaching affectedUnits.
      const claimOrder = db.plugin.updateMany.mock.invocationCallOrder[0];

      expect(claimOrder).toBeLessThan(db.householdPlugin.findMany.mock.invocationCallOrder[0]);
      expect(claimOrder).toBeLessThan(db.userPlugin.findMany.mock.invocationCallOrder[0]);

      // Still before the purge: under purgeData the rows are gone by commit.
      expect(db.householdPlugin.findMany.mock.invocationCallOrder[0]).toBeLessThan(
        db.householdPlugin.deleteMany.mock.invocationCallOrder[0],
      );
      expect(db.userPlugin.findMany.mock.invocationCallOrder[0]).toBeLessThan(
        db.userPlugin.deleteMany.mock.invocationCallOrder[0],
      );
    });

    it('captures the ENABLED units before the purge and carries them on the event and the result', async () => {
      db.householdPlugin.findMany.mockResolvedValue([{ householdId: 'hh_1' }] as never);
      db.userPlugin.findMany.mockResolvedValue([{ userId: 'usr_1' }] as never);

      const result = await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1', purgeData: true });

      expect(db.householdPlugin.findMany).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1', enabled: true },
        select: { householdId: true },
      });
      expect(db.userPlugin.findMany).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1', enabled: true },
        select: { userId: true },
      });

      const expectedUnits = [
        { scopeType: 'Household', householdId: 'hh_1' },
        { scopeType: 'User', userId: 'usr_1' },
      ];
      expect(result.affectedUnits).toEqual(expectedUnits);

      const event = emittedEvent<PluginUninstalledEvent>(PluginEvent.Uninstalled);
      expect(event).toBeInstanceOf(PluginUninstalledEvent);
      expect(event.affectedUnits).toEqual(expectedUnits);
      expect(event.before).toEqual({ id: 'plugin-1', slug: 'acme.demo-sink', version: '1.2.0' });
    });

    it('emits only the uninstalled event — the forced switch-off rides it, not a second switch-off event (#1153)', async () => {
      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(emitter.emit).toHaveBeenCalledTimes(1);
      expect(emitter.emit.mock.calls[0][0]).toBe(PluginEvent.Uninstalled);
    });

    it('uninstall disposes the dropped copy (#1686)', async () => {
      // Held open, so the uninstall is seen waiting for the dispose to settle,
      // not only calling it first.
      let disposed!: () => void;
      registry.drop.mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            disposed = resolve;
          }),
      );

      const uninstalling = service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(registry.drop).toHaveBeenCalledWith('acme.demo-sink');
      // The copy is gone and disposed before anything hears the plugin is uninstalled.
      expect(emitter.emit).not.toHaveBeenCalled();

      disposed();
      await uninstalling;

      expect(emitter.emit).toHaveBeenCalledWith(PluginEvent.Uninstalled, expect.anything());
    });

    it('uninstall asks the registry to drop a never-loaded plugin too: dropping an absent slug is its no-op (#1686)', async () => {
      registry.has.mockReturnValue(false);

      await service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' });

      expect(registry.drop).toHaveBeenCalledWith('acme.demo-sink');
    });

    it('a concurrent uninstall surfaces as the tombstone error, not a partial second purge', async () => {
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin({ enabled: true }))
        .mockResolvedValueOnce(makePlugin({ uninstalledAt: new Date('2026-08-16T01:00:00Z') }));

      await expect(service.uninstall({ slug: 'acme.demo-sink', actorId: 'admin-1' })).rejects.toThrow(
        PluginLifecycleTombstonedError,
      );
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('setExecutionModeOverride (#197, #579)', () => {
    /** A data-gateway plugin: the category the spec's policy lets run apart. */
    const gateway = (overrides: Partial<Plugin> = {}): Plugin =>
      makePlugin({ category: PluginCategory.DataGateway, ...overrides });

    /** The row the write claims under its lock, as the read before the transaction found it. */
    const claimOf = (plugin: Plugin) => ({
      uninstalled_at: plugin.uninstalledAt,
      category: plugin.category,
      enabled: plugin.enabled,
      execution_mode_override: plugin.executionModeOverride,
    });

    /** Arranges the read, the locked claim and the re-read after the write. */
    const arrange = (plugin: Plugin, written: Partial<Plugin>): void => {
      db.plugin.findUnique.mockResolvedValue(plugin);
      db.$queryRaw.mockResolvedValue([claimOf(plugin)] as never);
      db.plugin.findUniqueOrThrow.mockResolvedValue({ ...plugin, ...written });
    };

    const write = () => db.plugin.updateMany.mock.calls[0]?.[0];

    it('sets an override and marks restartRequired when the effective mode changes (#579)', async () => {
      // No override: a data-gateway plugin runs apart; InProcess changes that.
      const plugin = gateway({ enabled: true });
      arrange(plugin, { executionModeOverride: PluginExecutionMode.InProcess, restartRequired: true });

      const result = await service.setExecutionModeOverride({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        mode: PluginExecutionMode.InProcess,
      });

      expect(result.executionModeOverride).toBe(PluginExecutionMode.InProcess);
      expect(write()).toEqual({
        where: { id: 'plugin-1', uninstalledAt: null },
        data: { executionModeOverride: PluginExecutionMode.InProcess, restartRequired: true },
      });
      // The write reads the switch, the category and the override under the
      // row lock, so a racing switch, update or override write can't leave it
      // deciding from a stale read (#197).
      const [strings] = db.$queryRaw.mock.calls[0] as unknown as [TemplateStringsArray];
      expect(rawQueryText(strings)).toBe(
        'SELECT uninstalled_at, category, enabled, execution_mode_override FROM plugins WHERE id = ? FOR NO KEY UPDATE',
      );

      const event = emittedEvent<PluginExecutionModeChangedEvent>(PluginEvent.ExecutionModeChanged);
      expect(event).toBeInstanceOf(PluginExecutionModeChangedEvent);
      expect(event.before).toEqual({ id: 'plugin-1', slug: 'acme.demo-sink', executionModeOverride: null });
      expect(event.after).toEqual({
        id: 'plugin-1',
        slug: 'acme.demo-sink',
        executionModeOverride: PluginExecutionMode.InProcess,
      });
      expect(event.subjectId).toBe('plugin-1');
    });

    it("changing the override of a switched-off plugin that isn't loaded leaves restartRequired alone", async () => {
      // Its next switch-on is a cold one, which asks for the restart itself.
      registry.has.mockReturnValue(false);
      const plugin = gateway({ enabled: false });
      arrange(plugin, { executionModeOverride: PluginExecutionMode.InProcess });

      await service.setExecutionModeOverride({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        mode: PluginExecutionMode.InProcess,
      });

      expect(write()?.data).toEqual({ executionModeOverride: PluginExecutionMode.InProcess });
      expect(emittedEvent(PluginEvent.ExecutionModeChanged)).toBeInstanceOf(PluginExecutionModeChangedEvent);
    });

    it('changing the override of a switched-off plugin still loaded marks restartRequired (#579)', async () => {
      // A warm switch-on would serve the loaded instance in the mode it was
      // loaded in and ask for no restart, so the override write asks for it.
      registry.has.mockReturnValue(true);
      const plugin = gateway({ enabled: false });
      arrange(plugin, { executionModeOverride: PluginExecutionMode.InProcess, restartRequired: true });

      await service.setExecutionModeOverride({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        mode: PluginExecutionMode.InProcess,
      });

      expect(write()?.data).toEqual({ executionModeOverride: PluginExecutionMode.InProcess, restartRequired: true });
      // Asked before the lock, through the pool, never inside the transaction.
      expect(registry.has.mock.invocationCallOrder[0]).toBeLessThan(db.$transaction.mock.invocationCallOrder[0]);
    });

    it('asks a load record whether a plugin another process loads is still loaded, before the lock (#579, #1083)', async () => {
      const loads = fakePluginLoadRecords();
      loads.rows = [
        {
          slug: 'acme.demo-sink',
          processRole: 'coordinator',
          installedAt: new Date(0),
          ready: true,
          heartbeatAt: new Date(),
        },
      ];
      db.pluginProcessLoad.findFirst.mockImplementation(loads.findFirst as never);
      const apiService = lifecycleService(API_OPTIONS);
      registry.has.mockReturnValue(false);
      const plugin = gateway({ enabled: false });
      arrange(plugin, { executionModeOverride: PluginExecutionMode.InProcess, restartRequired: true });

      await apiService.setExecutionModeOverride({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        mode: PluginExecutionMode.InProcess,
      });

      expect(write()?.data).toEqual({ executionModeOverride: PluginExecutionMode.InProcess, restartRequired: true });
      expect(db.pluginProcessLoad.findFirst.mock.invocationCallOrder[0]).toBeLessThan(
        db.$transaction.mock.invocationCallOrder[0],
      );
    });

    it('an override equal to the default sets no restartRequired', async () => {
      // A data-gateway plugin already runs apart, so choosing that changes nothing it runs in.
      const plugin = gateway({ enabled: true });
      arrange(plugin, { executionModeOverride: PluginExecutionMode.SeparateProcess });

      await service.setExecutionModeOverride({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        mode: PluginExecutionMode.SeparateProcess,
      });

      expect(write()?.data).toEqual({ executionModeOverride: PluginExecutionMode.SeparateProcess });
    });

    it('clearing an override back to the default marks restartRequired when the effective mode changes (#579)', async () => {
      const plugin = gateway({ enabled: true, executionModeOverride: PluginExecutionMode.InProcess });
      arrange(plugin, { executionModeOverride: null, restartRequired: true });

      await service.setExecutionModeOverride({ slug: 'acme.demo-sink', actorId: 'admin-1', mode: null });

      expect(write()?.data).toEqual({ executionModeOverride: null, restartRequired: true });
      expect(emittedEvent<PluginExecutionModeChangedEvent>(PluginEvent.ExecutionModeChanged).after).toEqual({
        id: 'plugin-1',
        slug: 'acme.demo-sink',
        executionModeOverride: null,
      });
    });

    it("refuses SeparateProcess for a category that can't run apart", async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ category: PluginCategory.FeedbackSink, enabled: true }));

      const refusal = service.setExecutionModeOverride({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        mode: PluginExecutionMode.SeparateProcess,
      });

      await expect(refusal).rejects.toThrow(PluginExecutionModeUnsupportedError);
      await expect(refusal).rejects.toMatchObject({ slug: 'acme.demo-sink', category: 'feedback-sink' });
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it("re-checks the category under the row lock: an update that moved it to one that can't run apart is refused (#197)", async () => {
      const plugin = gateway({ enabled: true });
      db.plugin.findUnique.mockResolvedValue(plugin);
      db.$queryRaw.mockResolvedValue([{ ...claimOf(plugin), category: PluginCategory.FeedbackSink }] as never);

      await expect(
        service.setExecutionModeOverride({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          mode: PluginExecutionMode.SeparateProcess,
        }),
      ).rejects.toThrow(PluginExecutionModeUnsupportedError);
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('a repeat write emits nothing', async () => {
      const plugin = gateway({ enabled: true, executionModeOverride: PluginExecutionMode.InProcess });
      db.plugin.findUnique.mockResolvedValue(plugin);

      const result = await service.setExecutionModeOverride({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        mode: PluginExecutionMode.InProcess,
      });

      expect(result).toBe(plugin);
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('a write another server admin already made while this one waited for the row writes and emits nothing (#197)', async () => {
      const plugin = gateway({ enabled: true });
      arrange(plugin, { executionModeOverride: PluginExecutionMode.InProcess });
      db.$queryRaw.mockResolvedValue([
        { ...claimOf(plugin), execution_mode_override: PluginExecutionMode.InProcess },
      ] as never);

      const result = await service.setExecutionModeOverride({
        slug: 'acme.demo-sink',
        actorId: 'admin-1',
        mode: PluginExecutionMode.InProcess,
      });

      expect(result.executionModeOverride).toBe(PluginExecutionMode.InProcess);
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses a tombstoned plugin', async () => {
      db.plugin.findUnique.mockResolvedValue(gateway({ uninstalledAt: new Date('2026-08-01T00:00:00Z') }));

      await expect(
        service.setExecutionModeOverride({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          mode: PluginExecutionMode.InProcess,
        }),
      ).rejects.toThrow(PluginLifecycleTombstonedError);
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses a plugin uninstalled while the write waited for the row', async () => {
      const plugin = gateway({ enabled: true });
      db.plugin.findUnique.mockResolvedValue(plugin);
      db.$queryRaw.mockResolvedValue([
        { ...claimOf(plugin), uninstalled_at: new Date('2026-08-01T00:00:00Z') },
      ] as never);

      await expect(
        service.setExecutionModeOverride({
          slug: 'acme.demo-sink',
          actorId: 'admin-1',
          mode: PluginExecutionMode.InProcess,
        }),
      ).rejects.toThrow(PluginLifecycleTombstonedError);
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('requires a server admin', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(
        service.setExecutionModeOverride({ slug: 'acme.demo-sink', actorId: 'intruder', mode: null }),
      ).rejects.toThrow(PluginLifecycleAuthorityError);
      expect(db.plugin.findUnique).not.toHaveBeenCalled();
    });
  });
});
