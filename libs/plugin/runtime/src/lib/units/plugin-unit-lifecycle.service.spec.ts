import type { HouseholdPlugin, Plugin, Prisma, UserPlugin } from '@bge/database';
import { PluginCategory, PluginScope } from '@bge/database';
import { EncryptionService } from '@bge/services';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import { PluginEvent } from '@boardgamesempire/plugin-contract';
import type { PluginManifest, PluginSettingsOverrides } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { PluginConfigValidationError, PluginSettingsUndeclaredError } from '../config/config-schema.errors';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { PluginUnitSwitchedOffEvent } from '../events/consent-unit.events';
import { HouseholdPluginConfigUpdatedEvent, UserPluginConfigUpdatedEvent } from '../events/plugin.events';
import type { PluginGrantAuthorityService } from '../grants/plugin-grant-authority.service';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import { PluginUnitLifecycleService } from './plugin-unit-lifecycle.service';
import {
  PluginUnitAuthorityError,
  PluginUnitHouseholdNotFoundError,
  PluginUnitNotEnrolledError,
  PluginUnitPluginChangedError,
  PluginUnitPluginNotFoundError,
  PluginUnitPluginTombstonedError,
  PluginUnitScopeError,
} from './unit.errors';

describe('PluginUnitLifecycleService', () => {
  const options = buildPluginModuleOptions();

  /**
   * Household-scope manifest with one REQUIRED household-consented check, and
   * a household settings part typing webhookUrl as a string unless `config`
   * replaces it (#581).
   */
  const householdManifest = (config: PluginSettingsOverrides = {}): PluginManifest =>
    buildPluginManifest({
      scope: 'household',
      permissions: {
        declares: ['manage:digest'],
        checks: [
          {
            slug: 'manage:digest',
            required: true,
            reason: { en: 'Stores and manages the digest configuration it owns.' },
            consentScope: 'household',
          },
        ],
      },
      config: {
        household: { schema: { type: 'object', properties: { webhookUrl: { type: 'string' } } }, required: false },
        ...config,
      },
    });

  interface LivingRow {
    readonly installed_at: Date;
    readonly manifest_matches: boolean | null;
    readonly scope: PluginScope;
    readonly uninstalled_at: Date | null;
    readonly version: string;
  }

  const makePlugin = (overrides: Partial<Plugin> = {}): Plugin => ({
    id: 'plugin-1',
    slug: 'acme.demo-sink',
    version: '1.2.0',
    category: PluginCategory.FeedbackSink,
    scope: PluginScope.Household,
    executionModeOverride: null,
    enabled: true,
    manifestJson: householdManifest() as unknown as Prisma.JsonValue,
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
   * A row of the in-transaction `FOR SHARE` re-read.
   *
   * `manifest_matches` is the comparison the database performs, not a column:
   * `manifest_json = $1::jsonb` against the manifest the caller derived its
   * gates from (#368). It defaults TRUE because an unmoved manifest is the
   * ordinary case, and the guard treats anything other than TRUE as a move —
   * so a case that forgets the field refuses loudly instead of quietly
   * skipping the comparison. NULL is what the database really answers when
   * the caller passed no snapshot, and the disable case below uses it.
   */
  const livingRow = (overrides: Partial<LivingRow> = {}): LivingRow => ({
    uninstalled_at: null,
    scope: PluginScope.Household,
    version: '1.2.0',
    installed_at: new Date(0),
    manifest_matches: true,
    ...overrides,
  });

  /** Index of the first `$queryRaw` call whose SQL matches. */
  const rawCallIndex = (pattern: RegExp): number =>
    db.$queryRaw.mock.calls.findIndex((call: readonly unknown[]) => pattern.test(rawQueryText(call[0])));

  const HOUSEHOLD_LOCK = /FROM households h .* FOR SHARE/;
  const PLUGIN_ROW = /FROM plugins WHERE id = \? FOR SHARE/;
  const USER_LOCK = /FROM users u .* FOR KEY SHARE/;

  /** The household share lock finds no live row: the household is missing or soft-deleted. */
  const householdGone = () =>
    db.$queryRaw.mockImplementation(((query: unknown) =>
      Promise.resolve(HOUSEHOLD_LOCK.test(rawQueryText(query)) ? [] : [livingRow()])) as never);

  const makeHouseholdRow = (overrides: Partial<HouseholdPlugin> = {}): HouseholdPlugin => ({
    id: 'hp-1',
    householdId: 'hh-1',
    pluginId: 'plugin-1',
    enabled: true,
    config: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  });

  const makeUserRow = (overrides: Partial<UserPlugin> = {}): UserPlugin => ({
    id: 'up-1',
    userId: 'user-1',
    pluginId: 'plugin-1',
    enabled: true,
    config: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  });

  const enableInput = { slug: 'acme.demo-sink', householdId: 'hh-1', actorId: 'admin-1' };

  let db: MockDatabaseService;
  let authority: jest.Mocked<Pick<PluginGrantAuthorityService, 'householdAdminStanding'>>;
  let emitter: { emit: jest.Mock };
  let service: PluginUnitLifecycleService;

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  beforeEach(() => {
    db = createMockDatabaseService();
    db.$transaction.mockImplementation((cb) => cb(db));
    db.plugin.findUnique.mockResolvedValue(makePlugin());
    // The in-transaction liveness re-read (FOR SHARE): alive by default.
    db.$queryRaw.mockResolvedValue([livingRow()] as never);
    db.pluginGrant.findMany.mockResolvedValue([]);
    authority = {
      householdAdminStanding: jest.fn().mockResolvedValue('admin'),
    };
    emitter = { emit: jest.fn() };

    service = new PluginUnitLifecycleService(
      db as never,
      authority as unknown as PluginGrantAuthorityService,
      new PluginConfigSchemaService(),
      new PluginSecretService(
        new EncryptionService({ get: () => 'the-servers-own-key' } as unknown as ConstructorParameters<
          typeof EncryptionService
        >[0]),
      ),
      emitter as never,
      options,
    );
  });

  const emittedEvents = () => emitter.emit.mock.calls.map(([name, event]) => ({ name, event }));

  // The household's switch-on is a consent act now, in PluginConsentActService
  // (#1150). The unit transaction it used to exercise here is the one the
  // settings PATCH and disable still open, so the guards are pinned through them.
  describe('the household unit transaction', () => {
    const configInput = { ...enableInput, config: { webhookUrl: 'https://x' } };

    it('opens the transaction household row first: share lock, plugin-row re-read, then the unit enablement, with no lock of its own on the unit (#1152)', async () => {
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.householdPlugin.update.mockResolvedValue(makeHouseholdRow());

      await service.updateHouseholdConfig(configInput);

      // Nothing orders two writers of one unit enablement: the later write wins.
      expect(db.$executeRaw).not.toHaveBeenCalled();

      const householdAt = rawCallIndex(HOUSEHOLD_LOCK);
      const livenessAt = rawCallIndex(PLUGIN_ROW);
      expect(rawQueryText(db.$queryRaw.mock.calls[livenessAt][0])).toContain(
        'SELECT uninstalled_at, scope, version, installed_at, manifest_json = ?::jsonb AS manifest_matches ' +
          'FROM plugins WHERE id = ? FOR SHARE',
      );

      // The household row comes first (#548): a soft-delete holds it while it
      // runs and touches no plugin table, so taking it first can only queue.
      //
      // The plugin row precedes the unit enablement, the order a consent act
      // takes them in too, with its decisions between: no two of these writers
      // can each hold a row the other waits on.
      const householdOrder = db.$queryRaw.mock.invocationCallOrder[householdAt];
      const livenessOrder = db.$queryRaw.mock.invocationCallOrder[livenessAt];
      const readOrder = db.householdPlugin.findUnique.mock.invocationCallOrder[0];
      const writeOrder = db.householdPlugin.update.mock.invocationCallOrder[0];
      expect(householdOrder).toBeLessThan(livenessOrder);
      expect(livenessOrder).toBeLessThan(readOrder);
      expect(readOrder).toBeLessThan(writeOrder);
    });

    it('refuses when a concurrent activation promoted a new version after the manifest was read', async () => {
      // The config was validated against 1.2.0's schema. Writing it under
      // 1.3.0 would apply a judgment against a schema that is gone.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.$queryRaw.mockResolvedValue([livingRow({ version: '1.3.0' })] as never);

      await expect(service.updateHouseholdConfig(configInput)).rejects.toMatchObject({
        name: 'PluginUnitPluginChangedError',
        kind: 'version-activated',
      });
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
    });

    it('refuses a SAME-VERSION reinstall — a tombstone reinstall replaces the manifest in place', async () => {
      // The installer's reinstall branch updates manifestJson on the same
      // row at possibly the same version, stamping a fresh installedAt.
      // Version alone cannot see that, so installedAt is carried too.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.$queryRaw.mockResolvedValue([livingRow({ installed_at: new Date(9_000) })] as never);

      await expect(service.updateHouseholdConfig(configInput)).rejects.toMatchObject({
        name: 'PluginUnitPluginChangedError',
        kind: 'reinstalled',
      });
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
    });

    it('classifies a DIFFERENT-version reinstall as a reinstall, not an activation', async () => {
      // A reinstall installs whatever version it was handed, so it can move
      // version AND installedAt. installedAt is tested first because the
      // installer is its only writer — testing version first would report
      // this as an activation and tell the client consent survived, when
      // the reinstall's uninstall purged every grant.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.$queryRaw.mockResolvedValue([livingRow({ version: '1.3.0', installed_at: new Date(9_000) })] as never);

      await expect(service.updateHouseholdConfig(configInput)).rejects.toMatchObject({
        name: 'PluginUnitPluginChangedError',
        kind: 'reinstalled',
        expectedVersion: '1.2.0',
        actualVersion: '1.3.0',
      });
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
    });

    it('refuses an A-B-A activation pair: both discriminators match while the manifest content moved', async () => {
      // The residual #368 was filed for. Staging refuses only a version equal
      // to the CURRENT one, so activations away from and back to a version are
      // permitted, and that pair restores `version` while never touching
      // `installedAt` — the installer is its only writer. Both discriminators
      // therefore agree with the pre-read while `manifest_json` has been
      // replaced twice, and the config schema is a judgment made against a
      // manifest that is gone.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.$queryRaw.mockResolvedValue([livingRow({ manifest_matches: false })] as never);

      await expect(service.updateHouseholdConfig(configInput)).rejects.toMatchObject({
        name: 'PluginUnitPluginChangedError',
        // Grants SURVIVED — an activation keeps them — which is the whole of
        // what `kind` reports, so this needs no third arm.
        kind: 'version-activated',
        expectedVersion: '1.2.0',
        actualVersion: '1.2.0',
      });
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
    });

    it('says a re-activation REPLACED the content rather than reporting a move from a version to itself', async () => {
      // The reason `kind` staying two-valued still needs a third phrasing:
      // the version-move sentence reads 'activated from 1.2.0 to 1.2.0' here,
      // which describes nothing and reads as a bug in the guard.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.$queryRaw.mockResolvedValue([livingRow({ manifest_matches: false })] as never);

      await expect(service.updateHouseholdConfig(configInput)).rejects.toThrow(
        /re-activated at version 1\.2\.0 with different plugin manifest content/,
      );
    });

    it('compares the manifest in the DATABASE, against the document the gates were derived from', async () => {
      // `jsonb = jsonb` is a normalized comparison, so key order and spacing
      // cannot manufacture a false 409 — which a string or structural compare
      // in this process would have to reproduce for itself. Binding the
      // pre-read document (not the re-read row, and not the validated object,
      // which is a parsed product rather than the stored bytes) is what makes
      // the comparison mean 'the manifest my gates came from'.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.householdPlugin.update.mockResolvedValue(makeHouseholdRow());

      await service.updateHouseholdConfig(configInput);

      const [strings, ...values] = db.$queryRaw.mock.calls[rawCallIndex(PLUGIN_ROW)] as [
        TemplateStringsArray,
        ...unknown[],
      ];
      expect(rawQueryText(strings)).toContain('manifest_json = ?::jsonb AS manifest_matches');
      expect(values[0]).toEqual(JSON.stringify(makePlugin().manifestJson));
    });

    it('treats an unanswered comparison as a move', async () => {
      // Fail closed. `manifest_json` is NOT NULL and the bound document is
      // non-null whenever a snapshot was passed, so the comparison cannot
      // legitimately come back NULL here — and a guard that read 'not false'
      // as 'unchanged' would pass every row a future refactor forgot to
      // answer for.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.$queryRaw.mockResolvedValue([livingRow({ manifest_matches: null })] as never);

      await expect(service.updateHouseholdConfig(configInput)).rejects.toBeInstanceOf(PluginUnitPluginChangedError);
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
    });

    it('binds no manifest on the paths that derive nothing from one', async () => {
      // The other half of the deliberate asymmetry below: the switch-offs do
      // not merely tolerate a moved manifest, they never ask. A NULL
      // parameter makes the comparison NULL, which is why the disable case
      // can carry that row and still succeed.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow({ enabled: true }));
      db.householdPlugin.update.mockResolvedValue(makeHouseholdRow({ enabled: false }));

      await service.disableHousehold(enableInput);

      const [, ...values] = db.$queryRaw.mock.calls[rawCallIndex(PLUGIN_ROW)] as [TemplateStringsArray, ...unknown[]];
      expect(values[0]).toBeNull();
    });

    it('does NOT refuse a version move on disable — no manifest judgment rides a switch flip', async () => {
      // Deliberate asymmetry: refusing here would invent a failure for a
      // path that derived nothing from the manifest.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow({ enabled: true }));
      db.householdPlugin.update.mockResolvedValue(makeHouseholdRow({ enabled: false }));
      db.$queryRaw.mockResolvedValue([livingRow({ version: '1.3.0', manifest_matches: null })] as never);

      await expect(service.disableHousehold(enableInput)).resolves.toMatchObject({ unit: { enabled: false } });
    });

    it('refuses when a concurrent activation re-scoped the plugin to server after the pre-read', async () => {
      // Activation rewrites version/scope/manifestJson together, and the
      // FOR SHARE re-read is what sees it. Household config for a
      // server-scope plugin lands on a surface the manifest gate says cannot
      // exist, so the refusal is the whole point.
      db.$queryRaw.mockResolvedValue([livingRow({ scope: PluginScope.Server })] as never);

      await expect(service.updateHouseholdConfig(configInput)).rejects.toBeInstanceOf(PluginUnitScopeError);
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
      // Refused on the re-read, before the unit enablement is read.
      expect(db.householdPlugin.findUnique).not.toHaveBeenCalled();
    });

    it('refuses inside the transaction when a concurrent uninstall tombstoned the plugin after the pre-read', async () => {
      // The pre-transaction load saw the plugin alive; the FOR SHARE
      // re-read is what keeps a write from committing against a plugin
      // whose purge already promised its unit enablements gone.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.$queryRaw.mockResolvedValue([livingRow({ uninstalled_at: new Date(7) })] as never);

      await expect(service.updateHouseholdConfig(configInput)).rejects.toBeInstanceOf(PluginUnitPluginTombstonedError);
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
    });

    it('refuses the household surface for a server-scope plugin — the scope-coherence rule at the writer', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ scope: PluginScope.Server }));

      await expect(service.updateHouseholdConfig(configInput)).rejects.toBeInstanceOf(PluginUnitScopeError);
    });

    it('refuses a non-admin of the anchoring household', async () => {
      authority.householdAdminStanding.mockResolvedValue('none');

      await expect(service.updateHouseholdConfig(configInput)).rejects.toBeInstanceOf(PluginUnitAuthorityError);
      expect(authority.householdAdminStanding).toHaveBeenCalledWith('admin-1', 'hh-1');
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it("answers the household's own admin as gone, not as refused, once it has been deleted", async () => {
      // A delete that commits after the route's liveness guard but before this
      // check leaves the actor no longer the admin of a live household. The 404
      // keeps the answer the guard and the in-transaction lock give (#553)
      // rather than a 403 that depends on which check the delete landed between.
      authority.householdAdminStanding.mockResolvedValue('deleted');

      await expect(service.updateHouseholdConfig(configInput)).rejects.toBeInstanceOf(PluginUnitHouseholdNotFoundError);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('404s an unknown slug and 410s a tombstone', async () => {
      db.plugin.findUnique.mockResolvedValue(null);
      await expect(service.updateHouseholdConfig(configInput)).rejects.toBeInstanceOf(PluginUnitPluginNotFoundError);

      db.plugin.findUnique.mockResolvedValue(makePlugin({ uninstalledAt: new Date(5) }));
      await expect(service.updateHouseholdConfig(configInput)).rejects.toBeInstanceOf(PluginUnitPluginTombstonedError);
    });
  });

  describe('disableHousehold', () => {
    /** The household part declares a required `token` (#581). */
    const withHouseholdSecret = () =>
      makePlugin({
        manifestJson: householdManifest({
          household: {
            schema: { type: 'object' },
            required: false,
            secrets: [{ name: 'token', label: 'Token', required: true }],
          },
        }) as unknown as Prisma.JsonValue,
      });

    it("answers the household's secret status beside the unit it switched off, read after the event (#581)", async () => {
      const setAt = new Date('2026-12-01T09:00:00.000Z');
      db.plugin.findUnique.mockResolvedValue(withHouseholdSecret());
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.householdPlugin.update.mockResolvedValue(makeHouseholdRow({ enabled: false }));
      db.pluginSecret.findMany.mockResolvedValue([{ name: 'token', updatedAt: setAt }] as never);

      const result = await service.disableHousehold(enableInput);

      expect(result.secrets).toEqual([{ name: 'token', set: true, updatedAt: setAt }]);
      expect(emitter.emit.mock.invocationCallOrder[0]).toBeLessThan(
        db.pluginSecret.findMany.mock.invocationCallOrder[0],
      );
    });

    it('runs no secrets query for a plugin whose household part declares none (#581)', async () => {
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.householdPlugin.update.mockResolvedValue(makeHouseholdRow({ enabled: false }));

      await expect(service.disableHousehold(enableInput)).resolves.toMatchObject({ secrets: [] });
      expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
    });

    it('still answers the switch-off, its event emitted, when the status read fails after the commit (#581)', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      db.plugin.findUnique.mockResolvedValue(withHouseholdSecret());
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.householdPlugin.update.mockResolvedValue(makeHouseholdRow({ enabled: false }));
      db.pluginSecret.findMany.mockRejectedValue(new Error('connection lost'));

      const result = await service.disableHousehold(enableInput);

      expect(result).toEqual({ unit: makeHouseholdRow({ enabled: false }), secrets: null });
      expect(emittedEvents()).toHaveLength(1);
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("'acme.demo-sink'"), expect.any(String));
      logged.mockRestore();
    });

    it('flips the switch and emits PluginUnitSwitchedOffEvent for the household (#1153)', async () => {
      const before = makeHouseholdRow();
      db.householdPlugin.findUnique.mockResolvedValue(before);
      db.householdPlugin.update.mockResolvedValue({ ...before, enabled: false });

      const { unit: row } = await service.disableHousehold(enableInput);

      expect(row.enabled).toBe(false);
      expect(db.householdPlugin.update).toHaveBeenCalledWith({ where: { id: 'hp-1' }, data: { enabled: false } });
      const [{ name, event }] = emittedEvents();
      expect(name).toBe(PluginEvent.UnitSwitchedOff);
      expect(event).toBeInstanceOf(PluginUnitSwitchedOffEvent);
      expect((event as PluginUnitSwitchedOffEvent).before).toMatchObject({ id: before.id, enabled: true });
      expect((event as PluginUnitSwitchedOffEvent).after).toMatchObject({ id: before.id, enabled: false });
      expect((event as PluginUnitSwitchedOffEvent).unit).toEqual({
        scopeType: 'Household',
        pluginId: before.pluginId,
        householdId: before.householdId,
      });
    });

    it('is idempotent on an already-disabled row: no write, no event', async () => {
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow({ enabled: false }));

      await service.disableHousehold(enableInput);

      expect(db.householdPlugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it("404s a household that never enabled the plugin — the household's switch-on, a consent act, is the row creator (#1150)", async () => {
      db.householdPlugin.findUnique.mockResolvedValue(null);

      await expect(service.disableHousehold(enableInput)).rejects.toBeInstanceOf(PluginUnitNotEnrolledError);
    });

    /**
     * A household unit enablement on a plugin re-scoped to server reads
     * `unavailable`, on the household admin's screen with that state, and
     * switching it off is the one operation that can act on it, so this path
     * does not require the household surface the settings PATCH does (#369,
     * #1151).
     */
    it('switches off a household unit on a plugin re-scoped to server, writing only the switch, where the settings PATCH refuses (#1151)', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ scope: PluginScope.Server }));
      db.$queryRaw.mockResolvedValue([livingRow({ scope: PluginScope.Server })] as never);
      const before = makeHouseholdRow();
      db.householdPlugin.findUnique.mockResolvedValue(before);
      db.householdPlugin.update.mockResolvedValue({ ...before, enabled: false });

      const { unit: row } = await service.disableHousehold(enableInput);

      expect(row.enabled).toBe(false);
      expect(db.householdPlugin.update).toHaveBeenCalledWith({ where: { id: 'hp-1' }, data: { enabled: false } });

      await expect(
        service.updateHouseholdConfig({ ...enableInput, config: { webhookUrl: 'https://z' } }),
      ).rejects.toBeInstanceOf(PluginUnitScopeError);
    });
  });

  describe('updateHouseholdConfig', () => {
    it('validates against the active schema, writes last-writer-wins, and emits the config event', async () => {
      const before = makeHouseholdRow();
      db.householdPlugin.findUnique.mockResolvedValue(before);
      db.householdPlugin.update.mockResolvedValue({ ...before, config: { webhookUrl: 'https://z' } });

      await service.updateHouseholdConfig({ ...enableInput, config: { webhookUrl: 'https://z' } });

      expect(db.householdPlugin.update).toHaveBeenCalledWith({
        where: { id: 'hp-1' },
        data: { config: { webhookUrl: 'https://z' } },
      });
      const [{ name, event }] = emittedEvents();
      expect(name).toBe(PluginEvent.ConfigUpdated);
      expect(event).toBeInstanceOf(HouseholdPluginConfigUpdatedEvent);
    });

    it('writes the document and nothing else over one the schema rejects: the next read works the state out from it (#1151)', async () => {
      // The held document reads as needs_configuration. The write changes only
      // the document, and the dormancy a reader reports follows from that.
      const before = makeHouseholdRow({ config: { webhookUrl: 42 } });
      db.householdPlugin.findUnique.mockResolvedValue(before);
      db.householdPlugin.update.mockResolvedValue({ ...before, config: { webhookUrl: 'https://z' } });

      await service.updateHouseholdConfig({ ...enableInput, config: { webhookUrl: 'https://z' } });

      expect(db.householdPlugin.update).toHaveBeenCalledWith({
        where: { id: 'hp-1' },
        data: { config: { webhookUrl: 'https://z' } },
      });
      expect(emittedEvents().map(({ event }) => event.constructor)).toEqual([HouseholdPluginConfigUpdatedEvent]);
    });

    // A write that changes nothing emits nothing. Key order is not a change:
    // the stored jsonb keeps no order to compare (#903).
    it('a document equal to the stored one writes nothing and emits nothing (#903)', async () => {
      const before = makeHouseholdRow({ config: { webhookUrl: 'https://z', retries: 2 } });
      db.householdPlugin.findUnique.mockResolvedValue(before);

      const { unit } = await service.updateHouseholdConfig({
        ...enableInput,
        config: { retries: 2, webhookUrl: 'https://z' },
      });

      expect(db.householdPlugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(unit).toBe(before);
    });

    it('rejects a schema violation with issues[] before any transaction', async () => {
      await expect(
        service.updateHouseholdConfig({ ...enableInput, config: { webhookUrl: 42 } }),
      ).rejects.toBeInstanceOf(PluginConfigValidationError);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('refuses a write to a plugin whose manifest has no household part, before any transaction (#581)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({ manifestJson: householdManifest({ household: undefined }) as unknown as Prisma.JsonValue }),
      );

      await expect(
        service.updateHouseholdConfig({ ...enableInput, config: { webhookUrl: 'https://z' } }),
      ).rejects.toEqual(
        expect.objectContaining({
          constructor: PluginSettingsUndeclaredError,
          slug: 'acme.demo-sink',
          part: 'household',
        }),
      );
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('404s a household that never enabled the plugin', async () => {
      db.householdPlugin.findUnique.mockResolvedValue(null);

      await expect(
        service.updateHouseholdConfig({ ...enableInput, config: { webhookUrl: 'https://z' } }),
      ).rejects.toBeInstanceOf(PluginUnitNotEnrolledError);
    });

    /**
     * A household's plugin secrets ride the same write as its document, in
     * its transaction, and come back only as status (#581). The table below
     * answers the service's calls the way Postgres would.
     */
    describe('plugin secrets (#581)', () => {
      const TOKEN = 'hh-token-the-value-itself';
      const STORED_AT = new Date('2026-12-01T09:00:00.000Z');
      const WRITTEN_AT = new Date('2026-12-05T10:00:00.000Z');

      let rows: { name: string; scopeId: string; updatedAt: Date }[];

      beforeEach(() => {
        rows = [];
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({
            manifestJson: householdManifest({
              household: {
                schema: { type: 'object', properties: { webhookUrl: { type: 'string' } } },
                required: false,
                secrets: [
                  { name: 'token', label: 'Token', required: true },
                  { name: 'signingKey', label: 'Signing key', required: false },
                ],
              },
            }) as unknown as Prisma.JsonValue,
          }),
        );
        db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow({ config: { webhookUrl: 'https://z' } }));
        db.pluginSecret.findMany.mockImplementation((({ where }: { where: { name: { in: string[] } } }) =>
          Promise.resolve(
            rows.filter((row) => where.name.in.includes(row.name)).map(({ name, updatedAt }) => ({ name, updatedAt })),
          )) as never);
        db.pluginSecret.upsert.mockImplementation((({ create }: { create: { name: string; scopeId: string } }) => {
          rows = [
            ...rows.filter((row) => row.name !== create.name),
            { name: create.name, scopeId: create.scopeId, updatedAt: WRITTEN_AT },
          ];

          return Promise.resolve({ name: create.name });
        }) as never);
        db.pluginSecret.deleteMany.mockImplementation((({ where }: { where: { name: string } }) => {
          const before = rows.length;
          rows = rows.filter((row) => row.name !== where.name);

          return Promise.resolve({ count: before - rows.length });
        }) as never);
      });

      it('writes a household secret alone without touching the document, for that household (#581)', async () => {
        const result = await service.updateHouseholdConfig({ ...enableInput, secrets: { token: TOKEN } });

        expect(db.householdPlugin.update).not.toHaveBeenCalled();
        expect(rows).toEqual([{ name: 'token', scopeId: 'hh-1', updatedAt: WRITTEN_AT }]);
        expect(result.secrets).toEqual([
          { name: 'token', set: true, updatedAt: WRITTEN_AT },
          { name: 'signingKey', set: false, updatedAt: null },
        ]);
        expect(emittedEvents().map(({ event }) => event.constructor)).toEqual([HouseholdPluginConfigUpdatedEvent]);
      });

      it('the household event carries id, householdId, pluginId, config and secrets only (#581)', async () => {
        rows = [{ name: 'signingKey', scopeId: 'hh-1', updatedAt: STORED_AT }];
        const before = makeHouseholdRow({ config: { webhookUrl: 'https://z' }, enabled: true });
        db.householdPlugin.findUnique.mockResolvedValue(before);
        db.householdPlugin.update.mockResolvedValue({ ...before, config: { webhookUrl: 'https://y' } });

        await service.updateHouseholdConfig({
          ...enableInput,
          config: { webhookUrl: 'https://y' },
          secrets: { token: TOKEN },
        });

        const [{ event }] = emittedEvents();
        const unit = { id: 'hp-1', householdId: 'hh-1', pluginId: 'plugin-1' };
        // Whole rows would carry the switch and the row's own times too: the
        // event names what the write is about and nothing else.
        expect(event.before).toStrictEqual({
          ...unit,
          config: { webhookUrl: 'https://z' },
          secrets: { signingKey: STORED_AT.toISOString() },
        });
        expect(event.after).toStrictEqual({
          ...unit,
          config: { webhookUrl: 'https://y' },
          secrets: { token: WRITTEN_AT.toISOString(), signingKey: STORED_AT.toISOString() },
        });
        expect(JSON.stringify(event)).not.toContain(TOKEN);
      });

      it('a request that changes nothing writes and emits nothing (#903)', async () => {
        const result = await service.updateHouseholdConfig({
          ...enableInput,
          config: { webhookUrl: 'https://z' },
          secrets: { signingKey: null },
        });

        expect(db.householdPlugin.update).not.toHaveBeenCalled();
        expect(db.pluginSecret.upsert).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
        expect(result.secrets).toEqual([
          { name: 'token', set: false, updatedAt: null },
          { name: 'signingKey', set: false, updatedAt: null },
        ]);
      });

      it('a sent secret always writes and emits, even when the value is the same (#581)', async () => {
        await service.updateHouseholdConfig({ ...enableInput, secrets: { token: TOKEN } });
        await service.updateHouseholdConfig({ ...enableInput, secrets: { token: TOKEN } });

        expect(db.pluginSecret.upsert).toHaveBeenCalledTimes(2);
        expect(emitter.emit).toHaveBeenCalledTimes(2);
      });

      it("refuses the document's and the secrets' issues together in one 422, before any transaction (#581)", async () => {
        const refused = service.updateHouseholdConfig({
          ...enableInput,
          config: { webhookUrl: 42 },
          secrets: { token: 'x'.repeat(4097), apiKey: 'k' },
        });

        await expect(refused).rejects.toBeInstanceOf(PluginConfigValidationError);
        const { issues } = (await refused.catch((error: unknown) => error)) as PluginConfigValidationError;
        expect(issues.map(({ path, keyword }) => [path, keyword])).toEqual([
          ['/webhookUrl', 'type'],
          ['secrets.token', 'secret-too-long'],
          ['secrets.apiKey', 'secret-undeclared'],
        ]);
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it('refuses secrets for a plugin whose manifest has no household part, before any transaction (#581)', async () => {
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({ manifestJson: householdManifest({ household: undefined }) as unknown as Prisma.JsonValue }),
        );

        await expect(service.updateHouseholdConfig({ ...enableInput, secrets: { token: TOKEN } })).rejects.toEqual(
          expect.objectContaining({ constructor: PluginSettingsUndeclaredError, part: 'household' }),
        );
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it('writes the secrets after the household row, the plugin row and the unit enablement, the order the document write takes (#581)', async () => {
        await service.updateHouseholdConfig({ ...enableInput, secrets: { token: TOKEN } });

        const householdOrder = db.$queryRaw.mock.invocationCallOrder[rawCallIndex(HOUSEHOLD_LOCK)];
        const pluginOrder = db.$queryRaw.mock.invocationCallOrder[rawCallIndex(PLUGIN_ROW)];
        const unitOrder = db.householdPlugin.findUnique.mock.invocationCallOrder[0];
        const writeOrder = db.pluginSecret.upsert.mock.invocationCallOrder[0];
        expect(householdOrder).toBeLessThan(pluginOrder);
        expect(pluginOrder).toBeLessThan(unitOrder);
        expect(unitOrder).toBeLessThan(writeOrder);
      });

      it('writes the document before the secrets, as a switch-on writes its unit enablement before them, so the two cannot deadlock (#581)', async () => {
        db.householdPlugin.update.mockResolvedValue(
          makeHouseholdRow({ config: { webhookUrl: 'https://changed.test' } }),
        );

        await service.updateHouseholdConfig({
          ...enableInput,
          config: { webhookUrl: 'https://changed.test' },
          secrets: { token: TOKEN },
        });

        const documentOrder = db.householdPlugin.update.mock.invocationCallOrder[0];
        const secretOrder = db.pluginSecret.upsert.mock.invocationCallOrder[0];
        expect(documentOrder).toBeLessThan(secretOrder);
      });

      it('404s a household that never enabled the plugin, writing no secret (#581)', async () => {
        db.householdPlugin.findUnique.mockResolvedValue(null);

        await expect(
          service.updateHouseholdConfig({ ...enableInput, secrets: { token: TOKEN } }),
        ).rejects.toBeInstanceOf(PluginUnitNotEnrolledError);
        expect(db.pluginSecret.upsert).not.toHaveBeenCalled();
      });
    });
  });

  describe('readHouseholdSettings (#581)', () => {
    const STORED_AT = new Date('2026-12-01T09:00:00.000Z');
    const TOKEN = 'hh-token-the-value-itself';

    const SCHEMA = { type: 'object', properties: { webhookUrl: { type: 'string' } } };

    /** The household part declares a `webhookUrl` setting and a required `token` secret. */
    const withHouseholdSecret = () =>
      makePlugin({
        manifestJson: householdManifest({
          household: {
            schema: SCHEMA,
            required: true,
            secrets: [
              { name: 'token', label: 'Token', required: true },
              { name: 'signingKey', label: 'Signing key', required: false },
            ],
          },
        }) as unknown as Prisma.JsonValue,
      });

    // A household admin never receives the plugin manifest, so the read
    // carries the part's schema, its `required` and each secret's
    // declaration: everything the form is drawn from (#581).
    it('reads the schema, required, the unit document and each declared secret in order, never a value', async () => {
      db.plugin.findUnique.mockResolvedValue(withHouseholdSecret());
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow({ config: { webhookUrl: 'https://z' } }));
      db.pluginSecret.findMany.mockResolvedValue([{ name: 'token', updatedAt: STORED_AT }] as never);

      const settings = await service.readHouseholdSettings(enableInput);

      expect(settings).toEqual({
        schema: SCHEMA,
        required: true,
        config: { webhookUrl: 'https://z' },
        secrets: [
          { name: 'token', label: 'Token', description: null, required: true, set: true, updatedAt: STORED_AT },
          {
            name: 'signingKey',
            label: 'Signing key',
            description: null,
            required: false,
            set: false,
            updatedAt: null,
          },
        ],
      });
      expect(JSON.stringify(settings)).not.toContain(TOKEN);
      expect(db.householdPlugin.findUnique).toHaveBeenCalledWith({
        where: { householdId_pluginId: { householdId: 'hh-1', pluginId: 'plugin-1' } },
      });
      // The status read never selects the ciphertext column, and asks for this household's rows (#581).
      expect(db.pluginSecret.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: { name: true, updatedAt: true },
          where: expect.objectContaining({ pluginId: 'plugin-1', scopeId: 'hh-1' }),
        }),
      );
    });

    it("reads a secret's label in the reader's own language when the request carries one (#581)", async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          manifestJson: householdManifest({
            household: {
              schema: SCHEMA,
              required: false,
              secrets: [{ name: 'token', label: { en: 'Token', de: 'Zugangsschlüssel' }, required: false }],
            },
          }) as unknown as Prisma.JsonValue,
        }),
      );
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      db.pluginSecret.findMany.mockResolvedValue([]);

      const settings = await service.readHouseholdSettings({ ...enableInput, locale: 'de' });

      expect(settings.secrets).toEqual([expect.objectContaining({ name: 'token', label: 'Zugangsschlüssel' })]);
    });

    it('reads a household with no unit enablement as an empty document and every secret unset', async () => {
      db.plugin.findUnique.mockResolvedValue(withHouseholdSecret());
      db.householdPlugin.findUnique.mockResolvedValue(null);
      db.pluginSecret.findMany.mockResolvedValue([]);

      await expect(service.readHouseholdSettings(enableInput)).resolves.toEqual(
        expect.objectContaining({
          config: {},
          secrets: [
            expect.objectContaining({ name: 'token', set: false, updatedAt: null }),
            expect.objectContaining({ name: 'signingKey', set: false, updatedAt: null }),
          ],
        }),
      );
    });

    it('reads a switched-off unit: the settings are kept while it is off', async () => {
      db.householdPlugin.findUnique.mockResolvedValue(
        makeHouseholdRow({ config: { webhookUrl: 'https://kept' }, enabled: false }),
      );

      await expect(service.readHouseholdSettings(enableInput)).resolves.toEqual(
        expect.objectContaining({ config: { webhookUrl: 'https://kept' }, secrets: [] }),
      );
    });

    it('runs no secrets query for a household part that declares none', async () => {
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());

      await service.readHouseholdSettings(enableInput);

      expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
    });

    it('takes no lock and opens no transaction: a read', async () => {
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());

      await service.readHouseholdSettings(enableInput);

      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it('refuses a non-admin of the household before reading its settings', async () => {
      authority.householdAdminStanding.mockResolvedValue('none');

      await expect(service.readHouseholdSettings(enableInput)).rejects.toBeInstanceOf(PluginUnitAuthorityError);
      expect(authority.householdAdminStanding).toHaveBeenCalledWith('admin-1', 'hh-1');
      expect(db.householdPlugin.findUnique).not.toHaveBeenCalled();
      expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
    });

    it("answers the household's own admin as gone, not as refused, once it has been deleted", async () => {
      authority.householdAdminStanding.mockResolvedValue('deleted');

      await expect(service.readHouseholdSettings(enableInput)).rejects.toBeInstanceOf(PluginUnitHouseholdNotFoundError);
    });

    it('404s an unknown slug and 410s an uninstalled plugin', async () => {
      db.plugin.findUnique.mockResolvedValue(null);
      await expect(service.readHouseholdSettings(enableInput)).rejects.toBeInstanceOf(PluginUnitPluginNotFoundError);

      db.plugin.findUnique.mockResolvedValue(makePlugin({ uninstalledAt: new Date(5) }));
      await expect(service.readHouseholdSettings(enableInput)).rejects.toBeInstanceOf(PluginUnitPluginTombstonedError);
    });

    it('refuses a server-scope plugin: it has no household surface', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ scope: PluginScope.Server }));

      await expect(service.readHouseholdSettings(enableInput)).rejects.toBeInstanceOf(PluginUnitScopeError);
    });

    it('refuses a plugin whose manifest has no household part, as the write does: it has no household settings', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({ manifestJson: householdManifest({ household: undefined }) as unknown as Prisma.JsonValue }),
      );

      await expect(service.readHouseholdSettings(enableInput)).rejects.toEqual(
        expect.objectContaining({
          constructor: PluginSettingsUndeclaredError,
          slug: 'acme.demo-sink',
          part: 'household',
        }),
      );
      expect(db.householdPlugin.findUnique).not.toHaveBeenCalled();
    });

    it('reads a stored document that is not an object as an empty one', async () => {
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow({ config: null as never }));

      await expect(service.readHouseholdSettings(enableInput)).resolves.toEqual(
        expect.objectContaining({ config: {} }),
      );
    });
  });

  describe('a household soft-deleted while the write is in flight (#548)', () => {
    const WRITERS = [
      { name: 'disable', write: () => service.disableHousehold(enableInput) },
      {
        name: 'settings PATCH',
        write: () => service.updateHouseholdConfig({ ...enableInput, config: { webhookUrl: 'https://z' } }),
      },
    ];

    it.each(WRITERS)('refuses a $name once the share lock finds the household gone', async ({ write }) => {
      // Every check in front of the transaction saw the household live; the
      // lock is what sees the delete, because it waits for one in flight and
      // re-reads the row after it commits.
      db.householdPlugin.findUnique.mockResolvedValue(makeHouseholdRow());
      householdGone();

      await expect(write()).rejects.toBeInstanceOf(PluginUnitHouseholdNotFoundError);

      // Refused before it took anything else: no plugin-row claim, no unit read, no write.
      expect(rawCallIndex(PLUGIN_ROW)).toBe(-1);
      expect(db.householdPlugin.findUnique).not.toHaveBeenCalled();
      expect(db.householdPlugin.create).not.toHaveBeenCalled();
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('names the household it could not find', async () => {
      householdGone();

      await expect(service.disableHousehold(enableInput)).rejects.toMatchObject({
        name: 'PluginUnitHouseholdNotFoundError',
        householdId: 'hh-1',
      });
    });
  });

  /**
   * A user's own settings (#228): the household's settings write and read,
   * for the one unit a user acts for. The plugin is household-scoped and its
   * manifest declares a user part with a required `personalToken` secret:
   * a user's unit is a surface at every plugin scope (#225).
   */
  describe('user settings (#228)', () => {
    const TOKEN = 'user-token-the-value-itself';
    const STORED_AT = new Date('2026-12-01T09:00:00.000Z');
    const WRITTEN_AT = new Date('2026-12-05T10:00:00.000Z');
    const USER_SCHEMA = { type: 'object', properties: { digestDay: { type: 'string' } } };
    const userInput = { slug: 'acme.demo-sink', userId: 'user-1', actorId: 'user-1' };

    /**
     * A user-scope check: a manifest with a user part must request one, or no
     * user could switch the plugin on to hold user settings (#581).
     */
    const USER_CHECK = {
      slug: 'read:public_content',
      required: false,
      reason: { en: 'Shows public content excerpts inside your digest.' },
      consentScope: 'user',
    } as const;

    /** A manifest at `scope` with a user-scope check and the given settings parts. */
    const userScopedManifest = (scope: 'household' | 'server', config: PluginSettingsOverrides): PluginManifest => {
      const manifest = scope === 'household' ? householdManifest(config) : buildPluginManifest({ scope, config });

      return {
        ...manifest,
        permissions: { ...manifest.permissions, checks: [...manifest.permissions.checks, USER_CHECK] },
      };
    };

    /** The household manifest, with a user part unless `user` replaces it. */
    const withUserPart = (user: PluginSettingsOverrides['user'] = undefined, replace = false) =>
      makePlugin({
        manifestJson: userScopedManifest('household', {
          user: replace
            ? user
            : {
                schema: USER_SCHEMA,
                required: false,
                secrets: [
                  { name: 'personalToken', label: 'Personal token', required: true },
                  { name: 'calendarKey', label: 'Calendar key', required: false },
                ],
              },
        }) as unknown as Prisma.JsonValue,
      });

    let rows: { name: string; scopeId: string; updatedAt: Date }[];

    beforeEach(() => {
      rows = [];
      db.plugin.findUnique.mockResolvedValue(withUserPart());
      db.userPlugin.findUnique.mockResolvedValue(makeUserRow({ config: { digestDay: 'friday' } }));
      db.pluginSecret.findMany.mockImplementation((({ where }: { where: { name: { in: string[] } } }) =>
        Promise.resolve(
          rows.filter((row) => where.name.in.includes(row.name)).map(({ name, updatedAt }) => ({ name, updatedAt })),
        )) as never);
      db.pluginSecret.upsert.mockImplementation((({ create }: { create: { name: string; scopeId: string } }) => {
        rows = [
          ...rows.filter((row) => row.name !== create.name),
          { name: create.name, scopeId: create.scopeId, updatedAt: WRITTEN_AT },
        ];

        return Promise.resolve({ name: create.name });
      }) as never);
      db.pluginSecret.deleteMany.mockImplementation((({ where }: { where: { name: string } }) => {
        const before = rows.length;
        rows = rows.filter((row) => row.name !== where.name);

        return Promise.resolve({ count: before - rows.length });
      }) as never);
    });

    it('a user writes their own settings and secrets; another user is refused (#228)', async () => {
      rows = [{ name: 'calendarKey', scopeId: 'user-1', updatedAt: STORED_AT }];

      // Another user acting on this user's unit is refused before anything is
      // read under a lock or written.
      await expect(
        service.updateUserConfig({ ...userInput, actorId: 'user-2', secrets: { personalToken: 'not-theirs' } }),
      ).rejects.toEqual(expect.objectContaining({ constructor: PluginUnitAuthorityError, actorId: 'user-2' }));
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.pluginSecret.upsert).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();

      const before = makeUserRow({ config: { digestDay: 'friday' } });
      db.userPlugin.findUnique.mockResolvedValue(before);
      db.userPlugin.update.mockResolvedValue({ ...before, config: { digestDay: 'monday' } });

      const result = await service.updateUserConfig({
        ...userInput,
        config: { digestDay: 'monday' },
        secrets: { personalToken: TOKEN },
      });

      expect(db.userPlugin.findUnique).toHaveBeenCalledWith({
        where: { userId_pluginId: { userId: 'user-1', pluginId: 'plugin-1' } },
      });
      expect(db.userPlugin.update).toHaveBeenCalledWith({
        where: { id: 'up-1' },
        data: { config: { digestDay: 'monday' } },
      });
      // The secret is the user's own, stored under their unit.
      expect(rows).toEqual([
        { name: 'calendarKey', scopeId: 'user-1', updatedAt: STORED_AT },
        { name: 'personalToken', scopeId: 'user-1', updatedAt: WRITTEN_AT },
      ]);
      expect(result).toEqual({
        unit: { ...before, config: { digestDay: 'monday' } },
        secrets: [
          { name: 'personalToken', set: true, updatedAt: WRITTEN_AT },
          { name: 'calendarKey', set: true, updatedAt: STORED_AT },
        ],
      });

      const [{ name, event }] = emittedEvents();
      const unit = { id: 'up-1', userId: 'user-1', pluginId: 'plugin-1' };
      expect(name).toBe(PluginEvent.ConfigUpdated);
      expect(event).toBeInstanceOf(UserPluginConfigUpdatedEvent);
      // Names and times, never a value, and none of the row's other columns.
      expect(event.before).toStrictEqual({
        ...unit,
        config: { digestDay: 'friday' },
        secrets: { calendarKey: STORED_AT.toISOString() },
      });
      expect(event.after).toStrictEqual({
        ...unit,
        config: { digestDay: 'monday' },
        secrets: { personalToken: WRITTEN_AT.toISOString(), calendarKey: STORED_AT.toISOString() },
      });
      expect(JSON.stringify(event)).not.toContain(TOKEN);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(JSON.stringify(rows)).not.toContain('not-theirs');
    });

    // No household is involved: the transaction takes the user row, then the
    // plugin row, then the user's unit enablement, then the secrets in name
    // order, the order the user's switch-on takes them in (#228). The user
    // row comes first because the secret insert takes it through its foreign
    // key, and the user's account deletion takes it before it cascades to the
    // unit enablement: taken after the unit enablement, the two deadlock.
    it('takes the user row, the plugin row, then the unit enablement, then writes the document before the secrets (#228)', async () => {
      db.userPlugin.update.mockResolvedValue(makeUserRow({ config: { digestDay: 'monday' } }));

      await service.updateUserConfig({
        ...userInput,
        config: { digestDay: 'monday' },
        secrets: { personalToken: TOKEN },
      });

      expect(rawCallIndex(HOUSEHOLD_LOCK)).toBe(-1);
      const userOrder = db.$queryRaw.mock.invocationCallOrder[rawCallIndex(USER_LOCK)];
      const pluginOrder = db.$queryRaw.mock.invocationCallOrder[rawCallIndex(PLUGIN_ROW)];
      const unitOrder = db.userPlugin.findUnique.mock.invocationCallOrder[0];
      const documentOrder = db.userPlugin.update.mock.invocationCallOrder[0];
      const secretOrder = db.pluginSecret.upsert.mock.invocationCallOrder[0];
      expect(userOrder).toBeLessThan(pluginOrder);
      expect(pluginOrder).toBeLessThan(unitOrder);
      expect(unitOrder).toBeLessThan(documentOrder);
      expect(documentOrder).toBeLessThan(secretOrder);
    });

    it('refuses the write when the manifest moved after the document was judged (#368, #228)', async () => {
      db.$queryRaw.mockResolvedValue([livingRow({ manifest_matches: false, version: '1.3.0' })] as never);

      await expect(service.updateUserConfig({ ...userInput, config: { digestDay: 'monday' } })).rejects.toBeInstanceOf(
        PluginUnitPluginChangedError,
      );
      expect(db.userPlugin.update).not.toHaveBeenCalled();
      expect(db.pluginSecret.upsert).not.toHaveBeenCalled();
    });

    it('a request that changes nothing writes and emits nothing (#903, #228)', async () => {
      const result = await service.updateUserConfig({
        ...userInput,
        config: { digestDay: 'friday' },
        secrets: { calendarKey: null },
      });

      expect(db.userPlugin.update).not.toHaveBeenCalled();
      expect(db.pluginSecret.upsert).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(result.secrets).toEqual([
        { name: 'personalToken', set: false, updatedAt: null },
        { name: 'calendarKey', set: false, updatedAt: null },
      ]);
    });

    it("refuses the document's and the secrets' issues together in one 422, before any transaction (#228)", async () => {
      const refused = service.updateUserConfig({
        ...userInput,
        config: { digestDay: 42 },
        secrets: { personalToken: 'x'.repeat(4097), token: 'k' },
      });

      await expect(refused).rejects.toBeInstanceOf(PluginConfigValidationError);
      const { issues } = (await refused.catch((error: unknown) => error)) as PluginConfigValidationError;
      expect(issues.map(({ path, keyword }) => [path, keyword])).toEqual([
        ['/digestDay', 'type'],
        ['secrets.personalToken', 'secret-too-long'],
        ['secrets.token', 'secret-undeclared'],
      ]);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('refuses a plugin whose manifest has no user part, before any transaction (#228)', async () => {
      db.plugin.findUnique.mockResolvedValue(withUserPart(undefined, true));

      await expect(service.updateUserConfig({ ...userInput, config: { digestDay: 'monday' } })).rejects.toEqual(
        expect.objectContaining({ constructor: PluginSettingsUndeclaredError, slug: 'acme.demo-sink', part: 'user' }),
      );
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it("404s a user who never switched the plugin on, writing no secret: the switch-on is the unit's only creator (#1150, #228)", async () => {
      db.userPlugin.findUnique.mockResolvedValue(null);

      await expect(service.updateUserConfig({ ...userInput, secrets: { personalToken: TOKEN } })).rejects.toEqual(
        expect.objectContaining({ constructor: PluginUnitNotEnrolledError, scopeType: 'User' }),
      );
      expect(db.pluginSecret.upsert).not.toHaveBeenCalled();
    });

    it('accepts a server-scope plugin: a user unit is a surface at every plugin scope (#225, #228)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          scope: PluginScope.Server,
          manifestJson: userScopedManifest('server', {
            user: { schema: USER_SCHEMA, required: false },
          }) as unknown as Prisma.JsonValue,
        }),
      );
      db.$queryRaw.mockResolvedValue([livingRow({ scope: PluginScope.Server })] as never);
      db.userPlugin.update.mockResolvedValue(makeUserRow({ config: { digestDay: 'monday' } }));

      await expect(service.updateUserConfig({ ...userInput, config: { digestDay: 'monday' } })).resolves.toEqual(
        expect.objectContaining({ unit: expect.objectContaining({ config: { digestDay: 'monday' } }) }),
      );
    });

    describe('readUserSettings (#228)', () => {
      const readInput = { slug: 'acme.demo-sink', userId: 'user-1', actorId: 'user-1' };

      it("reads the user part's schema, required, the user's document and each declared secret, never a value", async () => {
        db.pluginSecret.findMany.mockResolvedValue([{ name: 'personalToken', updatedAt: STORED_AT }] as never);

        const settings = await service.readUserSettings(readInput);

        expect(settings).toEqual({
          schema: USER_SCHEMA,
          required: false,
          config: { digestDay: 'friday' },
          secrets: [
            {
              name: 'personalToken',
              label: 'Personal token',
              description: null,
              required: true,
              set: true,
              updatedAt: STORED_AT,
            },
            {
              name: 'calendarKey',
              label: 'Calendar key',
              description: null,
              required: false,
              set: false,
              updatedAt: null,
            },
          ],
        });
        expect(db.userPlugin.findUnique).toHaveBeenCalledWith({
          where: { userId_pluginId: { userId: 'user-1', pluginId: 'plugin-1' } },
        });
        expect(db.pluginSecret.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            select: { name: true, updatedAt: true },
            where: expect.objectContaining({ pluginId: 'plugin-1', scopeId: 'user-1' }),
          }),
        );
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(db.$queryRaw).not.toHaveBeenCalled();
      });

      it('reads a user with no unit enablement as an empty document and every secret unset', async () => {
        db.userPlugin.findUnique.mockResolvedValue(null);

        await expect(service.readUserSettings(readInput)).resolves.toEqual(
          expect.objectContaining({
            config: {},
            secrets: [
              expect.objectContaining({ name: 'personalToken', set: false, updatedAt: null }),
              expect.objectContaining({ name: 'calendarKey', set: false, updatedAt: null }),
            ],
          }),
        );
      });

      it('refuses a plugin whose manifest has no user part, as the write does', async () => {
        db.plugin.findUnique.mockResolvedValue(withUserPart(undefined, true));

        await expect(service.readUserSettings(readInput)).rejects.toEqual(
          expect.objectContaining({ constructor: PluginSettingsUndeclaredError, part: 'user' }),
        );
        expect(db.userPlugin.findUnique).not.toHaveBeenCalled();
      });

      it("refuses another user's read of this user's settings, before the unit or its secrets are read (#228)", async () => {
        await expect(service.readUserSettings({ ...readInput, actorId: 'user-2' })).rejects.toEqual(
          expect.objectContaining({ constructor: PluginUnitAuthorityError, actorId: 'user-2' }),
        );
        expect(db.userPlugin.findUnique).not.toHaveBeenCalled();
        expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
      });

      it('404s an unknown slug and 410s an uninstalled plugin', async () => {
        db.plugin.findUnique.mockResolvedValue(null);
        await expect(service.readUserSettings(readInput)).rejects.toBeInstanceOf(PluginUnitPluginNotFoundError);

        db.plugin.findUnique.mockResolvedValue(makePlugin({ uninstalledAt: new Date(5) }));
        await expect(service.readUserSettings(readInput)).rejects.toBeInstanceOf(PluginUnitPluginTombstonedError);
      });
    });
  });

  describe('user switch-off', () => {
    const userInput = { slug: 'acme.demo-sink', userId: 'user-1' };

    it('disables under the plugin row share lock, writing only the enabled flag, and emits PluginUnitSwitchedOffEvent for the user (#1149, #1152, #1153)', async () => {
      const before = makeUserRow();
      db.userPlugin.findUnique.mockResolvedValue(before);
      db.userPlugin.update.mockResolvedValue({ ...before, enabled: false });

      const { unit: row } = await service.disableUser(userInput);

      const livenessOrder = db.$queryRaw.mock.invocationCallOrder[rawCallIndex(PLUGIN_ROW)];
      expect(livenessOrder).toBeLessThan(db.userPlugin.findUnique.mock.invocationCallOrder[0]);
      expect(db.$executeRaw).not.toHaveBeenCalled();

      expect(db.userPlugin.update).toHaveBeenCalledWith({ where: { id: 'up-1' }, data: { enabled: false } });
      expect(row.enabled).toBe(false);
      const [{ name, event }] = emittedEvents();
      expect(name).toBe(PluginEvent.UnitSwitchedOff);
      expect(event).toBeInstanceOf(PluginUnitSwitchedOffEvent);
      expect((event as PluginUnitSwitchedOffEvent).before).toMatchObject({ id: before.id, enabled: true });
      expect((event as PluginUnitSwitchedOffEvent).after).toMatchObject({ id: before.id, enabled: false });
      expect((event as PluginUnitSwitchedOffEvent).unit).toEqual({
        scopeType: 'User',
        pluginId: before.pluginId,
        userId: before.userId,
      });
    });

    it('is idempotent: a matching state returns unchanged with no write, no event', async () => {
      db.userPlugin.findUnique.mockResolvedValue(makeUserRow({ enabled: false }));

      await service.disableUser(userInput);

      expect(db.userPlugin.update).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it("404s without a unit enablement — the user's switch-on, a consent act, is its only creator (#1150)", async () => {
      db.userPlugin.findUnique.mockResolvedValue(null);

      await expect(service.disableUser(userInput)).rejects.toBeInstanceOf(PluginUnitNotEnrolledError);
    });

    it('410s a tombstoned plugin, both before the transaction and on the in-transaction re-read', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ uninstalledAt: new Date(5) }));
      await expect(service.disableUser(userInput)).rejects.toBeInstanceOf(PluginUnitPluginTombstonedError);

      db.plugin.findUnique.mockResolvedValue(makePlugin());
      db.$queryRaw.mockResolvedValue([livingRow({ uninstalled_at: new Date(6) })] as never);
      await expect(service.disableUser(userInput)).rejects.toBeInstanceOf(PluginUnitPluginTombstonedError);
    });
  });
});
