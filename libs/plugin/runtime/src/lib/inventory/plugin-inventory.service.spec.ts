import type { DatabaseService } from '@bge/database';
import {
  PluginCategory,
  PluginExecutionMode,
  PluginGrantScope,
  PluginGrantStatus,
  PluginNotRunningReason,
  PluginReleaseChannel,
  PluginScope,
  Prisma,
  RiskLevel,
} from '@bge/database';
import { fakePluginLoadRecords } from '@bge/database/testing';
import { I18N_CATALOG_DIR, t } from '@bge/i18n';
import type { MockDatabaseService } from '@bge/testing';
import { batchTransactionCall, createMockDatabaseService, UNIT_BOUND_RULES } from '@bge/testing';
import type { PluginSettingsOverrides } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { PluginConsentCheckClassifier } from '../consent/plugin-consent-check-classifier.service';
import { PluginConsentStandingService } from '../consent/plugin-consent-standing.service';
import { SEPARATE_PROCESS_MIN_NODE_MAJOR } from '../execution/execution-mode';
import { PluginExecutionPolicy } from '../execution/plugin-execution-policy.service';
import { PluginDirectoryLayoutError } from '../loader/loader.errors';
import { mockConsentActGroups } from '../testing/consent-act-groups.fixture';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import {
  PluginInventoryManifestError,
  PluginInventoryNotFoundError,
  PluginInventoryTombstonedError,
} from './inventory.errors';
import type { PluginInventoryCeiling, PluginServerInventoryCeiling } from './plugin-inventory.service';
import { NOT_RUNNING_COPY, PluginInventoryService } from './plugin-inventory.service';

describe('PluginInventoryService', () => {
  const options = buildPluginModuleOptions();

  /** The schema both settings parts use in this spec: it types webhookUrl as a string (#581). */
  const WEBHOOK_SCHEMA = { type: 'object', properties: { webhookUrl: { type: 'string' } } };

  /** A household-scope plugin's settings parts: the server's and each household's, under `WEBHOOK_SCHEMA`. */
  const householdSettings = {
    server: { schema: WEBHOOK_SCHEMA },
    household: { schema: WEBHOOK_SCHEMA, required: false },
  };

  const manifest = buildPluginManifest({ config: { server: { schema: WEBHOOK_SCHEMA } } });
  const INSTALLED_AT = new Date('2026-08-01T00:00:00Z');
  const FIRST_ACT_AT = new Date('2026-11-20T10:00:00.000Z');
  const SECOND_ACT_AT = new Date('2026-11-21T10:00:00.000Z');
  const MANAGE_CANONICAL = 'plugin|acme.demo-sink|manage:digest';

  const grant = (
    slug: string,
    scopeType: PluginGrantScope,
    decidedRiskLevel: RiskLevel = RiskLevel.Low,
    status: PluginGrantStatus = PluginGrantStatus.Granted,
  ) => ({ permissionSlug: slug, scopeType, status, decidedRiskLevel });

  const serverGrants = [
    grant('feedback:read', PluginGrantScope.Server),
    grant(MANAGE_CANONICAL, PluginGrantScope.Server),
  ];

  /** The baseline manifest plus the unit-scope checks a household or user can owe. */
  const manifestWithUnitChecks = (config: PluginSettingsOverrides = householdSettings) => {
    const withChecks = buildPluginManifest({ scope: 'household', config });
    withChecks.permissions.checks = [
      ...withChecks.permissions.checks,
      {
        slug: 'update:calendar',
        required: true,
        reason: { en: 'Writes digest reminders to the household calendar.' },
        consentScope: 'household',
      },
      {
        slug: 'read:public_content',
        required: true,
        reason: { en: 'Shows public content excerpts inside per-user views.' },
        consentScope: 'user',
      },
    ];

    return withChecks;
  };

  /** A row as `INVENTORY_SELECT` returns it — installed, living, no pending update. */
  const row = (overrides: Record<string, unknown> = {}) => ({
    id: 'plugin-1',
    slug: 'acme.demo-sink',
    version: '1.2.0',
    category: PluginCategory.FeedbackSink,
    scope: PluginScope.Server,
    enabled: true,
    restartRequired: false,
    executionModeOverride: null,
    installedAt: INSTALLED_AT,
    uninstalledAt: null,
    installedFromUrl: 'https://registry.test/acme.demo-sink-1.2.0.tgz',
    installedSha256: 'a'.repeat(64),
    registrySlug: 'community',
    pendingVersion: null,
    pendingSince: null,
    pendingSha256: null,
    pendingStagingId: null,
    updateCheckEnabled: false,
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
    manifestJson: manifest,
    // The server's document conforms to the server part's schema, so no unit
    // is dormant over it unless a test arranges that (#697, #581).
    config: {},
    ...overrides,
  });

  /** A server document the server part's schema rejects: it types webhookUrl as a string (#697, #581). */
  const REJECTED_SERVER_DOCUMENT = { webhookUrl: 42 };

  /**
   * Stands in for the caller's permission ceiling. Distinct from any scope a
   * list names, so each assertion can tell which half of a `where` came from
   * the caller.
   */
  const CEILING: Prisma.PluginWhereInput = { id: { in: ['within-the-ceiling'] } };

  let db: MockDatabaseService;
  let standing: PluginConsentStandingService;
  let service: PluginInventoryService;
  let unitCeiling: jest.MockedFunction<PluginInventoryCeiling>;
  let serverCeiling: jest.MockedFunction<PluginServerInventoryCeiling>;

  beforeEach(() => {
    db = createMockDatabaseService();
    // The server-consented checks of the baseline manifest are granted, so a
    // unit enablement reads `on` unless a test makes it owe something (#1149).
    db.pluginGrant.findMany.mockResolvedValue(serverGrants as never);
    // What a stored release is judged against (#1099).
    db.systemSetting.findUniqueOrThrow.mockResolvedValue({
      pluginReleaseChannels: [PluginReleaseChannel.Stable],
    } as never);
    db.pluginRegistrySource.findMany.mockResolvedValue([
      { slug: 'community', enabled: true, releaseChannels: [] },
    ] as never);
    // No consent act recorded unless a test says otherwise (#1153).
    mockConsentActGroups(db);
    db.permission.findMany.mockResolvedValue([{ slug: 'feedback:read', riskLevel: RiskLevel.Low }] as never);
    db.pluginPermission.findMany.mockResolvedValue([{ slug: MANAGE_CANONICAL, riskLevel: RiskLevel.Low }] as never);

    // The real classifier over the mock database, so the standing assertions
    // exercise the consent rule itself rather than a stubbed answer.
    standing = new PluginConsentStandingService(
      new PluginConsentCheckClassifier(db as unknown as DatabaseService),
      options,
    );
    // No process has written a record of a plugin it skipped (#197).
    db.pluginProcessLoad.findMany.mockResolvedValue([]);
    service = new PluginInventoryService(
      db as unknown as DatabaseService,
      standing,
      new PluginConfigSchemaService(),
      // DataGateway runs apart, so a reading here can differ from the request.
      new PluginExecutionPolicy(new Set([PluginCategory.DataGateway]), '26.14.0'),
      options,
    );
    unitCeiling = jest.fn((scope: Prisma.PluginWhereInput) => ({ AND: [scope, CEILING] }));
    serverCeiling = jest.fn(() => CEILING);
  });

  afterEach(() => jest.clearAllMocks());

  /**
   * The required server-scope permission was granted at Low and its catalog
   * risk has since risen, so the consent decision no longer covers (#1336).
   */
  const raiseManageRisk = () =>
    db.pluginPermission.findMany.mockResolvedValue([{ slug: MANAGE_CANONICAL, riskLevel: RiskLevel.High }] as never);

  describe('listForServer', () => {
    it('reads the rows and the count in ONE RepeatableRead transaction (D-CD)', async () => {
      db.plugin.findMany.mockResolvedValue([row()] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const result = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      const { operations, options: txOptions } = batchTransactionCall(db);
      expect(operations).toHaveLength(2);
      expect(txOptions?.isolationLevel).toBe(Prisma.TransactionIsolationLevel.RepeatableRead);
      expect(result.total).toBe(1);
    });

    it('a plugin that needs a restart names the process role to restart (#1096)', async () => {
      db.plugin.findMany.mockResolvedValue([
        row({ id: 'plugin-1', category: PluginCategory.DataGateway, restartRequired: true }),
        row({ id: 'plugin-2', slug: 'acme.other', restartRequired: true }),
        row({ id: 'plugin-3', slug: 'acme.third', category: PluginCategory.DataGateway }),
      ] as never);
      db.plugin.count.mockResolvedValue(3 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      expect(rows.map((entry) => entry.restartProcessRoles)).toEqual([['coordinator'], ['api'], []]);
    });

    it('derives skip/take from the resolved paging and orders by the unique slug', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForServer({ skip: 50, pageSize: 25 }, serverCeiling);

      expect(db.plugin.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 50, take: 25, orderBy: { slug: 'asc' } }),
      );
    });

    it('excludes tombstones by default, and the count sees the SAME predicate (D-CH)', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      const where = { AND: [CEILING, { uninstalledAt: null }] };
      expect(db.plugin.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(db.plugin.count).toHaveBeenCalledWith({ where });
    });

    it('includes tombstones only when explicitly asked (D-CH)', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling, { includeUninstalled: true });

      expect(db.plugin.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { AND: [CEILING, {}] } }));
    });

    // The opt-in admits tombstones; it must not admit what the caller's
    // ceiling leaves out, so the filter goes beside the ceiling and never
    // replaces it.
    it("keeps the caller's ceiling on the rows and the count whatever the tombstone opt-in says", async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      for (const includeUninstalled of [true, false, undefined]) {
        await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling, { includeUninstalled });
      }

      expect(serverCeiling).toHaveBeenCalledTimes(3);
      for (const [args] of [...db.plugin.findMany.mock.calls, ...db.plugin.count.mock.calls]) {
        expect((args?.where as { AND: unknown[] }).AND[0]).toBe(CEILING);
      }
    });

    it('localizes displayName/description for the requested locale', async () => {
      db.plugin.findMany.mockResolvedValue([row()] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling, { locale: 'de' });

      expect(rows[0].displayName).toBe('Demo-Senke');
      expect(rows[0].manifestUnreadable).toBe(false);
    });

    it('falls back to the host default locale when none is supplied', async () => {
      db.plugin.findMany.mockResolvedValue([row()] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      expect(rows[0].displayName).toBe('Demo Sink');
    });

    it('reports where the artifact came from, in one shape (#696)', async () => {
      // Every plugin is installed from a plugin artifact, so provenance has no
      // kind to tell apart: it is the artifact's checksum, link and registry.
      db.plugin.findMany.mockResolvedValue([
        row({ installedFromUrl: 'https://registry.example/x.tgz', registrySlug: 'bge-official' }),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      expect(rows[0].provenance).toStrictEqual({
        sha256: 'a'.repeat(64),
        url: 'https://registry.example/x.tgz',
        registrySlug: 'bge-official',
      });
    });

    it('refuses a stored checksum that is not 64 lowercase hex characters (#1117)', async () => {
      // Only a hand edit of the database can leave one, since the install and
      // an update's activation write the resolver's branded value. The
      // resolver refuses it at boot.
      db.plugin.findMany.mockResolvedValue([row({ installedSha256: 'ABC' })] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      await expect(service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling)).rejects.toBeInstanceOf(
        PluginDirectoryLayoutError,
      );
    });

    it('surfaces a staged update with pendingSince, never updatedAt, and its staging id (#357)', async () => {
      // The staging id is what reject must name. The staged-update read can't
      // present a staging whose manifest no longer validates (a BGE upgrade
      // past its range, say), so this read, which never parses the staged
      // manifest, is where a client finds the id to reject it with.
      const since = new Date('2026-08-20T10:00:00Z');
      db.plugin.findMany.mockResolvedValue([
        row({
          pendingVersion: '1.3.0',
          pendingSince: since,
          pendingSha256: 'b'.repeat(64),
          pendingStagingId: 'staging-a',
        }),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      expect(rows[0].pendingUpdate).toEqual({ version: '1.3.0', since, stagingId: 'staging-a' });
    });

    // #696: approval answers 409 no staged update for a staged row without a
    // checksum, so the list must not offer that row an update to approve.
    it('reports a staged row without a checksum as no staged update, as approval does', async () => {
      db.plugin.findMany.mockResolvedValue([
        row({
          pendingVersion: '1.3.0',
          pendingSince: new Date('2026-08-20T10:00:00Z'),
          pendingStagingId: 'staging-a',
          pendingSha256: null,
        }),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      expect(rows[0].pendingUpdate).toBeNull();
    });

    it('reports no staged update as null rather than an empty object', async () => {
      db.plugin.findMany.mockResolvedValue([row()] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      expect(rows[0].pendingUpdate).toBeNull();
    });

    describe('a corrupt stored manifest degrades its own row (D-CG)', () => {
      it('keeps the identity columns and marks the row', async () => {
        db.plugin.findMany.mockResolvedValue([row({ manifestJson: { nonsense: true } })] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows[0]).toEqual(
          expect.objectContaining({
            slug: 'acme.demo-sink',
            version: '1.2.0',
            enabled: true,
            displayName: null,
            description: null,
            manifestUnreadable: true,
          }),
        );
      });

      it('does not take out the good rows sharing the page', async () => {
        db.plugin.findMany.mockResolvedValue([
          row({ id: 'plugin-2', slug: 'acme.broken-sink', manifestJson: { nonsense: true } }),
          row(),
        ] as never);
        db.plugin.count.mockResolvedValue(2 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows.map((entry) => entry.manifestUnreadable)).toEqual([true, false]);
        expect(rows[1].displayName).toBe('Demo Sink');
      });

      // The row/manifest slug disagreement specifically, not a parse failure:
      // this manifest is fully valid on its own and would serve — it just
      // describes a DIFFERENT plugin, so its canonical permission slugs would
      // resolve against another catalog. Degrading is the honest answer.
      it('degrades a manifest that is valid but describes another plugin', async () => {
        db.plugin.findMany.mockResolvedValue([row({ slug: 'other-sink' })] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows[0]).toEqual(
          expect.objectContaining({ slug: 'other-sink', displayName: null, manifestUnreadable: true }),
        );
      });
    });

    // The Server unit's standing is worked out on the read by the rule the
    // feature-state read applies to it; the Server switch is its own switch,
    // so it has no unit enablement to report (#1336).
    describe("the Server unit's state, dormancy and consent standing (#1336)", () => {
      it('a switched-on row with every server-scope permission granted reads on and owes nothing', async () => {
        db.plugin.findMany.mockResolvedValue([row()] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows[0].unit).toEqual({
          state: 'on',
          dormancy: null,
          consent: { outstanding: [], optionalOff: [], lastActAt: null },
        });
      });

      it('a risk-raised server-scope consent decision reads review_pending and lists the permission as risk_raised', async () => {
        raiseManageRisk();
        db.plugin.findMany.mockResolvedValue([row()] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows[0].unit.state).toBe('review_pending');
        expect(rows[0].unit.dormancy).toBeNull();
        expect(rows[0].unit.consent.outstanding).toEqual([
          expect.objectContaining({
            slug: MANAGE_CANONICAL,
            kind: 'risk_raised',
            required: true,
            riskLevel: RiskLevel.High,
          }),
        ]);
      });

      it('stale consent on an optional server-scope permission reads review_pending and still lists the permission under optionalOff as risk_raised (#1661)', async () => {
        // feedback:read is optional and was granted at Low; the catalog has since
        // raised it. Activation asks the unit to re-consent, so the state agrees.
        db.permission.findMany.mockResolvedValue([{ slug: 'feedback:read', riskLevel: RiskLevel.High }] as never);
        db.plugin.findMany.mockResolvedValue([row()] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows[0].unit.state).toBe('review_pending');
        expect(rows[0].unit.consent.outstanding).toEqual([]);
        expect(rows[0].unit.consent.optionalOff).toEqual([
          expect.objectContaining({ slug: 'feedback:read', kind: 'risk_raised', required: false }),
        ]);
      });

      it('reads off while the Server switch is off, since that switch is its own', async () => {
        db.plugin.findMany.mockResolvedValue([row({ enabled: false })] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows[0].unit.state).toBe('off');
      });

      it('a row whose manifest cannot be read reads unavailable and owes nothing, and the rest of the page is unaffected', async () => {
        raiseManageRisk();
        db.plugin.findMany.mockResolvedValue([
          row({ id: 'plugin-2', slug: 'acme.broken-sink', manifestJson: { nonsense: true } }),
          row(),
        ] as never);
        db.plugin.count.mockResolvedValue(2 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows[0].unit).toEqual({
          state: 'unavailable',
          dormancy: 'unavailable',
          consent: { outstanding: [], optionalOff: [], lastActAt: null },
        });
        expect(rows[1].unit.state).toBe('review_pending');
      });

      it('an uninstalled plugin listed on request reads off and resolves no consent standing', async () => {
        const resolve = jest.spyOn(standing, 'resolve');
        db.plugin.findMany.mockResolvedValue([row({ uninstalledAt: new Date('2026-08-22T00:00:00Z') })] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling, {
          includeUninstalled: true,
        });

        expect(rows[0].unit).toEqual({
          state: 'off',
          dormancy: null,
          consent: { outstanding: [], optionalOff: [], lastActAt: null },
        });
        expect(resolve).not.toHaveBeenCalled();
      });

      it('reads the last consent act of every row on the page with ONE groupBy on the Server coordinates (#1153)', async () => {
        mockConsentActGroups(db, [{ pluginId: 'plugin-2', decidedAt: SECOND_ACT_AT }]);
        db.plugin.findMany.mockResolvedValue([row(), row({ id: 'plugin-2', slug: 'other-sink' })] as never);
        db.plugin.count.mockResolvedValue(2 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(db.pluginConsentAct.groupBy).toHaveBeenCalledTimes(1);
        expect(db.pluginConsentAct.groupBy).toHaveBeenCalledWith({
          by: ['pluginId'],
          where: { pluginId: { in: ['plugin-1', 'plugin-2'] }, scopeType: PluginGrantScope.Server, scopeId: '' },
          _max: { decidedAt: true },
        });
        expect(rows[0].unit.consent.lastActAt).toBeNull();
        expect(rows[1].unit.consent.lastActAt).toEqual(SECOND_ACT_AT);
      });

      it('a row whose manifest cannot be read still reports its last act: an act is a recorded cause (#1153)', async () => {
        mockConsentActGroups(db, [{ pluginId: 'plugin-1', decidedAt: FIRST_ACT_AT }]);
        db.plugin.findMany.mockResolvedValue([row({ manifestJson: { nonsense: true } })] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows[0].unit.consent).toEqual({ outstanding: [], optionalOff: [], lastActAt: FIRST_ACT_AT });
      });

      it('an uninstalled plugin still reports its last act, because acts survive an uninstall (#1153)', async () => {
        mockConsentActGroups(db, [{ pluginId: 'plugin-1', decidedAt: FIRST_ACT_AT }]);
        db.plugin.findMany.mockResolvedValue([row({ uninstalledAt: new Date('2026-08-22T00:00:00Z') })] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling, {
          includeUninstalled: true,
        });

        expect(rows[0].unit.consent).toEqual({ outstanding: [], optionalOff: [], lastActAt: FIRST_ACT_AT });
      });

      it('carries exactly three fields: the Server unit has no unit enablement', async () => {
        db.plugin.findMany.mockResolvedValue([row()] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(Object.keys(rows[0].unit).sort()).toEqual(['consent', 'dormancy', 'state']);
      });

      it("reads needs_configuration for state and dormancy while the server's document fails the active schema, and the rest of the page is unaffected (#697)", async () => {
        // Both rows carry the fixture manifest, whose slug the re-validation
        // cross-checks, so they differ by id and settings alone.
        db.plugin.findMany.mockResolvedValue([
          row({ id: 'plugin-2', config: REJECTED_SERVER_DOCUMENT }),
          row(),
        ] as never);
        db.plugin.count.mockResolvedValue(2 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(rows[0].unit).toMatchObject({ state: 'needs_configuration', dormancy: 'needs_configuration' });
        expect(rows[1].unit).toMatchObject({ state: 'on', dormancy: null });
        // The server's document is judged, never served: the row carries no settings.
        expect(rows[0]).not.toHaveProperty('config');
      });

      it('reads off while the Server switch is off, whatever its document says (#697)', async () => {
        db.plugin.findMany.mockResolvedValue([row({ enabled: false, config: REJECTED_SERVER_DOCUMENT })] as never);
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        // `off` outranks dormancy in the state; the dormancy still says what
        // switching it on would meet.
        expect(rows[0].unit).toMatchObject({ state: 'off', dormancy: 'needs_configuration' });
      });

      it("selects the server's document for the rule (#697)", async () => {
        db.plugin.findMany.mockResolvedValue([] as never);
        db.plugin.count.mockResolvedValue(0 as never);

        await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

        expect(db.plugin.findMany).toHaveBeenCalledWith(
          expect.objectContaining({ select: expect.objectContaining({ config: true }) }),
        );
      });
    });
  });

  describe('the execution mode and what is not running (#197)', () => {
    const gateway = (overrides: Record<string, unknown> = {}) =>
      row({ category: PluginCategory.DataGateway, ...overrides });

    /** A fresh record of a process that skipped the plugin, as `listNotRunning` reads it. */
    const skipRecord = (processRole: string) => ({
      slug: 'acme.demo-sink',
      processRole,
      notRunningReason: PluginNotRunningReason.SeparateProcessUnavailable,
    });

    const NOT_RUNNING_IN_COORDINATOR = {
      processRole: 'coordinator',
      reason: PluginNotRunningReason.SeparateProcessUnavailable,
      code: 'PLUGIN_NOT_RUNNING_SEPARATE_PROCESS_UNAVAILABLE',
      message: t('errors.plugin.not_running_separate_process_unavailable', {
        processRole: 'coordinator',
        minNodeMajor: SEPARATE_PROCESS_MIN_NODE_MAJOR,
      }),
    };

    // A second reason must ship whole: its code and its message key named
    // after the reason, and English copy that names only what the inventory
    // fills in, so a client can key on the code and a screen reader reads
    // real text (#197).
    it.each(Object.values(PluginNotRunningReason))(
      'pins the code, message key and copy of the not-running reason %s (#197)',
      (reason) => {
        const name = reason.replace(/(?<!^)([A-Z])/g, '_$1').toLowerCase();
        const { code, key } = NOT_RUNNING_COPY[reason];
        const catalog: unknown = JSON.parse(readFileSync(join(I18N_CATALOG_DIR, 'en', 'errors.json'), 'utf8'));
        const copy = key
          .split('.')
          .slice(1)
          .reduce<unknown>(
            (node, part) =>
              typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[part] : undefined,
            catalog,
          );

        expect(code).toBe(`PLUGIN_NOT_RUNNING_${name.toUpperCase()}`);
        expect(key).toBe(`errors.plugin.not_running_${name}`);
        expect(typeof copy).toBe('string');
        for (const placeholder of String(copy).match(/\{\w+\}/g) ?? []) {
          expect(['{processRole}', '{minNodeMajor}']).toContain(placeholder);
        }
      },
    );

    it('the list and the detail carry the execution mode reading and notRunning (#197)', async () => {
      db.plugin.findMany.mockResolvedValue([gateway()] as never);
      db.plugin.count.mockResolvedValue(1 as never);
      db.plugin.findUnique.mockResolvedValue(gateway() as never);
      db.pluginProcessLoad.findMany.mockResolvedValue([skipRecord('coordinator')] as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);
      const detail = await service.getBySlug('acme.demo-sink');

      // The manifest asks for in-process; the category runs apart, and no
      // server admin has overridden it.
      const reading = {
        effective: PluginExecutionMode.SeparateProcess,
        requested: PluginExecutionMode.InProcess,
        override: null,
      };
      expect(rows[0]).toMatchObject({ executionMode: reading, notRunning: [NOT_RUNNING_IN_COORDINATOR] });
      expect(detail).toMatchObject({ executionMode: reading, notRunning: [NOT_RUNNING_IN_COORDINATOR] });
      expect(db.pluginProcessLoad.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ OR: [{ slug: 'acme.demo-sink', installedAt: INSTALLED_AT }] }),
        }),
      );
    });

    it('notRunning is empty for a switched-off plugin even while a skip row is fresh (#197)', async () => {
      db.plugin.findMany.mockResolvedValue([gateway({ enabled: false })] as never);
      db.plugin.count.mockResolvedValue(1 as never);
      db.plugin.findUnique.mockResolvedValue(gateway({ enabled: false }) as never);
      db.pluginProcessLoad.findMany.mockResolvedValue([skipRecord('coordinator')] as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);
      const detail = await service.getBySlug('acme.demo-sink');

      expect(rows[0].notRunning).toEqual([]);
      expect(detail.notRunning).toEqual([]);
      // Nothing switched on, so nothing is asked.
      expect(db.pluginProcessLoad.findMany).not.toHaveBeenCalled();
    });

    // The advice to upgrade Node.js is moot once a server admin runs the
    // plugin in-process; the restart that loads it then writes no reason (#197).
    it('notRunning is empty once a server admin overrides a skipped plugin to InProcess (#197)', async () => {
      const overridden = gateway({ executionModeOverride: PluginExecutionMode.InProcess });
      db.plugin.findMany.mockResolvedValue([overridden] as never);
      db.plugin.count.mockResolvedValue(1 as never);
      db.plugin.findUnique.mockResolvedValue(overridden as never);
      db.pluginProcessLoad.findMany.mockResolvedValue([skipRecord('coordinator')] as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);
      const detail = await service.getBySlug('acme.demo-sink');

      expect(rows[0].notRunning).toEqual([]);
      expect(detail.notRunning).toEqual([]);
      expect(db.pluginProcessLoad.findMany).not.toHaveBeenCalled();
    });

    it("reports a server admin's override and the effective mode it makes (#197)", async () => {
      db.plugin.findUnique.mockResolvedValue(
        gateway({ executionModeOverride: PluginExecutionMode.InProcess }) as never,
      );

      const detail = await service.getBySlug('acme.demo-sink');

      expect(detail.executionMode).toEqual({
        effective: PluginExecutionMode.InProcess,
        requested: PluginExecutionMode.InProcess,
        override: PluginExecutionMode.InProcess,
      });
    });

    it('a row whose manifest cannot be read still reports the mode, with no request (#197)', async () => {
      db.plugin.findMany.mockResolvedValue([gateway({ manifestJson: { nonsense: true } })] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      expect(rows[0].executionMode).toEqual({
        effective: PluginExecutionMode.SeparateProcess,
        requested: null,
        override: null,
      });
    });
  });

  describe('listRunningOnServer (#78)', () => {
    /** The fixture plugin manifest's display name in one locale, read rather than restated. */
    const nameIn = (locale: string) => (manifest.displayName as Record<string, string>)[locale];

    const loads = fakePluginLoadRecords();

    /** A live load of the fixture install of each of these plugins, in the api, which loads their category. */
    const loadPlugins = (...slugs: string[]) => {
      loads.rows = slugs.map((slug) => ({
        slug,
        processRole: 'api',
        installedAt: INSTALLED_AT,
        ready: true,
        heartbeatAt: new Date(),
      }));
    };

    // Most rows here are `acme.demo-sink`, so it is loaded unless a test says not.
    beforeEach(() => {
      loadPlugins('acme.demo-sink');
      db.pluginProcessLoad.findMany.mockImplementation(loads.findMany as never);
    });

    it('reads only enabled, installed, loaded server-scope plugins, by slug, with no ceiling', async () => {
      db.plugin.findMany.mockResolvedValue([row()] as never);

      await service.listRunningOnServer();

      expect(db.plugin.findMany).toHaveBeenCalledWith({
        where: { scope: PluginScope.Server, enabled: true, uninstalledAt: null, loadFailed: false },
        select: expect.objectContaining({
          slug: true,
          category: true,
          version: true,
          manifestJson: true,
          installedAt: true,
        }),
        orderBy: { slug: 'asc' },
      });
      // No page and no count, so there is no total to keep consistent with it.
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('returns slug, plugin category and the display name in the requested locale', async () => {
      db.plugin.findMany.mockResolvedValue([row()] as never);

      await expect(service.listRunningOnServer('de')).resolves.toEqual([
        { slug: 'acme.demo-sink', category: PluginCategory.FeedbackSink, displayName: nameIn('de') },
      ]);
    });

    it('falls back to the default-locale name for a locale the plugin manifest lacks', async () => {
      db.plugin.findMany.mockResolvedValue([row()] as never);

      const [plugin] = await service.listRunningOnServer('xx');

      expect(plugin.displayName).toBe(nameIn(options.defaultLocale));
    });

    it('leaves out a plugin whose stored plugin manifest no longer validates, and still returns the rest', async () => {
      // Loaded, so only the re-validation can leave it out.
      loadPlugins('acme.demo-sink', 'acme.broken');
      db.plugin.findMany.mockResolvedValue([
        row({ id: 'plugin-2', slug: 'acme.broken', manifestJson: { nonsense: true } }),
        row(),
      ] as never);

      await expect(service.listRunningOnServer()).resolves.toEqual([
        expect.objectContaining({ slug: 'acme.demo-sink' }),
      ]);
    });

    it('leaves out a plugin whose server settings the active schema rejects, which serves no unit (#697)', async () => {
      // The loader does not judge the server's settings, so `loadFailed` does
      // not keep such a plugin off the list: the rule does. Both rows carry
      // the fixture manifest, whose slug the re-validation cross-checks, so
      // one listed entry means exactly one was left out.
      db.plugin.findMany.mockResolvedValue([row({ id: 'plugin-2', config: REJECTED_SERVER_DOCUMENT }), row()] as never);

      await expect(service.listRunningOnServer()).resolves.toEqual([
        expect.objectContaining({ slug: 'acme.demo-sink' }),
      ]);
    });

    it('leaves out a plugin whose settings schema cannot be used (#697)', async () => {
      db.plugin.findMany.mockResolvedValue([
        row({
          id: 'plugin-2',
          manifestJson: buildPluginManifest({ config: { server: { schema: { type: 'no-such-type' } } } }),
        }),
        row(),
      ] as never);

      await expect(service.listRunningOnServer()).resolves.toEqual([
        expect.objectContaining({ slug: 'acme.demo-sink' }),
      ]);
    });

    it('leaves out a plugin no process has loaded (#1325)', async () => {
      // Every slug in the plugin manifest is its own, or the re-validation
      // would leave it out whatever its load records say.
      const idle = row({
        id: 'plugin-2',
        slug: 'acme.idle-sink',
        manifestJson: buildPluginManifest({
          slug: 'acme.idle-sink',
          events: { emits: ['plugin.acme.idle-sink.digest-sent'] },
          jobs: { queues: ['plugin.acme.idle-sink.digest'] },
        }),
      });
      db.plugin.findMany.mockResolvedValue([row(), idle] as never);

      loadPlugins('acme.demo-sink', 'acme.idle-sink');
      await expect(service.listRunningOnServer()).resolves.toHaveLength(2);

      loadPlugins('acme.demo-sink');

      await expect(service.listRunningOnServer()).resolves.toEqual([
        expect.objectContaining({ slug: 'acme.demo-sink' }),
      ]);
    });

    // Shows only that `restartRequired` does not drop a loaded plugin: the
    // load is arranged for the install's `installedAt`, which an update leaves
    // alone.
    it('keeps an updated plugin whose old version is still running (#1325)', async () => {
      db.plugin.findMany.mockResolvedValue([row({ restartRequired: true })] as never);

      await expect(service.listRunningOnServer()).resolves.toEqual([
        expect.objectContaining({ slug: 'acme.demo-sink' }),
      ]);
    });
  });

  describe('getBySlug', () => {
    it('throws NotFound for an unknown slug', async () => {
      db.plugin.findUnique.mockResolvedValue(null as never);

      await expect(service.getBySlug('nope')).rejects.toBeInstanceOf(PluginInventoryNotFoundError);
    });

    it('throws Tombstoned for an uninstalled plugin, with no opt-out (D-CH)', async () => {
      const uninstalledAt = new Date('2026-08-22T00:00:00Z');
      db.plugin.findUnique.mockResolvedValue(row({ uninstalledAt }) as never);

      await expect(service.getBySlug('acme.demo-sink')).rejects.toMatchObject({
        name: 'PluginInventoryTombstonedError',
        uninstalledAt,
      });
    });

    it('a tombstoned plugin whose manifest ALSO went stale is still a 410, never a 500', async () => {
      db.plugin.findUnique.mockResolvedValue(
        row({ uninstalledAt: new Date('2026-08-22T00:00:00Z'), manifestJson: { nonsense: true } }) as never,
      );

      await expect(service.getBySlug('acme.demo-sink')).rejects.toBeInstanceOf(PluginInventoryTombstonedError);
    });

    it('THROWS on a corrupt manifest — the list degrades, the single read does not (D-CG)', async () => {
      db.plugin.findUnique.mockResolvedValue(row({ manifestJson: { nonsense: true } }) as never);

      await expect(service.getBySlug('acme.demo-sink')).rejects.toBeInstanceOf(PluginInventoryManifestError);
    });

    it('a plugin that needs a restart names the process role to restart (#1096)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        row({ category: PluginCategory.DataGateway, restartRequired: true }) as never,
      );

      const detail = await service.getBySlug('acme.demo-sink');

      expect(detail.restartProcessRoles).toEqual(['coordinator']);
    });

    it('adds the manifest detail a list page has no room for', async () => {
      db.plugin.findUnique.mockResolvedValue(row({ executionModeOverride: null }) as never);

      const detail = await service.getBySlug('acme.demo-sink', 'de');

      expect(detail.executionMode).toEqual({
        effective: PluginExecutionMode.InProcess,
        requested: PluginExecutionMode.InProcess,
        override: null,
      });
      expect(detail.displayName).toBe('Demo-Senke');
      expect(detail.features).toEqual([
        {
          name: 'weekly-digest',
          displayName: 'Weekly digest',
          description: 'Sends a weekly summary of collected feedback.',
        },
      ]);
      expect(detail.manifestUnreadable).toBe(false);
    });

    it("carries the Server unit's state, dormancy and consent standing, as the list does (#1336)", async () => {
      raiseManageRisk();
      db.plugin.findUnique.mockResolvedValue(row({ executionModeOverride: null }) as never);

      const detail = await service.getBySlug('acme.demo-sink');

      expect(detail.unit).toEqual({
        state: 'review_pending',
        dormancy: null,
        consent: {
          outstanding: [expect.objectContaining({ slug: MANAGE_CANONICAL, kind: 'risk_raised' })],
          optionalOff: [],
          lastActAt: null,
        },
      });
    });

    it("the Server unit reads needs_configuration while the server's document fails, and the detail never serves it (#697)", async () => {
      db.plugin.findUnique.mockResolvedValue(
        row({ executionModeOverride: null, config: REJECTED_SERVER_DOCUMENT }) as never,
      );

      const detail = await service.getBySlug('acme.demo-sink');

      expect(detail.unit).toMatchObject({ state: 'needs_configuration', dormancy: 'needs_configuration' });
      expect(detail).not.toHaveProperty('config');
    });
  });

  describe('getBySlug consent.lastActAt (#1153)', () => {
    it("reads the Server unit's last act for the one plugin", async () => {
      mockConsentActGroups(db, [{ pluginId: 'plugin-1', decidedAt: FIRST_ACT_AT }]);
      db.plugin.findUnique.mockResolvedValue(row({ executionModeOverride: null }) as never);

      const detail = await service.getBySlug('acme.demo-sink');

      expect(db.pluginConsentAct.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { pluginId: { in: ['plugin-1'] }, scopeType: PluginGrantScope.Server, scopeId: '' },
        }),
      );
      expect(detail.unit.consent.lastActAt).toEqual(FIRST_ACT_AT);
    });
  });

  describe('existsUnderCeiling (#789)', () => {
    it('reads the slug under the ceiling it is handed', async () => {
      db.plugin.findFirst.mockResolvedValue({ id: 'plugin-1' } as never);

      await service.existsUnderCeiling('acme.demo-sink', unitCeiling);

      expect(unitCeiling).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
      expect(db.plugin.findFirst).toHaveBeenCalledWith({
        where: { AND: [{ slug: 'acme.demo-sink' }, { AND: [{ slug: 'acme.demo-sink' }, CEILING] }] },
        select: { id: true },
      });
    });

    // As the lists do, the lookup runs its own scope beside what the ceiling
    // returns, so a ceiling that drops the slug cannot answer for another
    // plugin.
    it('keeps the slug when the ceiling drops it', async () => {
      db.plugin.findFirst.mockResolvedValue(null as never);

      await service.existsUnderCeiling('acme.demo-sink', () => CEILING);

      expect(db.plugin.findFirst).toHaveBeenCalledWith({
        where: { AND: [{ slug: 'acme.demo-sink' }, CEILING] },
        select: { id: true },
      });
    });

    it('is true when a row comes back', async () => {
      db.plugin.findFirst.mockResolvedValue({ id: 'plugin-1' } as never);

      await expect(service.existsUnderCeiling('acme.demo-sink', unitCeiling)).resolves.toBe(true);
    });

    it('is false when none does', async () => {
      db.plugin.findFirst.mockResolvedValue(null as never);

      await expect(service.existsUnderCeiling('acme.demo-sink', unitCeiling)).resolves.toBe(false);
    });
  });

  describe('listForHousehold', () => {
    /**
     * A household-scope plugin row by default: dormancy is worked out from the
     * manifest's own scope (#1151), so a household row needs a manifest with a
     * household surface unless a test arranges otherwise.
     */
    const householdRow = (overrides: Record<string, unknown> = {}, unit: unknown[] = []) => ({
      ...row({
        scope: PluginScope.Household,
        manifestJson: buildPluginManifest({ scope: 'household', config: householdSettings }),
        ...overrides,
      }),
      householdPlugins: unit,
    });

    /** A household-scope manifest whose household part requires `webhookUrl`, so `{}` does not conform there. */
    const requiringManifest = () =>
      buildPluginManifest({
        scope: 'household',
        config: {
          ...householdSettings,
          household: { schema: { ...WEBHOOK_SCHEMA, required: ['webhookUrl'] }, required: false },
        },
      });

    it('is driven from the plugin table, admitting the household axis OR an existing row (D-CE, D-CF)', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(unitCeiling).toHaveBeenCalledWith({
        uninstalledAt: null,
        OR: [{ scope: PluginScope.Household }, { householdPlugins: { some: { householdId: 'hh-1' } } }],
      });
    });

    it('runs its scope beside the where the ceiling returns, for the rows and the count', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      const where = { AND: [unitCeiling.mock.calls[0]?.[0], unitCeiling.mock.results[0]?.value] };
      expect(db.plugin.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(db.plugin.count).toHaveBeenCalledWith({ where });
    });

    // The edge is handed the scope only to compose it. The list keeps its own
    // copy beside what comes back, so an edge that dropped it could not widen
    // the list past it.
    it('keeps its scope whatever the ceiling returns', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);
      unitCeiling.mockReturnValue({});

      await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      const where = {
        AND: [
          {
            uninstalledAt: null,
            OR: [{ scope: PluginScope.Household }, { householdPlugins: { some: { householdId: 'hh-1' } } }],
          },
          {},
        ],
      };
      expect(db.plugin.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(db.plugin.count).toHaveBeenCalledWith({ where });
    });

    it('joins only the unit enablement of THIS household', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(db.plugin.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            householdPlugins: { where: { householdId: 'hh-1' }, select: expect.anything() },
          }),
        }),
      );
    });

    it('an unanchored plugin reads as not-anchored, distinct from disabled (D-CE)', async () => {
      db.plugin.findMany.mockResolvedValue([householdRow({ scope: PluginScope.Household })] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit).toEqual({
        anchored: false,
        enabled: false,
        state: 'off',
        dormancy: null,
        consent: { outstanding: [], optionalOff: [], lastActAt: null },
      });
    });

    it('a row with a unit enablement carries its enablement, state code, dormancy and consent standing (#1149, #1151)', async () => {
      db.plugin.findMany.mockResolvedValue([householdRow({}, [{ enabled: true, config: {} }])] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit).toEqual({
        anchored: true,
        enabled: true,
        state: 'on',
        dormancy: null,
        consent: { outstanding: [], optionalOff: [], lastActAt: null },
      });
    });

    it('selects only enabled and the document from the household unit enablement, and no stored consent or dormancy state (#1149, #1151)', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(db.plugin.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            householdPlugins: { where: { householdId: 'hh-1' }, select: { enabled: true, config: true } },
          }),
        }),
      );
    });

    it("never serves the household's document: the unit carries exactly its five fields (#1151)", async () => {
      // `config` is selected only so the rule can judge it; a household's
      // settings belong to the config routes, not to the list.
      db.plugin.findMany.mockResolvedValue([
        householdRow({}, [{ enabled: true, config: { webhookUrl: 'https://hooks.example/secret' } }]),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(Object.keys(rows[0].unit).sort()).toEqual(['anchored', 'consent', 'dormancy', 'enabled', 'state']);
      expect(JSON.stringify(rows[0])).not.toContain('hooks.example');
    });

    it('a household row owing re-consent reads state review_pending (#1149)', async () => {
      // The household granted update:calendar when it was Low; the catalog has
      // since raised it, so the grant no longer covers (#1149).
      db.pluginGrant.findMany.mockResolvedValue([
        ...serverGrants,
        grant('update:calendar', PluginGrantScope.Household, RiskLevel.Low),
      ] as never);
      db.permission.findMany.mockResolvedValue([
        { slug: 'feedback:read', riskLevel: RiskLevel.Low },
        { slug: 'update:calendar', riskLevel: RiskLevel.High, ...UNIT_BOUND_RULES.Household },
      ] as never);
      db.plugin.findMany.mockResolvedValue([
        householdRow({ manifestJson: manifestWithUnitChecks() }, [{ enabled: true, config: {} }]),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit.state).toBe('review_pending');
      expect(rows[0].unit.consent.outstanding).toEqual([
        expect.objectContaining({
          slug: 'update:calendar',
          kind: 'risk_raised',
          required: true,
          riskLevel: RiskLevel.High,
        }),
      ]);
    });

    it("reads each row's last consent act with ONE groupBy on the household's coordinates (#1153)", async () => {
      mockConsentActGroups(db, [{ pluginId: 'plugin-2', decidedAt: SECOND_ACT_AT }]);
      db.plugin.findMany.mockResolvedValue([
        householdRow(),
        householdRow({ id: 'plugin-2', slug: 'other-sink' }),
      ] as never);
      db.plugin.count.mockResolvedValue(2 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(db.pluginConsentAct.groupBy).toHaveBeenCalledTimes(1);
      expect(db.pluginConsentAct.groupBy).toHaveBeenCalledWith({
        by: ['pluginId'],
        where: { pluginId: { in: ['plugin-1', 'plugin-2'] }, scopeType: PluginGrantScope.Household, scopeId: 'hh-1' },
        _max: { decidedAt: true },
      });
      expect(rows[0].unit.consent.lastActAt).toBeNull();
      expect(rows[1].unit.consent.lastActAt).toEqual(SECOND_ACT_AT);
    });

    it('a household row whose manifest cannot be read still reports its last act (#1153)', async () => {
      mockConsentActGroups(db, [{ pluginId: 'plugin-1', decidedAt: FIRST_ACT_AT }]);
      db.plugin.findMany.mockResolvedValue([householdRow({ manifestJson: { nonsense: true } })] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit.consent).toEqual({ outstanding: [], optionalOff: [], lastActAt: FIRST_ACT_AT });
    });

    it('a row whose manifest cannot be read keeps its marker, reads unavailable with dormancy unavailable and reports an empty standing (#1149, #1151)', async () => {
      db.plugin.findMany.mockResolvedValue([
        householdRow({ manifestJson: { nonsense: true } }, [{ enabled: true, config: {} }]),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].manifestUnreadable).toBe(true);
      // `on` would tell a client announcing the code alone that the unit runs,
      // while the ability path refuses an unreadable manifest (PR #1155 review).
      expect(rows[0].unit).toEqual({
        anchored: true,
        enabled: true,
        state: 'unavailable',
        dormancy: 'unavailable',
        consent: { outstanding: [], optionalOff: [], lastActAt: null },
      });
      expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
    });

    it('localizes the outstanding reasons with the locale the list localizes with (#1149)', async () => {
      const withChecks = manifestWithUnitChecks();
      withChecks.permissions.checks[2] = {
        ...withChecks.permissions.checks[2],
        reason: {
          en: 'Writes digest reminders to the household calendar.',
          de: 'Schreibt Erinnerungen in den Haushaltskalender.',
        },
      };
      db.plugin.findMany.mockResolvedValue([
        householdRow({ manifestJson: withChecks }, [{ enabled: true, config: {} }]),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling, {
        locale: 'de',
      });

      expect(rows[0].unit.consent.outstanding[0]?.reason).toBe('Schreibt Erinnerungen in den Haushaltskalender.');
    });

    it('a switched-on unit enablement under a server-scope manifest reads unavailable for state and dormancy (#1151)', async () => {
      // A narrowing activation rewrites the plugin's scope and retires no unit
      // enablement, so the household still holds one the manifest has no
      // surface for.
      db.plugin.findMany.mockResolvedValue([
        householdRow({ scope: PluginScope.Server, manifestJson: manifest }, [{ enabled: true, config: {} }]),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit).toMatchObject({ state: 'unavailable', dormancy: 'unavailable' });
      expect(rows[0]).not.toHaveProperty('dormantReason');
      expect(rows[0].unit).not.toHaveProperty('dormantReason');
      // Dormancy is not a disable: the admin's own switch is untouched, which
      // is what makes a re-scope back restore their choice.
      expect(rows[0].unit.enabled).toBe(true);
    });

    it('a switched-on household row under a plugin a server admin switched off reads unavailable, with serverEnabled false (#1149)', async () => {
      db.plugin.findMany.mockResolvedValue([
        householdRow({ enabled: false }, [{ enabled: true, config: {} }]),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      // Nothing runs while the server switch is off, so the code never says
      // on; the household's own switch is untouched and still reads true.
      // The server switch is not dormancy: serverEnabled already says it.
      expect(rows[0]).toMatchObject({
        serverEnabled: false,
        unit: { enabled: true, state: 'unavailable', dormancy: null },
      });
    });

    it('a switched-on row whose document the schema rejects reads needs_configuration for state and dormancy (#1151)', async () => {
      // The schema types webhookUrl as a string.
      db.plugin.findMany.mockResolvedValue([
        householdRow({}, [{ enabled: true, config: { webhookUrl: 42 } }]),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit).toMatchObject({ state: 'needs_configuration', dormancy: 'needs_configuration' });
    });

    it('a stored JSON null is a document the schema rejects, not an empty one (#1151)', async () => {
      db.plugin.findMany.mockResolvedValue([householdRow({}, [{ enabled: true, config: null }])] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit).toMatchObject({ state: 'needs_configuration', dormancy: 'needs_configuration' });
    });

    it('a household missing a required household secret needs configuration, read for the whole page in one query (#581)', async () => {
      const requiringSecret = buildPluginManifest({
        scope: 'household',
        config: {
          ...householdSettings,
          household: {
            schema: WEBHOOK_SCHEMA,
            required: false,
            secrets: [{ name: 'apiKey', label: { en: 'API key' }, required: true }],
          },
        },
      });
      db.plugin.findMany.mockResolvedValue([
        householdRow({ id: 'plugin-1', manifestJson: requiringSecret }, [{ enabled: true, config: {} }]),
        householdRow({ id: 'plugin-2' }, [{ enabled: true, config: {} }]),
        householdRow({ id: 'plugin-3', manifestJson: requiringSecret }, [{ enabled: true, config: {} }]),
      ] as never);
      db.plugin.count.mockResolvedValue(3 as never);
      db.pluginSecret.findMany.mockResolvedValue([
        { pluginId: 'plugin-3', scopeType: PluginGrantScope.Household, scopeId: 'hh-1', name: 'apiKey' },
      ] as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows.map((entry) => entry.unit.dormancy)).toEqual(['needs_configuration', null, null]);
      // One read for the page, of only the plugins that require a secret.
      expect(db.pluginSecret.findMany).toHaveBeenCalledTimes(1);
      expect(db.pluginSecret.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ pluginId: { in: ['plugin-1', 'plugin-3'] } }) }),
      );
    });

    it('reads no secret names for a page whose plugins require none (#581)', async () => {
      db.plugin.findMany.mockResolvedValue([householdRow({}, [{ enabled: true, config: {} }])] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
    });

    it('reports off with dormancy needs_configuration for a household that never switched on, when {} fails the schema (#1151)', async () => {
      db.plugin.findMany.mockResolvedValue([householdRow({ manifestJson: requiringManifest() })] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      // A household with no unit enablement holds the empty document, so a
      // client can say before the switch-on that settings will be needed.
      expect(rows[0].unit).toMatchObject({ anchored: false, state: 'off', dormancy: 'needs_configuration' });
    });

    it('a household settings schema the server cannot use makes its own row unavailable and leaves the page to resolve (#1151, #581)', async () => {
      // A readable manifest of its own: the slug namespaces its events and
      // queues, so those follow it.
      const unusable = buildPluginManifest({
        scope: 'household',
        slug: 'acme.broken-schema',
        events: { emits: ['plugin.acme.broken-schema.digest-sent'] },
        jobs: { queues: ['plugin.acme.broken-schema.digest'] },
        config: { ...householdSettings, household: { schema: { type: 'no-such-type' }, required: false } },
      });
      db.plugin.findMany.mockResolvedValue([
        householdRow({ id: 'plugin-2', slug: 'acme.broken-schema', manifestJson: unusable }, [
          { enabled: true, config: {} },
        ]),
        householdRow({}, [{ enabled: true, config: {} }]),
      ] as never);
      db.plugin.count.mockResolvedValue(2 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows.map((entry) => [entry.slug, entry.unit.state, entry.unit.dormancy])).toEqual([
        ['acme.broken-schema', 'unavailable', 'unavailable'],
        ['acme.demo-sink', 'on', null],
      ]);
      expect(rows[0].manifestUnreadable).toBe(false);
    });

    it('a server-scope plugin with NO household row reads off, and dormancy unavailable says a switch-on could not run (#1151)', async () => {
      db.plugin.findMany.mockResolvedValue([
        householdRow({ scope: PluginScope.Server, manifestJson: manifest }),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit).toMatchObject({ anchored: false, state: 'off', dormancy: 'unavailable' });
    });

    it("a household row reads unavailable for state and dormancy while the server's document fails, whatever its own holds (#697)", async () => {
      db.plugin.findMany.mockResolvedValue([
        householdRow({ config: REJECTED_SERVER_DOCUMENT }, [
          { enabled: true, config: { webhookUrl: 'https://x.test' } },
        ]),
        householdRow({ id: 'plugin-2', config: REJECTED_SERVER_DOCUMENT }, [
          { enabled: true, config: { webhookUrl: 42 } },
        ]),
      ] as never);
      db.plugin.count.mockResolvedValue(2 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      // Only a server admin can cure it, so the household's own document,
      // conforming or not, is not what the row reports.
      for (const entry of rows) {
        expect(entry.manifestUnreadable).toBe(false);
        expect(entry.unit).toMatchObject({ enabled: true, state: 'unavailable', dormancy: 'unavailable' });
      }
    });
  });

  describe('listForUser', () => {
    const userRow = (overrides: Record<string, unknown> = {}, unit: unknown[] = []) => ({
      ...row(overrides),
      userPlugins: unit,
    });

    it('narrows by NO plugin scope — user consent is legal at any scope (#225, D-CE)', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(unitCeiling).toHaveBeenCalledWith({ uninstalledAt: null });
    });

    it('runs the where the ceiling returns, for the rows and the count', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      const where = { AND: [{ uninstalledAt: null }, { AND: [{ uninstalledAt: null }, CEILING] }] };
      expect(db.plugin.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(db.plugin.count).toHaveBeenCalledWith({ where });
    });

    it('keeps its scope whatever the ceiling returns', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);
      unitCeiling.mockReturnValue({});

      await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      const where = { AND: [{ uninstalledAt: null }, {}] };
      expect(db.plugin.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(db.plugin.count).toHaveBeenCalledWith({ where });
    });

    it('a user who has consented to nothing still sees the plugins, unanchored (D-CE)', async () => {
      db.plugin.findMany.mockResolvedValue([userRow()] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows).toHaveLength(1);
      expect(rows[0].unit.anchored).toBe(false);
      expect(rows[0].displayName).toBe('Demo Sink');
    });

    it('a plugin the user never consented to reads anchored false, state off, and lists its user-scope checks under consent (#1149)', async () => {
      db.permission.findMany.mockResolvedValue([
        { slug: 'feedback:read', riskLevel: RiskLevel.Low },
        { slug: 'read:public_content', riskLevel: RiskLevel.Low, ...UNIT_BOUND_RULES.User },
      ] as never);
      db.plugin.findMany.mockResolvedValue([userRow({ manifestJson: manifestWithUnitChecks() })] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit.anchored).toBe(false);
      expect(rows[0].unit.state).toBe('off');
      expect(rows[0].unit.consent.outstanding).toEqual([
        expect.objectContaining({ slug: 'read:public_content', kind: 'never_asked', required: true }),
      ]);
    });

    it("selects the user's switch and document from the user row, the document for the rule alone (#1149, #228)", async () => {
      db.plugin.findMany.mockResolvedValue([] as never);
      db.plugin.count.mockResolvedValue(0 as never);

      await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(db.plugin.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            userPlugins: { where: { userId: 'user-1' }, select: { enabled: true, config: true } },
          }),
        }),
      );
    });

    // A user's own settings are judged by the user part, as a household's are
    // by the household part, and the document never reaches the row (#228).
    it('a switched-on user whose document the user part rejects reads needs_configuration, and the row carries no document (#228)', async () => {
      const withUserPart = manifestWithUnitChecks({
        ...householdSettings,
        user: { schema: WEBHOOK_SCHEMA, required: false },
      });
      db.plugin.findMany.mockResolvedValue([
        userRow({ manifestJson: withUserPart }, [{ enabled: true, config: { webhookUrl: 42 } }]),
        userRow({ id: 'plugin-2', manifestJson: withUserPart }, [
          { enabled: true, config: { webhookUrl: 'https://hooks.example.test/digest' } },
        ]),
      ] as never);
      db.plugin.count.mockResolvedValue(2 as never);

      const { rows } = await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows.map((entry) => entry.unit.dormancy)).toEqual(['needs_configuration', null]);
      expect(rows[0].unit.state).toBe('needs_configuration');
      expect(JSON.stringify(rows)).not.toContain('hooks.example.test');
      expect(rows[0].unit).not.toHaveProperty('config');
    });

    it('an anchored user row carries its own enablement state (#1149)', async () => {
      db.plugin.findMany.mockResolvedValue([userRow({}, [{ enabled: false }])] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit).toEqual({
        anchored: true,
        enabled: false,
        state: 'off',
        dormancy: null,
        consent: { outstanding: [], optionalOff: [], lastActAt: null },
      });
    });

    it("reads each row's last consent act with ONE groupBy on the user's coordinates (#1153)", async () => {
      mockConsentActGroups(db, [{ pluginId: 'plugin-1', decidedAt: FIRST_ACT_AT }]);
      db.plugin.findMany.mockResolvedValue([userRow(), userRow({ id: 'plugin-2', slug: 'other-sink' })] as never);
      db.plugin.count.mockResolvedValue(2 as never);

      const { rows } = await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(db.pluginConsentAct.groupBy).toHaveBeenCalledTimes(1);
      expect(db.pluginConsentAct.groupBy).toHaveBeenCalledWith({
        by: ['pluginId'],
        where: { pluginId: { in: ['plugin-1', 'plugin-2'] }, scopeType: PluginGrantScope.User, scopeId: 'user-1' },
        _max: { decidedAt: true },
      });
      expect(rows[0].unit.consent.lastActAt).toEqual(FIRST_ACT_AT);
      expect(rows[1].unit.consent.lastActAt).toBeNull();
    });

    it('a switched-on user row under a server-scope manifest reads dormancy null and runs (#225, #1151)', async () => {
      // The baseline manifest is server-scope: user consent is legal at any
      // plugin scope, and per-user configuration is never judged here.
      db.plugin.findMany.mockResolvedValue([userRow({}, [{ enabled: true }])] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit).toMatchObject({ state: 'on', dormancy: null });
    });

    it("a switched-on user row reads unavailable for state and dormancy while the server's document fails (#697)", async () => {
      db.plugin.findMany.mockResolvedValue([
        userRow({ config: REJECTED_SERVER_DOCUMENT }, [{ enabled: true }]),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].unit).toMatchObject({ enabled: true, state: 'unavailable', dormancy: 'unavailable' });
    });

    it('a user row whose manifest cannot be read reads dormancy unavailable and keeps its marker (#1151)', async () => {
      db.plugin.findMany.mockResolvedValue([
        userRow({ manifestJson: { nonsense: true } }, [{ enabled: true }]),
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      expect(rows[0].manifestUnreadable).toBe(true);
      expect(rows[0].unit).toMatchObject({ state: 'unavailable', dormancy: 'unavailable' });
    });
  });

  // The unit lists are gated on household membership / being a session user,
  // NOT on read:plugin. Anything an admin manages the install BY must stay off
  // them: where the tarball came from, its checksum, when it landed, whether a
  // restart is owed, and what update is staged.
  describe('the update check, on the server reads (#1099)', () => {
    const found = {
      updateCheckEnabled: true,
      latestKnownVersion: '1.3.0',
      latestKnownChannel: PluginReleaseChannel.Stable,
      latestKnownUrl: 'https://registry.test/acme.demo-sink-1.3.0.tgz',
      latestKnownSha256: 'b'.repeat(64),
      latestKnownRegistrySlug: 'community',
      registrySlug: 'community',
      lastUpdateCheckAt: new Date('2026-12-27T10:00:00.000Z'),
    };

    const expected = expect.objectContaining({
      enabled: true,
      lastCheckedAt: found.lastUpdateCheckAt,
      available: expect.objectContaining({ version: '1.3.0', channel: PluginReleaseChannel.Stable }),
    });

    it('the list and the single read both report it', async () => {
      db.plugin.findMany.mockResolvedValue([row(found)] as never);
      db.plugin.count.mockResolvedValue(1 as never);
      db.plugin.findUnique.mockResolvedValue(row(found) as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);
      const detail = await service.getBySlug('acme.demo-sink');

      expect(rows[0]?.updateCheck).toEqual(expected);
      expect(detail.updateCheck).toEqual(expected);
    });

    // Everyone who may read the inventory gets this answer, and a token can sit in the query.
    it("shows an author's link without its query, on both reads", async () => {
      const authored = {
        ...found,
        latestKnownRegistrySlug: null,
        latestKnownUrl: 'https://cdn.example.test/p.tgz?token=SECRET',
      };
      db.plugin.findMany.mockResolvedValue([row(authored)] as never);
      db.plugin.count.mockResolvedValue(1 as never);
      db.plugin.findUnique.mockResolvedValue(row(authored) as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);
      const detail = await service.getBySlug('acme.demo-sink');

      expect(rows[0]?.updateCheck.available?.url).toBe('https://cdn.example.test/p.tgz');
      expect(JSON.stringify([rows, detail])).not.toContain('SECRET');
    });

    it('offers nothing once the release channel it was found on is switched off', async () => {
      const beta = { ...found, latestKnownChannel: PluginReleaseChannel.Beta };
      db.plugin.findUnique.mockResolvedValue(row(beta) as never);

      await expect(service.getBySlug('acme.demo-sink')).resolves.toMatchObject({
        updateCheck: { available: null, lastCheckedAt: null },
      });
    });

    it('still reports the stored release for a row whose manifest cannot be read, with no author host', async () => {
      db.plugin.findMany.mockResolvedValue([row({ ...found, manifestJson: { nonsense: true } })] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      expect(rows[0]?.updateCheck).toEqual(expected);
      expect(rows[0]?.updateCheck.authorHost).toBeNull();
    });
  });

  describe('privilege boundary between the server and unit reads', () => {
    // `version` is on this list because an exact version for every installed
    // plugin is the one field on an ungated read that materially helps someone
    // target a known vulnerability, and a unit screen has no use for it.
    // `uninstalledAt` because the unit reads never serve tombstones at all.
    const SERVER_ONLY = [
      'provenance',
      'installedAt',
      'restartRequired',
      'restartProcessRoles',
      'pendingUpdate',
      'enabled',
      'version',
      'uninstalledAt',
      'executionMode',
      'notRunning',
      'updateCheck',
    ] as const;

    it('the household read serves none of the operational columns and selects only the ones it needs (#1153)', async () => {
      db.plugin.findMany.mockResolvedValue([
        { ...row({ scope: PluginScope.Household }), householdPlugins: [] },
      ] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);

      for (const field of SERVER_ONLY) {
        expect(rows[0]).not.toHaveProperty(field);
      }

      // The server switch is still reported, under a name that cannot be
      // confused with the unit's own.
      expect(rows[0].serverEnabled).toBe(true);

      const select = db.plugin.findMany.mock.calls[0]?.[0]?.select as Record<string, unknown>;
      for (const column of [
        'installedFromUrl',
        'installedSha256',
        'registrySlug',
        'pendingVersion',
        'pendingSince',
        'pendingSha256',
        'restartRequired',
        'uninstalledAt',
        'updateCheckEnabled',
        'latestKnownVersion',
        'securityAdvisory',
        'knownAdvisories',
        'updateCheckProblems',
      ]) {
        expect(select).not.toHaveProperty(column);
      }

      // `version` IS selected — the manifest re-validation cross-checks it —
      // and so is `installedAt`, which leaves out a consent act from an
      // earlier install (#1153); neither may reach the response, which the
      // field loop above proves.
      expect(select).toHaveProperty('version');
      expect(select).toHaveProperty('installedAt');
    });

    it('the user read serves none of them either, and selects no provenance', async () => {
      db.plugin.findMany.mockResolvedValue([{ ...row(), userPlugins: [] }] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);

      for (const field of SERVER_ONLY) {
        expect(rows[0]).not.toHaveProperty(field);
      }

      expect(rows[0].serverEnabled).toBe(true);

      const select = db.plugin.findMany.mock.calls[0]?.[0]?.select as Record<string, unknown>;
      expect(select).not.toHaveProperty('installedSha256');
    });

    it.each([
      ['household', () => service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling)],
      ['user', () => service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling)],
    ] as const)(
      'the %s read filters uninstalled plugins unconditionally — there is no flag to pass',
      async (_scope, read) => {
        db.plugin.findMany.mockResolvedValue([] as never);
        db.plugin.count.mockResolvedValue(0 as never);

        await read();

        // Inside the scope the list names, which it keeps beside the ceiling, so
        // no ceiling can drop it.
        expect(unitCeiling.mock.calls[0]?.[0]).toMatchObject({ uninstalledAt: null });
        const where = db.plugin.findMany.mock.calls[0]?.[0]?.where;
        expect(where?.AND).toEqual(expect.arrayContaining([expect.objectContaining({ uninstalledAt: null })]));
        expect(db.plugin.count).toHaveBeenCalledWith({ where });
      },
    );

    it.each([
      [
        'household',
        () => {
          db.plugin.findMany.mockResolvedValue([
            {
              ...row({ scope: PluginScope.Household, config: { webhookUrl: 'https://hooks.example/server-secret' } }),
              householdPlugins: [],
            },
          ] as never);

          return service.listForHousehold('hh-1', { skip: 0, pageSize: 25 }, unitCeiling);
        },
      ],
      [
        'user',
        () => {
          db.plugin.findMany.mockResolvedValue([
            { ...row({ config: { webhookUrl: 'https://hooks.example/server-secret' } }), userPlugins: [] },
          ] as never);

          return service.listForUser('user-1', { skip: 0, pageSize: 25 }, unitCeiling);
        },
      ],
    ] as const)(
      "the %s read selects the server's document for the rule and never serves it (#697)",
      async (_scope, read) => {
        db.plugin.count.mockResolvedValue(1 as never);

        const { rows } = await read();

        // Selected: the rule judges the server's settings for every unit.
        const select = db.plugin.findMany.mock.calls[0]?.[0]?.select as Record<string, unknown>;
        expect(select).toHaveProperty('config', true);
        // Never served: the server's settings belong to the server admin.
        expect(rows[0]).not.toHaveProperty('config');
        expect(JSON.stringify(rows[0])).not.toContain('server-secret');
      },
    );

    it('the server read still carries them — the split narrows the unit reads, not this one', async () => {
      db.plugin.findMany.mockResolvedValue([row()] as never);
      db.plugin.count.mockResolvedValue(1 as never);

      const { rows } = await service.listForServer({ skip: 0, pageSize: 25 }, serverCeiling);

      for (const field of SERVER_ONLY) {
        expect(rows[0]).toHaveProperty(field);
      }
    });
  });
});
