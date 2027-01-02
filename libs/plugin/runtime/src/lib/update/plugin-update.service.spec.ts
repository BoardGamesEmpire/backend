import type { AuditContextService } from '@bge/actor-context';
import type { HouseholdPlugin, Permission, Plugin, PluginGrant, UserPlugin } from '@bge/database';
import {
  PluginCategory,
  PluginConsentActKind,
  PluginExecutionMode,
  PluginGrantScope,
  PluginGrantStatus,
  PluginReleaseChannel,
  PluginScope,
  Prisma,
  RiskLevel,
} from '@bge/database';
import { deadlock, uniqueViolation, uniqueViolationWithoutMeta } from '@bge/database/testing';
import type { NotificationsService } from '@bge/notifications-service';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, UNIT_BOUND_RULES } from '@bge/testing';
import type { StaticAnalysisFinding, StaticAnalysisReport } from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactDirectory, PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { buildPluginArtifactSha256 as sha } from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest, ManifestErrorCode, ManifestWarningCode } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { PluginConsentActStaleError } from '../consent/plugin-consent-act.errors';
import type { AdvisoryCheckRecord } from '../events/plugin.events';
import {
  HouseholdPluginReconsentRequestedEvent,
  HouseholdPluginUpdatedEvent,
  PluginUpdateApprovedEvent,
  PluginUpdatePendingEvent,
  PluginUpdateRejectedEvent,
  UserPluginReconsentRequestedEvent,
  UserPluginUpdatedEvent,
} from '../events/plugin.events';
import { PluginExecutionPolicy } from '../execution/plugin-execution-policy.service';
import type { PluginGrantAuthorityService } from '../grants/plugin-grant-authority.service';
import type { PluginStaticAnalysisService } from '../install/plugin-static-analysis.service';
import { PluginDirectoryLayoutError } from '../loader/loader.errors';
import type { PluginDirectoryResolverService } from '../loader/plugin-directory-resolver.service';
import { PluginConsentNotifier } from '../notifications/plugin-consent-notifier.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import type { PluginUpdateStageInput } from './plugin-update.service';
import { PluginUpdateService } from './plugin-update.service';
import {
  PluginUpdateActiveArtifactMovedError,
  PluginUpdateAuthorityError,
  PluginUpdateCriticalConfirmationError,
  PluginUpdateDataGatewayNameConflictError,
  PluginUpdateExecutionModeOverrideUnsupportedError,
  PluginUpdateForbiddenPermissionError,
  PluginUpdateManifestError,
  PluginUpdateNoPendingError,
  PluginUpdatePendingConflictError,
  PluginUpdatePluginNotFoundError,
  PluginUpdateStagingReplacedError,
  PluginUpdateStaticAnalysisError,
  PluginUpdateTombstonedError,
  PluginUpdateUnknownCorePermissionError,
  PluginUpdateVersionConflictError,
} from './update.errors';

describe('PluginUpdateService', () => {
  const options = buildPluginModuleOptions();

  const emptyReport: StaticAnalysisReport = {
    findings: [],
    scannedFileCount: 3,
    deepScannedFileCount: 0,
    truncated: false,
  };

  const activeManifest = buildPluginManifest();

  const makePlugin = (overrides: Partial<Plugin> = {}): Plugin => ({
    id: 'plugin-1',
    slug: 'acme.demo-sink',
    version: '1.2.0',
    category: PluginCategory.FeedbackSink,
    scope: PluginScope.Server,
    executionModeOverride: null,
    enabled: true,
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
    installedSha256: 'old-sha',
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
   * The re-consent announcements activation emitted (#1149). Both scopes share
   * one routing key, so the class tells them apart, exactly as listeners do.
   */
  const householdReconsentEvents = (): HouseholdPluginReconsentRequestedEvent[] =>
    (emitter.emit.mock.calls as [string, unknown][])
      .filter(([name]) => name === HouseholdPluginReconsentRequestedEvent.eventName)
      .map(([, event]) => event)
      .filter(
        (event): event is HouseholdPluginReconsentRequestedEvent =>
          event instanceof HouseholdPluginReconsentRequestedEvent,
      );
  const userReconsentEvents = (): UserPluginReconsentRequestedEvent[] =>
    (emitter.emit.mock.calls as [string, unknown][])
      .filter(([name]) => name === UserPluginReconsentRequestedEvent.eventName)
      .map(([, event]) => event)
      .filter(
        (event): event is UserPluginReconsentRequestedEvent => event instanceof UserPluginReconsentRequestedEvent,
      );

  /**
   * The units activation told it left owing nothing (#1153). Both scopes share
   * one routing key, as the re-consent announcements do.
   */
  const householdUpdatedEvents = (): HouseholdPluginUpdatedEvent[] =>
    (emitter.emit.mock.calls as [string, unknown][])
      .filter(([name]) => name === HouseholdPluginUpdatedEvent.eventName)
      .map(([, event]) => event)
      .filter((event): event is HouseholdPluginUpdatedEvent => event instanceof HouseholdPluginUpdatedEvent);
  const userUpdatedEvents = (): UserPluginUpdatedEvent[] =>
    (emitter.emit.mock.calls as [string, unknown][])
      .filter(([name]) => name === UserPluginUpdatedEvent.eventName)
      .map(([, event]) => event)
      .filter((event): event is UserPluginUpdatedEvent => event instanceof UserPluginUpdatedEvent);

  /** The approval's own event, the one `plugin.update_approved` emit of the case. */
  const approvedEvent = (): PluginUpdateApprovedEvent => {
    const [event] = (emitter.emit.mock.calls as [string, unknown][])
      .map(([, emitted]) => emitted)
      .filter((emitted): emitted is PluginUpdateApprovedEvent => emitted instanceof PluginUpdateApprovedEvent);

    if (event === undefined) {
      throw new Error('plugin.update_approved was not emitted');
    }

    return event;
  };

  const makeGrant = (overrides: Partial<PluginGrant> = {}): PluginGrant => ({
    id: 'grant-1',
    pluginId: 'plugin-1',
    scopeType: PluginGrantScope.Server,
    scopeId: '',
    permissionSlug: 'feedback:read',
    status: PluginGrantStatus.Granted,
    decidedById: 'admin-1',
    actId: 'act-1',
    decidedRiskLevel: RiskLevel.Medium,
    decidedAt: new Date(0),
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  });

  const makeUnit = (overrides: Partial<HouseholdPlugin> = {}): HouseholdPlugin => ({
    id: 'hp-1',
    householdId: 'household-1',
    pluginId: 'plugin-1',
    enabled: true,
    config: {},
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  });

  // Carries a bounding clause so the scope-move scenarios (feedback:read
  // re-consented at household scope) stay valid under the unit-boundedness
  // gate (#60); harmless for the server-scope scenarios.
  const feedbackRead = {
    slug: 'feedback:read',
    ...UNIT_BOUND_RULES.Household,
    riskLevel: RiskLevel.Medium,
  } as unknown as Permission;

  let rootDir: string;
  /**
   * Answers `pluginGrant.findMany` from `rows` by the read's scope type and
   * scope ids, as the database would, so the staged read and the approval see
   * the same rows (#1369).
   */
  const routeGrantsByScope = (rows: readonly PluginGrant[]): void => {
    db.pluginGrant.findMany.mockImplementation(((args: {
      where: { scopeId?: string | { in: string[] }; scopeType?: PluginGrantScope };
    }) => {
      const { scopeType, scopeId } = args.where;
      const inScope = (rowScopeId: string): boolean =>
        scopeId === undefined ||
        (typeof scopeId === 'string' ? rowScopeId === scopeId : scopeId.in.includes(rowScopeId));

      return Promise.resolve(
        rows.filter((row) => (scopeType === undefined || row.scopeType === scopeType) && inScope(row.scopeId)),
      );
    }) as never);
  };

  let db: MockDatabaseService;

  /** No plugin secret row was written, deleted or upserted (#581). */
  const expectNoSecretWrite = (): void => {
    for (const write of ['create', 'createMany', 'delete', 'deleteMany', 'update', 'updateMany', 'upsert'] as const) {
      expect(db.pluginSecret[write]).not.toHaveBeenCalled();
    }
  };

  let authority: jest.Mocked<Pick<PluginGrantAuthorityService, 'isServerAdmin'>>;
  let analyzer: jest.Mocked<Pick<PluginStaticAnalysisService, 'analyze'>>;
  let directories: { confirm: jest.Mock };
  let emitter: { emit: jest.Mock };
  let auditContext: { getCorrelationId: jest.Mock };
  let consentNotifier: jest.Mocked<Pick<PluginConsentNotifier, 'notifyActivated' | 'notifyStaged'>>;
  let service: PluginUpdateService;
  /** The category that locked read finds on the plugin's row (#1083). Defaults to the fixture plugin's. */
  let setLockedCategory: (category: PluginCategory) => void;
  /** The execution mode override that locked read finds on the plugin's row (#197). Defaults to none. */
  let setLockedOverride: (override: PluginExecutionMode | null) => void;
  /** Whether that locked read finds the plugin's update check on (#1099). Off by default. */
  let setLockedUpdateCheck: (enabled: boolean) => void;

  const directory = (): PluginArtifactDirectory => ({
    slug: 'acme.demo-sink',
    sha256: sha('b'),
    rootDir,
    manifestPath: join(rootDir, 'manifest.json'),
    packageJsonPath: join(rootDir, 'package.json'),
  });

  const writeManifest = async (manifest: PluginManifest): Promise<void> => {
    await writeFile(join(rootDir, 'manifest.json'), JSON.stringify(manifest), 'utf-8');
  };

  /** v1.3.0 of the fixture with no new consent surface — the immediate-activation shape. */
  const nextManifest = (overrides: Parameters<typeof buildPluginManifest>[0] = {}): PluginManifest =>
    buildPluginManifest({ version: '1.3.0', ...overrides });

  const input = (overrides: Partial<PluginUpdateStageInput> = {}): PluginUpdateStageInput => ({
    directory: directory(),
    initiatorId: 'admin-1',
    ...overrides,
  });

  const advisoryCheck: AdvisoryCheckRecord = {
    acknowledgedPackages: [],
    checkedAt: '2026-12-21T10:00:00.000Z',
    failure: null,
    findings: [],
    outcome: 'Checked',
    skipConfirmed: false,
    upstreamStatus: null,
  };

  const forbiddenChildProcess: StaticAnalysisFinding = {
    kind: 'esm-import',
    specifier: 'child_process',
    file: 'dist/index.js',
    severity: 'forbidden',
    scanScope: 'default',
  };

  /** The link a plugin artifact was fetched from, for the provenance cases (#1096). */
  const LINK = 'https://registry.example/acme.demo-sink-1.3.0.tgz';

  /**
   * Answers the DataGateway lookups as a server where another row holds the
   * name and the plugin kept no row of its own (#1083, #1096). `ownRow` makes
   * the plugin's kept row the one answering both lookups instead.
   */
  const dataGatewayNameHeld = ({ ownRow = false } = {}): void => {
    db.dataGateway.findUnique.mockImplementation((({ where }: { where: { name?: string; pluginId?: string } }) => {
      if (where.pluginId !== undefined) {
        return Promise.resolve(ownRow ? { id: 'gw-own' } : null);
      }

      return Promise.resolve({ id: ownRow ? 'gw-own' : 'gw-other' });
    }) as never);
  };

  /** Answers staging's early check with a free DataGateway name, and every later lookup with another row's. */
  const dataGatewayNameTakenAfterEarlyCheck = (): void => {
    db.dataGateway.updateMany.mockResolvedValue({ count: 0 });
    db.dataGateway.findUnique
      .mockResolvedValueOnce(null) // the plugin's kept row
      .mockResolvedValueOnce(null) // the name's holder
      .mockImplementation((({ where }: { where: { name?: string } }) =>
        Promise.resolve(where.name === undefined ? null : { id: 'gw-other' })) as never);
  };

  /** The service over this case's mocks, telling consent units through `notifier`. */
  const buildService = (notifier: PluginConsentNotifier): PluginUpdateService =>
    new PluginUpdateService(
      db as never,
      authority as unknown as PluginGrantAuthorityService,
      analyzer as unknown as PluginStaticAnalysisService,
      new PluginConfigSchemaService(),
      emitter as never,
      options,
      // The resolver's own spec covers the layout; here it confirms whatever
      // directory the case hands over.
      directories as unknown as PluginDirectoryResolverService,
      auditContext as unknown as AuditContextService,
      notifier,
      new PluginExecutionPolicy(new Set([PluginCategory.DataGateway]), '26.14.0'),
    );

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'bge-update-'));
    db = createMockDatabaseService();
    authority = { isServerAdmin: jest.fn().mockResolvedValue(true) };
    analyzer = { analyze: jest.fn().mockResolvedValue(emptyReport) };
    directories = { confirm: jest.fn((dir: PluginArtifactDirectory) => Promise.resolve(dir)) };
    emitter = { emit: jest.fn() };
    auditContext = { getCorrelationId: jest.fn().mockReturnValue('corr-1') };
    consentNotifier = {
      notifyStaged: jest.fn().mockResolvedValue(undefined),
      notifyActivated: jest.fn().mockResolvedValue(undefined),
    };
    service = buildService(consentNotifier as unknown as PluginConsentNotifier);

    db.plugin.findUnique.mockResolvedValue(makePlugin());
    db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin());
    db.permission.findMany.mockResolvedValue([feedbackRead]);
    db.pluginGrant.findMany.mockResolvedValue([
      makeGrant(),
      makeGrant({
        id: 'grant-2',
        permissionSlug: 'plugin|acme.demo-sink|manage:digest',
        decidedRiskLevel: RiskLevel.Low,
      }),
    ]);
    db.householdPlugin.findMany.mockResolvedValue([]);
    db.userPlugin.findMany.mockResolvedValue([]);
    db.householdPlugin.count.mockResolvedValue(0);
    db.userPlugin.count.mockResolvedValue(0);
    db.plugin.update.mockResolvedValue(makePlugin());
    // The staging write is conditional on the pending slot still being empty,
    // so it goes through updateMany rather than update.
    db.plugin.updateMany.mockResolvedValue({ count: 1 });

    // The approval's consent act, and each consent decision it writes echoed
    // back as the row the upsert would return.
    db.pluginConsentAct.create.mockImplementation(((args: { data: Record<string, unknown> }) =>
      Promise.resolve({ id: 'act-approve', ...args.data })) as never);
    // The acts that answered a staging, which a rejection reads to find its
    // pre-consents; a test that asserts a rejection's deletions arranges them.
    db.pluginConsentAct.findMany.mockResolvedValue([]);
    db.pluginGrant.upsert.mockImplementation(((args: { create: Partial<PluginGrant> }) =>
      Promise.resolve(makeGrant({ id: `grant-${String(args.create.permissionSlug)}`, ...args.create }))) as never);

    db.$transaction.mockImplementation((cb) => cb(db));

    // Routes `$queryRaw` by table name: activation's lock on the plugin row
    // answers with `pluginRowLock` (its category settable per test).
    // Activation takes no raw lock on the grants table (#1336), so any other
    // raw query is a failure.
    let pluginRowLock: {
      category: PluginCategory;
      execution_mode_override: PluginExecutionMode | null;
      update_check_enabled: boolean;
    } = {
      category: PluginCategory.FeedbackSink,
      execution_mode_override: null,
      update_check_enabled: false,
    };

    setLockedCategory = (category) => {
      pluginRowLock = { ...pluginRowLock, category };
    };

    setLockedOverride = (override) => {
      pluginRowLock = { ...pluginRowLock, execution_mode_override: override };
    };

    setLockedUpdateCheck = (enabled) => {
      pluginRowLock = { ...pluginRowLock, update_check_enabled: enabled };
    };

    db.$queryRaw.mockImplementation(((strings: TemplateStringsArray) => {
      const sql = strings.join('');

      if (sql.includes('FROM plugins')) {
        return Promise.resolve([pluginRowLock]);
      }

      // A second raw query landing here by default would get the plugin row
      // lock's shape regardless of what it actually asked for, and the test
      // driving it would pass or fail for the wrong reason.
      throw new Error(`Unrouted $queryRaw in test: ${sql}`);
    }) as never);
  });

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true });
    jest.clearAllMocks();
  });

  describe('stage() gates', () => {
    it('refuses a directory the loader could not resolve at the next boot, and records nothing (#224)', async () => {
      directories.confirm.mockRejectedValue(
        new PluginDirectoryLayoutError('acme.demo-sink', 'checksum fails the pattern'),
      );
      await writeManifest(nextManifest());

      await expect(
        service.stage(
          input({
            directory: {
              ...directory(),
              sha256: `sha256:${'A'.repeat(64)}` as unknown as PluginArtifactSha256,
            },
          }),
        ),
      ).rejects.toBeInstanceOf(PluginDirectoryLayoutError);
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('requires server-admin authority', async () => {
      authority.isServerAdmin.mockResolvedValue(false);
      await writeManifest(nextManifest());

      await expect(service.stage(input())).rejects.toThrow(PluginUpdateAuthorityError);
    });

    it('rejects an unknown plugin', async () => {
      db.plugin.findUnique.mockResolvedValue(null);
      await writeManifest(nextManifest());

      await expect(service.stage(input())).rejects.toThrow(PluginUpdatePluginNotFoundError);
    });

    it('rejects a tombstoned plugin', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ uninstalledAt: new Date('2026-07-01T00:00:00Z') }));
      await writeManifest(nextManifest());

      await expect(service.stage(input())).rejects.toThrow(PluginUpdateTombstonedError);
    });

    it('refuses to stage over an existing pending update rather than discarding it', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ pendingVersion: '1.3.0', pendingSha256: 'staged-sha' }));
      await writeManifest(nextManifest({ version: '1.4.0' }));

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdatePendingConflictError);
      expect(failure).toMatchObject({ pendingVersion: '1.3.0', incomingVersion: '1.4.0' });
      // Nothing written: the staged version stays intact for whoever is
      // looking at it.
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('rejects a manifest whose slug does not match the installed plugin', async () => {
      await writeManifest(nextManifest({ slug: 'acme.other-plugin' }));

      await expect(service.stage(input())).rejects.toThrow(PluginUpdateManifestError);
    });

    it('rejects the already-active version', async () => {
      await writeManifest(buildPluginManifest());

      await expect(service.stage(input())).rejects.toThrow(PluginUpdateVersionConflictError);
    });

    it('update stage refuses an unsupported request (#579)', async () => {
      await writeManifest(nextManifest({ executionMode: 'separate-process' }));

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateManifestError);
      expect(failure).toMatchObject({
        source: 'new',
        issues: [
          expect.objectContaining({ code: ManifestErrorCode.EXECUTION_MODE_UNSUPPORTED, path: 'executionMode' }),
        ],
      });
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it("update stage refuses when a separate-process override meets a category that can't run apart (#197)", async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({ executionModeOverride: PluginExecutionMode.SeparateProcess }),
      );
      await writeManifest(nextManifest());

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateExecutionModeOverrideUnsupportedError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', category: 'feedback-sink' });
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('update stage lets an in-process override through whatever the category (#197)', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ executionModeOverride: PluginExecutionMode.InProcess }));
      await writeManifest(nextManifest());

      await expect(service.stage(input())).resolves.toMatchObject({ activated: true });
    });

    it('enforces bgeCompat on the NEW manifest', async () => {
      await writeManifest(nextManifest({ bgeCompat: '>=99.0.0' }));

      await expect(service.stage(input())).rejects.toThrow(PluginUpdateManifestError);
    });

    it('collects ALL missing core permissions before failing', async () => {
      db.permission.findMany.mockResolvedValue([]);
      await writeManifest(nextManifest());

      await expect(service.stage(input())).rejects.toThrow(PluginUpdateUnknownCorePermissionError);
      await expect(service.stage(input())).rejects.toMatchObject({ missingSlugs: ['feedback:read'] });
    });

    it('gates on unacknowledged forbidden imports with exact re-entry, as install does', async () => {
      analyzer.analyze.mockResolvedValue({ ...emptyReport, findings: [forbiddenChildProcess] });
      await writeManifest(nextManifest());

      await expect(service.stage(input())).rejects.toThrow(PluginUpdateStaticAnalysisError);
      await expect(
        service.stage(input({ acknowledgeForbiddenImports: ['child_process', 'net'] })),
      ).rejects.toMatchObject({ unexpectedSpecifiers: ['net'] });

      const staged = await service.stage(input({ acknowledgeForbiddenImports: ['child_process'] }));
      expect(staged.acknowledgedForbiddenImports).toEqual(['child_process']);
    });
  });

  describe('stage() immediate activation', () => {
    it('activates in place when nothing escalates: version promoted, restartRequired set, sha rolled forward', async () => {
      await writeManifest(nextManifest());

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      expect(result.comparison.serverGating).toBe(false);
      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          // Guarded on the tombstone (an uninstall that lands mid-flight must
          // take the whole activation with it) AND on the pending slot still
          // being empty — the immediate path must not clobber a concurrently
          // staged update with its cleared columns.
          where: {
            id: 'plugin-1',
            uninstalledAt: null,
            pendingVersion: null,
            pendingStagingId: null,
            installedSha256: 'old-sha',
          },
          data: expect.objectContaining({
            version: '1.3.0',
            restartRequired: true,
            installedSha256: 'b'.repeat(64),
            pendingVersion: null,
            pendingSha256: null,
            pendingSince: null,
            pendingStagingId: null,
            pendingFromUrl: null,
            pendingRegistrySlug: null,
          }),
        }),
      );
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdateApprovedEvent.eventName,
        expect.any(PluginUpdateApprovedEvent),
      );
      expect(emitter.emit).not.toHaveBeenCalledWith(PluginUpdatePendingEvent.eventName, expect.anything());
    });

    // Staging deletes the artifact's row, and an update that activates at once
    // has no staged event, so this event is the only record of either (#1095).
    it('an update activated at once records the accepted forbidden imports and the check (#1095)', async () => {
      analyzer.analyze.mockResolvedValue({ ...emptyReport, findings: [forbiddenChildProcess] });
      await writeManifest(nextManifest());

      const result = await service.stage(input({ acknowledgeForbiddenImports: ['child_process'], advisoryCheck }));

      expect(result.activated).toBe(true);
      expect(approvedEvent().accepted).toEqual({ acknowledgedForbiddenImports: ['child_process'], advisoryCheck });
    });

    // The override is a server admin's choice, never the manifest's, so the
    // activation names no such column and the row keeps what it holds (#197).
    it("an update that activates keeps a server admin's execution mode override (#197)", async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ executionModeOverride: PluginExecutionMode.InProcess }));
      await writeManifest(nextManifest());

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect('executionModeOverride' in claim.data).toBe(false);
    });

    it("an update that activates keeps the plugin's extra release channels (#1099)", async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ extraReleaseChannels: [PluginReleaseChannel.Beta] }));
      await writeManifest(nextManifest());

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect('extraReleaseChannels' in claim.data).toBe(false);
    });

    // A secret the new manifest stops declaring is withheld, never deleted, so
    // it comes back when a later version declares it again. Only an uninstall
    // touches `plugin_secrets` rows (#581).
    it('an update that activates at once touches no plugin secret row (#581)', async () => {
      await writeManifest(nextManifest());

      await service.stage(input());

      expectNoSecretWrite();
    });

    it("an update that activates at once records the artifact directory's checksum (#224)", async () => {
      await writeManifest(nextManifest());

      const result = await service.stage(input({ directory: { ...directory(), sha256: sha('d') } }));

      expect(result.activated).toBe(true);
      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ installedSha256: 'd'.repeat(64) }) }),
      );
    });

    it("an update activated as it is staged records its artifact's link and registry (#1096)", async () => {
      // The plugin's provenance follows its active version, so the link and
      // registry the row names are the activated plugin artifact's.
      await writeManifest(nextManifest());

      const result = await service.stage(input({ url: LINK, registrySlug: 'bge-official' }));

      expect(result.activated).toBe(true);
      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect(claim.data).toMatchObject({
        installedSha256: 'b'.repeat(64),
        installedFromUrl: LINK,
        registrySlug: 'bge-official',
      });
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdateApprovedEvent.eventName,
        expect.objectContaining({ provenance: { sha256: 'b'.repeat(64), url: LINK, registrySlug: 'bge-official' } }),
      );
    });

    it("an uploaded update leaves the plugin with no link, not the first install's (#1096)", async () => {
      // An uploaded plugin artifact has a checksum and no link. Keeping the
      // first install's link would describe code that is no longer active.
      db.plugin.findUnique.mockResolvedValue(makePlugin({ installedFromUrl: LINK, registrySlug: 'bge-official' }));
      await writeManifest(nextManifest());

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect(claim.data).toMatchObject({ installedFromUrl: null, registrySlug: null });
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdateApprovedEvent.eventName,
        expect.objectContaining({ provenance: { sha256: 'b'.repeat(64), url: null, registrySlug: null } }),
      );
    });

    // installedAt names the install, and an update keeps it: the copy of the
    // plugin already running still counts as this install's, so its
    // DataGateway keeps being routed until a restart loads the new version.
    // A reinstall writes a new one (#1083).
    it("an update's activation leaves installedAt alone, so the running copy still counts as this install's (#1083)", async () => {
      await writeManifest(nextManifest());

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect(claim.data).toMatchObject({ version: '1.3.0' });
      expect(claim.data).not.toHaveProperty('installedAt');
    });

    // A version may move a plugin to another category. Its DataGateway row
    // follows a move into or out of data-gateway, as it follows an install
    // and an uninstall, and stays untouched by every other update (#1083).
    describe('a plugin an update moves into or out of the data-gateway category (#1083)', () => {
      /** A data-gateway plugin, as the load and the locked read in the transaction both find it. */
      const dataGatewayPlugin = (): Plugin => {
        setLockedCategory(PluginCategory.DataGateway);

        return makePlugin({ category: PluginCategory.DataGateway });
      };

      it('creates the DataGateway row when the update makes it a data-gateway plugin, named and attributed as an install would', async () => {
        db.dataGateway.updateMany.mockResolvedValue({ count: 0 });
        db.dataGateway.findUnique.mockResolvedValue(null);
        await writeManifest(nextManifest({ category: 'data-gateway' }));

        const result = await service.stage(input());

        expect(result.activated).toBe(true);
        expect(db.dataGateway.create).toHaveBeenCalledWith({
          data: { name: 'Demo Sink', pluginId: 'plugin-1', enabled: true, createdById: 'admin-1' },
        });
        // Under the claim: the plugin row is this transaction's before the row's foreign key locks it.
        expect(db.plugin.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
          db.dataGateway.create.mock.invocationCallOrder[0],
        );
      });

      it('enables the row the plugin kept from an earlier time in the category, and creates none', async () => {
        db.dataGateway.updateMany.mockResolvedValue({ count: 1 });
        await writeManifest(nextManifest({ category: 'data-gateway' }));

        await service.stage(input());

        expect(db.dataGateway.updateMany).toHaveBeenCalledWith({
          where: { pluginId: 'plugin-1' },
          data: { enabled: true },
        });
        expect(db.dataGateway.create).not.toHaveBeenCalled();
      });

      it('disables the row and keeps it when the update moves the plugin to another category', async () => {
        db.plugin.findUnique.mockResolvedValue(dataGatewayPlugin());
        db.dataGateway.updateMany.mockResolvedValue({ count: 1 });
        await writeManifest(nextManifest({ category: 'feedback-sink' }));

        const result = await service.stage(input());

        expect(result.activated).toBe(true);
        expect(db.dataGateway.updateMany).toHaveBeenCalledTimes(1);
        expect(db.dataGateway.updateMany).toHaveBeenCalledWith({
          where: { pluginId: 'plugin-1' },
          data: { enabled: false },
        });
        expect(db.dataGateway.create).not.toHaveBeenCalled();
        expect(db.dataGateway.delete).not.toHaveBeenCalled();
        expect(db.dataGateway.deleteMany).not.toHaveBeenCalled();
      });

      // A row an admin disabled must not come back enabled with the plugin's next version.
      it.each<[string, () => Plugin, PluginManifest['category']]>([
        ['stays a data-gateway plugin', dataGatewayPlugin, 'data-gateway'],
        ['stays in another category', () => makePlugin(), 'feedback-sink'],
      ])('touches no DataGateway row when the plugin %s', async (_case, plugin, category) => {
        db.plugin.findUnique.mockResolvedValue(plugin());
        await writeManifest(nextManifest({ category }));

        const result = await service.stage(input());

        expect(result.activated).toBe(true);
        expect(db.dataGateway.updateMany).not.toHaveBeenCalled();
        expect(db.dataGateway.create).not.toHaveBeenCalled();
      });

      // With nothing staged, the claim doesn't pin the category, so another
      // activation can move the plugin between this one's load and its lock.
      it('goes by the category read under the lock, not the one loaded before it', async () => {
        // Loaded as a data-gateway plugin, and moved out since: the row was disabled then.
        db.plugin.findUnique.mockResolvedValue(makePlugin({ category: PluginCategory.DataGateway }));
        setLockedCategory(PluginCategory.FeedbackSink);
        db.dataGateway.updateMany.mockResolvedValue({ count: 1 });
        await writeManifest(nextManifest({ category: 'data-gateway' }));

        await service.stage(input());

        // Back into the category, so the kept row is enabled again. By the load, nothing would have moved.
        expect(db.dataGateway.updateMany).toHaveBeenCalledWith({
          where: { pluginId: 'plugin-1' },
          data: { enabled: true },
        });
      });

      it("refuses with the update's own conflict when another DataGateway holds the name, from inside the transaction", async () => {
        // The plugin kept no row. The name is free when staging's early check
        // reads it (#1096) and taken by the time the transaction reads it, so
        // the refusal that holds is the transaction's own.
        db.dataGateway.updateMany.mockResolvedValue({ count: 0 });
        db.dataGateway.findUnique
          .mockResolvedValueOnce(null) // early check: the plugin's kept row
          .mockResolvedValueOnce(null) // early check: the name's holder
          .mockResolvedValue({ id: 'gw-other' } as never); // in the transaction: the name's holder
        await writeManifest(nextManifest({ category: 'data-gateway' }));

        const failure = await service.stage(input()).catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(PluginUpdateDataGatewayNameConflictError);
        expect(failure).toMatchObject({ slug: 'acme.demo-sink', dataGatewayName: 'Demo Sink' });
        // Thrown inside the transaction's callback, so the claim goes back with it.
        expect(db.$transaction).toHaveBeenCalledTimes(1);
        expect(db.dataGateway.create).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalledWith(PluginUpdateApprovedEvent.eventName, expect.anything());
      });

      // The assessment the server admin was shown says the name is taken, so
      // staging refuses as install does, before it asks for an acknowledgement
      // of anything static analysis finds. The transaction keeps its own
      // refusal for a name taken after this read.
      it('refuses an update that would be activated at once under a taken DataGateway name before it analyses the artifact (#1096)', async () => {
        dataGatewayNameHeld();
        await writeManifest(nextManifest({ category: 'data-gateway' }));

        const failure = await service.stage(input()).catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(PluginUpdateDataGatewayNameConflictError);
        expect(failure).toMatchObject({ slug: 'acme.demo-sink', dataGatewayName: 'Demo Sink' });
        expect(analyzer.analyze).not.toHaveBeenCalled();
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      // The name can be freed before the update approval, so a staged update
      // is not refused over it; the response says it is taken.
      it('stages an update that waits for approval under a taken DataGateway name, and reports the name (#1096)', async () => {
        dataGatewayNameHeld();
        await writeManifest(
          nextManifest({ category: 'data-gateway', storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }),
        );

        const result = await service.stage(input());

        expect(result.activated).toBe(false);
        expect(result.dataGatewayNameConflict).toBe('Demo Sink');
        expect(db.dataGateway.create).not.toHaveBeenCalled();
        expect(emitter.emit).toHaveBeenCalledWith(PluginUpdatePendingEvent.eventName, expect.anything());
      });

      it('reports no DataGateway name conflict for an update it activates (#1096)', async () => {
        db.dataGateway.updateMany.mockResolvedValue({ count: 0 });
        db.dataGateway.findUnique.mockResolvedValue(null);
        await writeManifest(nextManifest({ category: 'data-gateway' }));

        const result = await service.stage(input());

        expect(result.activated).toBe(true);
        expect(result.dataGatewayNameConflict).toBeNull();
      });
    });

    it('refuses to activate onto a row uninstalled mid-flight — the whole transaction rolls back', async () => {
      const uninstalledAt = new Date('2026-08-16T12:00:00Z');
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin()) // the load, before the race
        .mockResolvedValue(makePlugin({ uninstalledAt })); // the guard's re-read
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      await writeManifest(nextManifest());

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateTombstonedError);
      expect(failure).toMatchObject({ uninstalledAt });
      // Grants seeded earlier in the same transaction go with it; committing
      // them onto a tombstone would collide with the reinstall's fresh seed.
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('an update that activates without approval writes no act (#1336)', async () => {
      // Nothing server-gates, so no server admin consented to anything: the
      // Server unit's decisions stay as they stand and no consent act names them.
      await writeManifest(nextManifest());

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      expect(result.seededGrants).toEqual([]);
      expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
      expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
      expect(db.pluginGrant.create).not.toHaveBeenCalled();
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdateApprovedEvent.eventName,
        expect.objectContaining({ grantedPermissions: [], changedDecisions: [], actId: null }),
      );
    });

    it('refuses when a concurrent stage claims the empty pending slot mid-activation, rather than clobbering it', async () => {
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin()) // the load: no pending, nothing escalates
        .mockResolvedValue(makePlugin({ pendingVersion: '9.9.9', pendingSha256: 'other-sha' })); // the guard's re-read
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      await writeManifest(nextManifest());

      await expect(service.stage(input())).rejects.toThrow(PluginUpdatePendingConflictError);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // With nothing staged, the staged columns alone cannot tell two stagings
    // of the same update apart, so the claim also holds the active plugin
    // artifact the update was compared against, by its checksum: a version
    // number can come back, a checksum of other content cannot (#1096).
    it('an update activated as it is staged claims the active plugin artifact it was compared against (#1096)', async () => {
      await writeManifest(nextManifest());

      await service.stage(input());

      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect(claim.where).toMatchObject({ installedSha256: 'old-sha' });
      expect(claim.where).not.toHaveProperty('version');
    });

    it('answers the version as already active when a concurrent request activated it first (#1096)', async () => {
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin()) // the load: 1.2.0 active, nothing staged
        // the claim's re-read: the winner activated 1.3.0 from its plugin artifact
        .mockResolvedValue(makePlugin({ version: '1.3.0', installedSha256: 'b'.repeat(64) }));
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      await writeManifest(nextManifest());

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateVersionConflictError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', version: '1.3.0' });
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses when another version became active while this one was being staged (#1096)', async () => {
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin()) // the load: 1.2.0 active, nothing staged
        // the claim's re-read: another update activated 1.4.0 from another plugin artifact
        .mockResolvedValue(makePlugin({ version: '1.4.0', installedSha256: 'c'.repeat(64) }));
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      await writeManifest(nextManifest());

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateActiveArtifactMovedError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', comparedVersion: '1.2.0', activeVersion: '1.4.0' });
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('answers a staged-update conflict it cannot name when nothing explains a lost claim (#1096)', async () => {
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin()) // the load: 1.2.0 active, nothing staged
        // the claim's re-read: not uninstalled, nothing staged, the same checksum
        .mockResolvedValue(makePlugin());
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      await writeManifest(nextManifest());

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdatePendingConflictError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', pendingVersion: 'unknown' });
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // An update may move to any other version, an earlier one included, so
    // 1.2.0 can be active again from another plugin artifact, with another
    // manifest than the one this update was compared against (#1096).
    it('a version number that came back does not pass for the artifact it was compared against (#1096)', async () => {
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin()) // the load: 1.2.0 active from 'old-sha', nothing staged
        // the claim's re-read: 1.2.0 again, from another plugin artifact
        .mockResolvedValue(makePlugin({ installedSha256: 'c'.repeat(64) }));
      // The checksum guard matches no row.
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      await writeManifest(nextManifest());

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateActiveArtifactMovedError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', comparedVersion: '1.2.0', activeVersion: '1.2.0' });
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    /**
     * A consent decision the active manifest does not request at its scope
     * confers nothing, by the bound applied when abilities are read (#577),
     * so activation keeps every one: the decision counts again if a later
     * manifest requests the permission at that scope (#1152). The catalog
     * rows of permissions the plugin stops declaring do go.
     */
    it('activation removes the catalog rows of permissions the plugin stops declaring and keeps every consent decision (#1152)', async () => {
      // v1.3.0 renames the declared permission: manage:digest → manage:archive,
      // and stops requesting it. The Server unit granted it.
      const declaredGrant = makeGrant({
        id: 'grant-2',
        permissionSlug: 'plugin|acme.demo-sink|manage:digest',
        decidedRiskLevel: RiskLevel.Low,
      });
      db.pluginGrant.findMany.mockResolvedValue([makeGrant(), declaredGrant]);
      await writeManifest(
        nextManifest({
          permissions: {
            declares: ['manage:archive'],
            checks: activeManifest.permissions.checks.filter((check) => check.slug !== 'manage:digest'),
          },
        }),
      );

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      expect(db.pluginPermission.create).toHaveBeenCalledWith({
        data: { pluginId: 'plugin-1', slug: 'plugin|acme.demo-sink|manage:archive', riskLevel: RiskLevel.Low },
      });
      expect(db.pluginPermission.deleteMany).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1', slug: { in: ['plugin|acme.demo-sink|manage:digest'] } },
      });
      expect(db.pluginGrant.deleteMany).not.toHaveBeenCalled();
      expect(db.pluginGrant.delete).not.toHaveBeenCalled();
    });

    it('activation keeps every consent decision on a permission the next manifest stops requesting, granted or denied (#1152)', async () => {
      // v1.3.0 stops requesting feedback:read and leaves declares[] alone.
      const granted = makeGrant();
      const denied = makeGrant({
        id: 'grant-hh',
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
        status: PluginGrantStatus.Denied,
      });
      db.pluginGrant.findMany
        .mockResolvedValueOnce([granted, denied]) // comparison load
        .mockResolvedValueOnce([granted]); // the Server unit's decisions, under the claim
      await writeManifest(
        nextManifest({
          permissions: {
            ...activeManifest.permissions,
            checks: activeManifest.permissions.checks.filter((check) => check.slug !== 'feedback:read'),
          },
        }),
      );

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      expect(db.pluginGrant.deleteMany).not.toHaveBeenCalled();
      expect(db.pluginGrant.delete).not.toHaveBeenCalled();
      expect(db.pluginPermission.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('stage() pending path', () => {
    it('stages instead of activating when a server-gating escalation exists, and emits update_pending with the escalations', async () => {
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      const result = await service.stage(input());

      expect(result.activated).toBe(false);
      expect(result.comparison.escalations).toEqual([{ kind: 'writes-core-added', model: 'GameNight' }]);
      // Conditional on the slot still being empty inside the transaction.
      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { id: 'plugin-1', pendingVersion: null, uninstalledAt: null, installedSha256: 'old-sha' },
        data: expect.objectContaining({
          pendingVersion: '1.3.0',
          pendingSha256: 'b'.repeat(64),
          pendingSince: expect.any(Date),
        }),
      });
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdatePendingEvent.eventName,
        expect.objectContaining({ escalations: result.comparison.escalations }),
      );
    });

    it('the pending event carries the advisory check the staging was made on (#1095)', async () => {
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      await service.stage(input({ advisoryCheck }));

      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdatePendingEvent.eventName,
        expect.objectContaining({ advisoryCheck }),
      );
    });

    it('the pending event holds no advisory check when the staging was handed none (#1095)', async () => {
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      await service.stage(input());

      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdatePendingEvent.eventName,
        expect.objectContaining({ advisoryCheck: null }),
      );
    });

    it('stage writes a fresh staging id (#357)', async () => {
      // The id is the staging's identity in both guarded writes, so it must
      // differ between two stagings of the same version from the same bytes.
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      await service.stage(input());
      await service.stage(input());

      const stagingIds = (db.plugin.updateMany.mock.calls as [{ data: { pendingStagingId?: unknown } }][]).map(
        ([args]) => args.data.pendingStagingId,
      );
      expect(stagingIds).toHaveLength(2);
      expect(stagingIds[0]).toMatch(/^[a-z0-9]{24}$/);
      expect(stagingIds[1]).toMatch(/^[a-z0-9]{24}$/);
      expect(stagingIds[0]).not.toBe(stagingIds[1]);
    });

    it("stages the artifact directory's checksum as pendingSha256 (#224)", async () => {
      // The staged update's files are the directory its pendingSha256 names,
      // so the checksum comes from that directory and from nowhere else.
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      await service.stage(input({ directory: { ...directory(), sha256: sha('d') } }));

      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ pendingSha256: 'd'.repeat(64) }) }),
      );
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdatePendingEvent.eventName,
        expect.objectContaining({ provenance: { sha256: 'd'.repeat(64), url: null, registrySlug: null } }),
      );
    });

    it("a staged update records its artifact's link and registry beside its checksum (#1096)", async () => {
      // Update approval makes these the plugin's own, so the staging keeps
      // them with the checksum they describe.
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      await service.stage(input({ url: LINK, registrySlug: 'bge-official' }));

      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect(claim.data).toMatchObject({
        pendingSha256: 'b'.repeat(64),
        pendingFromUrl: LINK,
        pendingRegistrySlug: 'bge-official',
      });
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdatePendingEvent.eventName,
        expect.objectContaining({ provenance: { sha256: 'b'.repeat(64), url: LINK, registrySlug: 'bge-official' } }),
      );
    });

    it('refuses when a concurrent stage claimed the pending slot first (guarded write, no silent overwrite)', async () => {
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin())
        .mockResolvedValueOnce(makePlugin({ pendingVersion: '1.5.0' }));
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdatePendingConflictError);
      expect(failure).toMatchObject({ pendingVersion: '1.5.0', incomingVersion: '1.3.0' });
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    // A concurrent staging of the same version that activated at once leaves
    // the slot empty, so the staged columns alone would let this staging
    // through, its escalations worked out against a manifest no longer
    // active. The claim holds the active plugin artifact, as the activation
    // claim does (#1096).
    it('a staging that loses the active plugin artifact to an activation of its version answers it as already active (#1096)', async () => {
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin()) // the load: 1.2.0 active from 'old-sha', nothing staged
        // the claim's re-read: another artifact of 1.3.0 activated at once
        .mockResolvedValue(makePlugin({ version: '1.3.0', installedSha256: 'c'.repeat(64) }));
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateVersionConflictError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', version: '1.3.0' });
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('a staging that loses the active plugin artifact to another version is told to stage again (#1096)', async () => {
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      db.plugin.findUnique
        .mockResolvedValueOnce(makePlugin()) // the load: 1.2.0 active from 'old-sha', nothing staged
        // the claim's re-read: 1.4.0 activated from another plugin artifact
        .mockResolvedValue(makePlugin({ version: '1.4.0', installedSha256: 'c'.repeat(64) }));
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateActiveArtifactMovedError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', comparedVersion: '1.2.0', activeVersion: '1.4.0' });
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses to stage onto a row uninstalled mid-flight rather than re-arming the pending columns uninstall just cleared', async () => {
      const uninstalledAt = new Date('2026-08-16T12:00:00Z');
      db.plugin.updateMany.mockResolvedValue({ count: 0 });
      db.plugin.findUnique.mockResolvedValueOnce(makePlugin()).mockResolvedValue(makePlugin({ uninstalledAt }));
      await writeManifest(nextManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } }));

      const failure = await service.stage(input()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateTombstonedError);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('stage() does not activate at once when the new manifest requires a denied server-scope permission (#1336)', async () => {
      // Approving grants the denied permission, so only a server admin's
      // approval may activate this update.
      db.pluginGrant.findMany.mockResolvedValue([
        makeGrant({ status: PluginGrantStatus.Denied, permissionSlug: 'feedback:read' }),
        makeGrant({
          id: 'grant-2',
          permissionSlug: 'plugin|acme.demo-sink|manage:digest',
          decidedRiskLevel: RiskLevel.Low,
        }),
      ]);
      // feedback:read promoted to required — the denied slug becomes load-bearing.
      await writeManifest(
        nextManifest({
          permissions: {
            ...activeManifest.permissions,
            checks: activeManifest.permissions.checks.map((check) =>
              check.slug === 'feedback:read' ? { ...check, required: true } : check,
            ),
          },
        }),
      );

      const result = await service.stage(input());

      expect(result.activated).toBe(false);
      expect(result.comparison.serverGating).toBe(true);
      expect(result.comparison.deniedRequiredSlugs).toEqual(['feedback:read']);
      expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
    });

    describe('a denial that lands between the comparison and the activation (#1336)', () => {
      // feedback:read is optional and granted in the active manifest, and the
      // next one makes it required. A promotion does not server-gate, so the
      // comparison chooses to activate at once. A server toggle that denies it
      // can commit after that read and before activation claims the plugin row.
      const promoted = (): PluginManifest =>
        nextManifest({
          permissions: {
            ...activeManifest.permissions,
            checks: activeManifest.permissions.checks.map((check) =>
              check.slug === 'feedback:read' ? { ...check, required: true } : check,
            ),
          },
        });
      const digest = (): PluginGrant =>
        makeGrant({
          id: 'grant-2',
          permissionSlug: 'plugin|acme.demo-sink|manage:digest',
          decidedRiskLevel: RiskLevel.Low,
        });
      const denied = (): PluginGrant => makeGrant({ status: PluginGrantStatus.Denied });

      it('stages the update instead, writing no act and no decision, when the read under the claim finds the denial', async () => {
        db.pluginGrant.findMany
          .mockResolvedValueOnce([makeGrant(), digest()]) // the comparison, before the denial
          .mockResolvedValueOnce([denied(), digest()]) // the Server unit's decisions, under the claim
          .mockResolvedValueOnce([denied(), digest()]); // the comparison again, as it now stands
        await writeManifest(promoted());

        const result = await service.stage(input({ advisoryCheck }));

        expect(result.activated).toBe(false);
        expect(result.seededGrants).toEqual([]);
        // The pending event and the result carry the second comparison.
        expect(result.comparison.serverGating).toBe(true);
        expect(result.comparison.deniedRequiredSlugs).toEqual(['feedback:read']);
        expect(db.plugin.updateMany).toHaveBeenLastCalledWith({
          where: { id: 'plugin-1', pendingVersion: null, uninstalledAt: null, installedSha256: 'old-sha' },
          data: expect.objectContaining({ pendingVersion: '1.3.0', pendingSha256: 'b'.repeat(64) }),
        });
        expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
        expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
        expect(db.pluginGrant.create).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalledWith(PluginUpdateApprovedEvent.eventName, expect.anything());
        expect(emitter.emit).toHaveBeenCalledWith(
          PluginUpdatePendingEvent.eventName,
          // The fallback to staging keeps the check with it (#1095).
          expect.objectContaining({ escalations: result.comparison.escalations, advisoryCheck }),
        );
      });

      // The name is free at staging's early check and taken by the time the
      // transaction would place the DataGateway row. An update waiting for
      // approval is staged under a taken name (#1096), this one included.
      it('stages it too when its DataGateway name was taken meanwhile (#1099)', async () => {
        db.pluginGrant.findMany.mockResolvedValueOnce([makeGrant(), digest()]).mockResolvedValue([denied(), digest()]);
        dataGatewayNameTakenAfterEarlyCheck();
        await writeManifest({ ...promoted(), category: 'data-gateway' });

        const result = await service.stage(input());

        expect(result.activated).toBe(false);
        expect(result.comparison.deniedRequiredSlugs).toEqual(['feedback:read']);
        expect(db.dataGateway.create).not.toHaveBeenCalled();
      });

      it('activates at once and writes no act when the read under the claim finds no such denial', async () => {
        db.pluginGrant.findMany
          .mockResolvedValueOnce([makeGrant(), digest()]) // the comparison
          .mockResolvedValueOnce([makeGrant(), digest()]); // the Server unit's decisions, under the claim
        await writeManifest(promoted());

        const result = await service.stage(input());

        expect(result.activated).toBe(true);
        expect(result.seededGrants).toEqual([]);
        expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
        expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
      });

      it('takes the activation claim once: the denial rolls the activation back and the update is staged (#1336)', async () => {
        db.pluginGrant.findMany
          .mockResolvedValueOnce([makeGrant(), digest()])
          .mockResolvedValueOnce([denied(), digest()])
          .mockResolvedValueOnce([denied(), digest()]);
        await writeManifest(promoted());

        const result = await service.stage(input());

        expect(result.activated).toBe(false);
        const pluginRowLocks = (db.$queryRaw.mock.calls as [TemplateStringsArray][]).filter(([strings]) =>
          strings.join('').includes('FROM plugins'),
        );
        expect(pluginRowLocks).toHaveLength(1);
        // One activation transaction and one staging transaction.
        expect(db.$transaction).toHaveBeenCalledTimes(2);
      });
    });
  });

  // While the check is on, an update that changes the address it contacts
  // waits for a server admin (#1099).
  describe('the update-check host of an update (#1099)', () => {
    const asking = (url: string, base: (overrides: Parameters<typeof buildPluginManifest>[0]) => PluginManifest) =>
      base({ updateCheck: { url } });
    const HERE = 'https://updates.example.test/acme.demo-sink.json';
    const THERE = 'https://elsewhere.example.test/acme.demo-sink.json';
    const moved = [{ kind: 'update-check-host-changed', host: 'elsewhere.example.test' }];

    /** The plugin runs a manifest that asks `url`, with its update check as given. */
    const running = (url: string | null, updateCheckEnabled: boolean): void => {
      const plugin = makePlugin({
        updateCheckEnabled,
        manifestJson: (url === null ? activeManifest : asking(url, buildPluginManifest)) as unknown as Prisma.JsonValue,
      });
      db.plugin.findUnique.mockResolvedValue(plugin);
      db.plugin.findUniqueOrThrow.mockResolvedValue(plugin);
      setLockedUpdateCheck(updateCheckEnabled);
    };

    it('stages an update that moves it while the check is on', async () => {
      running(HERE, true);
      await writeManifest(asking(THERE, nextManifest));

      const result = await service.stage(input());

      expect(result.activated).toBe(false);
      expect(result.comparison.escalations).toEqual(moved);
      expect(result.comparison.serverGating).toBe(true);
    });

    it.each([
      ['the check is off', HERE, THERE, false],
      ['only the path changes', HERE, 'https://updates.example.test/v2/acme.demo-sink.json', true],
      ["only the port's spelling changes", HERE, 'https://updates.example.test:443/acme.demo-sink.json', true],
    ])('activates at once when %s', async (_name, from, to, enabled) => {
      running(from, enabled);
      await writeManifest(asking(to, nextManifest));

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      expect(result.comparison.escalations).toEqual([]);
    });

    it('activates at once an update that drops the address while the check is on', async () => {
      running(HERE, true);
      await writeManifest(nextManifest());

      await expect(service.stage(input())).resolves.toEqual(expect.objectContaining({ activated: true }));
    });

    it('stages it when the check is turned on after the comparison, before the activation claims the row', async () => {
      running(HERE, false);
      // The switch commits in between: the locked read finds it on, and so does
      // the read for the second comparison.
      setLockedUpdateCheck(true);
      db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin({ updateCheckEnabled: true }));
      await writeManifest(asking(THERE, nextManifest));

      const result = await service.stage(input());

      expect(result.activated).toBe(false);
      expect(result.comparison.escalations).toEqual(moved);
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdatePendingEvent.eventName,
        expect.objectContaining({ escalations: moved }),
      );
      expect(emitter.emit).not.toHaveBeenCalledWith(PluginUpdateApprovedEvent.eventName, expect.anything());
    });

    it('stages it the same way when its DataGateway name was taken meanwhile', async () => {
      running(HERE, false);
      setLockedUpdateCheck(true);
      db.plugin.findUniqueOrThrow.mockResolvedValue(makePlugin({ updateCheckEnabled: true }));
      dataGatewayNameTakenAfterEarlyCheck();
      await writeManifest(asking(THERE, (overrides) => nextManifest({ ...overrides, category: 'data-gateway' })));

      const result = await service.stage(input());

      expect(result.activated).toBe(false);
      expect(result.comparison.escalations).toEqual(moved);
      expect(result.dataGatewayNameConflict).toBe('Demo Sink');
      expect(db.dataGateway.create).not.toHaveBeenCalled();
    });

    it('activates an update that keeps the host when the check is turned on the same way', async () => {
      running(HERE, false);
      setLockedUpdateCheck(true);
      await writeManifest(asking(HERE, nextManifest));

      await expect(service.stage(input())).resolves.toEqual(expect.objectContaining({ activated: true }));
    });

    it('activates a staged update a server admin approves, since the approval is the consent', async () => {
      const next = asking(THERE, nextManifest);
      running(HERE, true);
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          updateCheckEnabled: true,
          manifestJson: asking(HERE, buildPluginManifest) as unknown as Prisma.JsonValue,
          pendingVersion: next.version,
          pendingManifestJson: next as unknown as Prisma.JsonValue,
          pendingSha256: 'f'.repeat(64),
          pendingSince: new Date('2026-07-29T00:00:00Z'),
          pendingStagingId: 'staging-a',
        }),
      );

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(result.comparison.escalations).toEqual(moved);
      expect(db.pluginConsentAct.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('approve()', () => {
    const pendingPlugin = (nextJson: PluginManifest, overrides: Partial<Plugin> = {}): Plugin =>
      makePlugin({
        pendingVersion: nextJson.version,
        pendingManifestJson: nextJson as unknown as Prisma.JsonValue,
        pendingSha256: 'f'.repeat(64),
        pendingSince: new Date('2026-07-29T00:00:00Z'),
        pendingStagingId: 'staging-a',
        ...overrides,
      });

    it("an approval's event accepts nothing of its own: the staging's event holds it (#1095)", async () => {
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));

      await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(approvedEvent().accepted).toBeNull();
    });

    it('refuses without a staged pending update', async () => {
      await expect(
        service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginUpdateNoPendingError);
    });

    it('activation claims only the staging it loaded, by its staging id (#357)', async () => {
      // A staging's timestamp is not an identity: two stagings can share a
      // millisecond, and a clock can step back onto an old one. The id can't
      // repeat, so the claim names it and nothing else.
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));

      await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect(claim.where).toEqual({
        id: 'plugin-1',
        uninstalledAt: null,
        pendingVersion: '1.3.0',
        pendingStagingId: 'staging-a',
        installedSha256: 'old-sha',
      });
    });

    it('approve refuses when the override changed to SeparateProcess after staging (#197)', async () => {
      // Staged with no override; a server admin set one before the approval.
      // The activation's locked read is what sees it, so the refusal holds
      // against a change that lands after the plugin was loaded.
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));
      setLockedOverride(PluginExecutionMode.SeparateProcess);

      const failure = await service
        .approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' })
        .catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateExecutionModeOverrideUnsupportedError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', category: 'feedback-sink' });
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('approve refuses an override the next category cannot honour before any challenge or transaction (#197)', async () => {
      // The loaded row already carries the override, so the refusal comes
      // before the Critical confirmation a server admin could never satisfy
      // usefully; the locked read inside the transaction stays the check that
      // holds against a later change.
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(nextManifest(), { executionModeOverride: PluginExecutionMode.SeparateProcess }),
      );
      db.permission.findMany.mockResolvedValue([
        { ...feedbackRead, riskLevel: RiskLevel.Critical } as unknown as Permission,
      ]);

      const failure = await service
        .approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' })
        .catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateExecutionModeOverrideUnsupportedError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', category: 'feedback-sink' });
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it('approval touches no plugin secret row (#581)', async () => {
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));

      await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expectNoSecretWrite();
    });

    it('approval records the staged checksum as installedSha256 (#224)', async () => {
      // Activation switches which artifact directory the row names: the
      // staged artifact becomes the installed one, and nothing on disk moves.
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest(), { pendingSha256: 'e'.repeat(64) }));

      await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ installedSha256: 'e'.repeat(64) }) }),
      );
    });

    it("approval makes the staged link and registry the plugin's own (#1096)", async () => {
      // The plugin's provenance follows its active version: the first
      // install's link and registry stop describing it once the staged
      // plugin artifact activates.
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(nextManifest(), {
          installedFromUrl: 'https://registry.example/acme.demo-sink-1.2.0.tgz',
          registrySlug: 'first-registry',
          pendingSha256: 'e'.repeat(64),
          pendingFromUrl: LINK,
          pendingRegistrySlug: 'bge-official',
        }),
      );

      await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect(claim.data).toMatchObject({
        installedSha256: 'e'.repeat(64),
        installedFromUrl: LINK,
        registrySlug: 'bge-official',
      });
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdateApprovedEvent.eventName,
        expect.objectContaining({ provenance: { sha256: 'e'.repeat(64), url: LINK, registrySlug: 'bge-official' } }),
      );
    });

    it("approving an uploaded staged update leaves the plugin with no link, not the first install's (#1096)", async () => {
      // An uploaded plugin artifact has no link and no registry. Activating it
      // must clear the first install's, which no longer describes the plugin.
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(nextManifest(), {
          installedFromUrl: 'https://registry.example/acme.demo-sink-1.2.0.tgz',
          registrySlug: 'first-registry',
          pendingSha256: 'e'.repeat(64),
          pendingFromUrl: null,
          pendingRegistrySlug: null,
        }),
      );

      await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      const [claim] = db.plugin.updateMany.mock.calls[0];
      expect(claim.data).toMatchObject({ installedFromUrl: null, registrySlug: null });
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdateApprovedEvent.eventName,
        expect.objectContaining({ provenance: { sha256: 'e'.repeat(64), url: null, registrySlug: null } }),
      );
    });

    it('approve refuses a staging id that is not the current staging, and writes nothing (#357)', async () => {
      // The admin approved what the staged-update read showed them. If that
      // staging was rejected and another staged since — even the same version
      // from the same artifact — approving it would consent to something they
      // never reviewed.
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest(), { pendingStagingId: 'staging-b' }));

      const failure = await service
        .approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' })
        .catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateStagingReplacedError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', stagingId: 'staging-a' });
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('approve answers a replaced staging before it judges the staged manifest (#1116)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          pendingVersion: '1.3.0',
          pendingManifestJson: { slug: 'acme.demo-sink', version: '1.3.0' }, // fails validation
          pendingSha256: sha('b'),
          pendingSince: new Date(),
          pendingStagingId: 'current-staging',
        }),
      );

      const failure = await service
        .approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'stale-staging' })
        .catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateStagingReplacedError);
      expect(failure).toMatchObject({ stagingId: 'stale-staging' });
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(db.pluginGrant.create).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('approve answers a replaced staging when another one takes the slot between its check and its claim (#357)', async () => {
      db.plugin.findUnique
        .mockResolvedValueOnce(pendingPlugin(nextManifest())) // this approve's load: staging-a
        .mockResolvedValue(pendingPlugin(nextManifest(), { pendingStagingId: 'staging-b' })); // the claim's re-read
      db.plugin.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginUpdateStagingReplacedError);
      expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses to approve a staged row whose checksum is not a checksum (#1117)', async () => {
      // The staged checksum becomes a path segment at activation; a corrupt
      // value is refused as the resolver refuses it at the next boot.
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest(), { pendingSha256: 'not-a-checksum' }));

      await expect(
        service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginDirectoryLayoutError);
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses a corrupt staged checksum before it validates the staged manifest or reads a permission (#1117)', async () => {
      // A staged manifest that fails validation too: the checksum is judged
      // first, so the refusal names it, and no escalation work runs.
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(nextManifest(), {
          pendingSha256: 'not-a-checksum',
          pendingManifestJson: { slug: 'acme.demo-sink' } as unknown as Prisma.JsonValue,
        }),
      );

      await expect(
        service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginDirectoryLayoutError);
      expect(db.permission.findMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses to approve a staged row with no checksum (#696)', async () => {
      // Every staging names a plugin artifact, so a staged row without its
      // checksum is not an update anyone can activate: activation would have
      // no artifact to record.
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest(), { pendingSha256: null }));

      await expect(
        service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginUpdateNoPendingError);
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('loses a concurrent-approve race with the typed no-pending refusal, before writing a single grant', async () => {
      // Both approves load the same staged row; the other one commits first,
      // consuming the pending state. The claim — keyed on the exact staging
      // this approval computed from (version AND staging id: a rejected
      // version can be re-staged under the same number, so the version alone
      // is a reusable identity), running before any other write — is what
      // turns the loser into a 409 instead of a unique-index crash on the
      // grants the winner just seeded.
      db.plugin.findUnique
        .mockResolvedValueOnce(pendingPlugin(nextManifest())) // this approve's load
        .mockResolvedValue(makePlugin()); // the guard's re-read: pending already consumed
      db.plugin.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginUpdateNoPendingError);

      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'plugin-1',
            uninstalledAt: null,
            pendingVersion: '1.3.0',
            pendingStagingId: 'staging-a',
            installedSha256: 'old-sha',
          },
        }),
      );
      expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    /**
     * Approving is the Server unit's consent to the staged update, recorded as
     * one `UpdateApprove` consent act (#1336). It grants every server-scope
     * permission the new manifest requires, at today's risk and a denied one
     * included, and every optional one the Server unit has not decided. An
     * optional decision that exists is left as it stands.
     */
    describe('the UpdateApprove consent act (#1336)', () => {
      const approveInput = (overrides: Partial<Parameters<PluginUpdateService['approve']>[0]> = {}) => ({
        slug: 'acme.demo-sink',
        approverId: 'admin-1',
        stagingId: 'staging-a',
        ...overrides,
      });

      /** The fixture's v1.3.0 with feedback:read made required. */
      const nextRequiringFeedbackRead = (): PluginManifest =>
        nextManifest({
          permissions: {
            ...activeManifest.permissions,
            checks: activeManifest.permissions.checks.map((check) =>
              check.slug === 'feedback:read' ? { ...check, required: true } : check,
            ),
          },
        });

      const deniedFeedbackRead = () => makeGrant({ status: PluginGrantStatus.Denied });
      const grantedDigest = () =>
        makeGrant({
          id: 'grant-2',
          permissionSlug: 'plugin|acme.demo-sink|manage:digest',
          decidedRiskLevel: RiskLevel.Low,
        });

      const upsertedSlugs = (): string[] =>
        (db.pluginGrant.upsert.mock.calls as [{ create: { permissionSlug: string } }][]).map(
          ([args]) => args.create.permissionSlug,
        );

      it("approval passes when the risks the read showed are today's (#1336)", async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextRequiringFeedbackRead()));
        db.pluginGrant.findMany.mockResolvedValue([deniedFeedbackRead(), grantedDigest()]);

        const result = await service.approve(
          approveInput({
            shownRisks: [
              { permissionSlug: 'feedback:read', riskLevel: RiskLevel.Medium },
              { permissionSlug: 'plugin|acme.demo-sink|manage:digest', riskLevel: RiskLevel.Low },
            ],
          }),
        );

        expect(result.act).toMatchObject({ kind: PluginConsentActKind.UpdateApprove });
      });

      it('approval is refused as stale when a risk rose after the read, before the Critical confirmation and before anything is written (#1336)', async () => {
        // feedback:read is Medium today; the read showed Low. Approving would
        // stamp Medium and record it as shown.
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextRequiringFeedbackRead()));
        db.pluginGrant.findMany.mockResolvedValue([deniedFeedbackRead(), grantedDigest()]);

        const error = await service
          .approve(
            approveInput({
              shownRisks: [
                { permissionSlug: 'feedback:read', riskLevel: RiskLevel.Low },
                { permissionSlug: 'plugin|acme.demo-sink|manage:digest', riskLevel: RiskLevel.Low },
              ],
            }),
          )
          .catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(PluginConsentActStaleError);
        expect(error).toMatchObject({
          kind: 'risk',
          staleRisks: [
            { permissionSlug: 'feedback:read', shownRiskLevel: RiskLevel.Low, currentRiskLevel: RiskLevel.Medium },
          ],
        });
        expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
        expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
        expect(db.plugin.updateMany).not.toHaveBeenCalled();
      });

      it('approval grants a required server-scope permission that was denied, under the UpdateApprove act (#1336)', async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextRequiringFeedbackRead()));
        db.pluginGrant.findMany.mockResolvedValue([deniedFeedbackRead(), grantedDigest()]);

        const result = await service.approve(approveInput());

        expect(result.act).toMatchObject({ id: 'act-approve', kind: PluginConsentActKind.UpdateApprove });
        expect(db.pluginGrant.upsert).toHaveBeenCalledWith({
          where: {
            pluginId_scopeType_scopeId_permissionSlug: {
              pluginId: 'plugin-1',
              scopeType: PluginGrantScope.Server,
              scopeId: '',
              permissionSlug: 'feedback:read',
            },
          },
          create: {
            pluginId: 'plugin-1',
            scopeType: PluginGrantScope.Server,
            scopeId: '',
            permissionSlug: 'feedback:read',
            status: PluginGrantStatus.Granted,
            decidedRiskLevel: RiskLevel.Medium,
            decidedById: 'admin-1',
            decidedAt: expect.any(Date),
            actId: 'act-approve',
          },
          update: {
            status: PluginGrantStatus.Granted,
            decidedRiskLevel: RiskLevel.Medium,
            decidedById: 'admin-1',
            decidedAt: expect.any(Date),
            actId: 'act-approve',
          },
        });
        // Every decision the approval wrote, in permission order.
        expect(result.seededGrants.map((grant) => [grant.permissionSlug, grant.status, grant.actId])).toEqual([
          ['feedback:read', PluginGrantStatus.Granted, 'act-approve'],
          ['plugin|acme.demo-sink|manage:digest', PluginGrantStatus.Granted, 'act-approve'],
        ]);
      });

      it('approval lists the durable denial it overturns on plugin.update_approved, as it stood and as it left it, and announces no consent decision (#1153)', async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextRequiringFeedbackRead()));
        db.pluginGrant.findMany.mockResolvedValue([deniedFeedbackRead(), grantedDigest()]);

        await service.approve(approveInput());

        // One lifecycle event for the approval's act: the change rides it.
        // manage:digest is re-written exactly as it stood, so it is no change.
        expect(approvedEvent()).toMatchObject({
          actId: 'act-approve',
          changedDecisions: [
            {
              permissionSlug: 'feedback:read',
              before: { status: PluginGrantStatus.Denied, decidedRiskLevel: RiskLevel.Medium },
              after: { status: PluginGrantStatus.Granted, decidedRiskLevel: RiskLevel.Medium },
            },
          ],
        });
        // Exactly the two fields of each side, never the whole row.
        expect(approvedEvent().changedDecisions[0]).toEqual({
          permissionSlug: 'feedback:read',
          before: { status: PluginGrantStatus.Denied, decidedRiskLevel: RiskLevel.Medium },
          after: { status: PluginGrantStatus.Granted, decidedRiskLevel: RiskLevel.Medium },
        });
      });

      it('approval lists a decision it writes where none stood only in its granted permissions, never as a change (#1336, #1153)', async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));
        db.pluginGrant.findMany.mockResolvedValue([]);

        const result = await service.approve(approveInput());

        expect(result.seededGrants.map((grant) => grant.permissionSlug)).toContain(
          'plugin|acme.demo-sink|manage:digest',
        );
        expect(approvedEvent().grantedPermissions.map((granted) => granted.slug)).toContain(
          'plugin|acme.demo-sink|manage:digest',
        );
        expect(approvedEvent().changedDecisions).toEqual([]);
      });

      it('approval records one UpdateApprove act holding the staged sha, the staged version and what it showed (#1336)', async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest(), { pendingSha256: 'e'.repeat(64) }));

        await service.approve(approveInput({ locale: 'de' }));

        expect(db.pluginConsentAct.create).toHaveBeenCalledTimes(1);
        expect(db.pluginConsentAct.create).toHaveBeenCalledWith({
          data: {
            pluginId: 'plugin-1',
            pluginSlug: 'acme.demo-sink',
            scopeType: PluginGrantScope.Server,
            scopeId: '',
            kind: PluginConsentActKind.UpdateApprove,
            manifestVersion: '1.3.0',
            manifestSha256: 'e'.repeat(64),
            // The approval answers the staging it was sent with (#1152).
            stagingId: 'staging-a',
            presentation: {
              locale: 'de',
              source: 'staged',
              // Every server-scope requested permission of the staged
              // manifest; feedback:read is optional and already decided, so
              // the approval does not answer it.
              checks: [
                expect.objectContaining({ slug: 'plugin|acme.demo-sink|manage:digest', outcome: 'granted' }),
                expect.objectContaining({ slug: 'feedback:read', outcome: 'unanswered' }),
              ],
            },
            decidedById: 'admin-1',
            decidedAt: expect.any(Date),
            correlationId: 'corr-1',
          },
        });
        // Under the claim, and before the consent decisions that name it.
        expect(db.plugin.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
          db.pluginConsentAct.create.mock.invocationCallOrder[0],
        );
        expect(db.pluginConsentAct.create.mock.invocationCallOrder[0]).toBeLessThan(
          db.pluginGrant.upsert.mock.invocationCallOrder[0],
        );
      });

      it("approval re-writes every required server-scope decision at today's risk and leaves an existing optional one alone (#1336)", async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));
        // feedback:read is optional here, and the Server unit refused it.
        db.pluginGrant.findMany.mockResolvedValue([deniedFeedbackRead(), grantedDigest()]);

        const result = await service.approve(approveInput());

        expect(upsertedSlugs()).toEqual(['plugin|acme.demo-sink|manage:digest']);
        expect(db.pluginGrant.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            update: expect.objectContaining({ decidedRiskLevel: RiskLevel.Low, actId: 'act-approve' }),
          }),
        );
        expect(result.seededGrants.map((grant) => grant.permissionSlug)).toEqual([
          'plugin|acme.demo-sink|manage:digest',
        ]);
      });

      it('approval leaves an optional decision granted at a risk that has since risen alone, and asks no Critical confirmation for it (#1336)', async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));
        // feedback:read was granted at Medium and is Critical now. It is
        // optional, so it stays outstanding for a review act: approving
        // confers nothing through it.
        db.permission.findMany.mockResolvedValue([
          {
            slug: 'feedback:read',
            ...UNIT_BOUND_RULES.Household,
            riskLevel: RiskLevel.Critical,
          } as unknown as Permission,
        ]);

        const result = await service.approve(approveInput({ confirmCriticalSlugs: [] }));

        expect(result.comparison.serverRiskEscalatedSlugs).toEqual(['feedback:read']);
        expect(upsertedSlugs()).toEqual(['plugin|acme.demo-sink|manage:digest']);
      });

      it('the Critical retype names a denied permission the update makes required, and not one already granted at a covering risk (#1336)', async () => {
        const next = nextManifest({
          permissions: {
            ...activeManifest.permissions,
            checks: [
              ...activeManifest.permissions.checks.map((check) =>
                check.slug === 'feedback:read' ? { ...check, required: true } : check,
              ),
              {
                slug: 'user:impersonate',
                required: true,
                reason: { en: 'Acts as members.' },
                consentScope: 'server' as const,
              },
            ],
          },
        });
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(next));
        db.permission.findMany.mockResolvedValue([
          {
            slug: 'feedback:read',
            ...UNIT_BOUND_RULES.Household,
            riskLevel: RiskLevel.Critical,
          } as unknown as Permission,
          { slug: 'user:impersonate', subject: 'user', riskLevel: RiskLevel.Critical } as Permission,
        ]);
        // feedback:read was refused; user:impersonate was granted at Critical, which covers today.
        db.pluginGrant.findMany.mockResolvedValue([
          makeGrant({ status: PluginGrantStatus.Denied, decidedRiskLevel: RiskLevel.Critical }),
          grantedDigest(),
          makeGrant({ id: 'grant-3', permissionSlug: 'user:impersonate', decidedRiskLevel: RiskLevel.Critical }),
        ]);

        await expect(service.approve(approveInput({ confirmCriticalSlugs: [] }))).rejects.toMatchObject({
          name: 'PluginUpdateCriticalConfirmationError',
          expectedSlugs: ['feedback:read'],
        });
        expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
        expect(db.pluginGrant.upsert).not.toHaveBeenCalled();

        // The same approval with the retype grants the denied permission under the act.
        await service.approve(approveInput({ confirmCriticalSlugs: ['feedback:read'] }));

        expect(db.pluginGrant.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              pluginId_scopeType_scopeId_permissionSlug: expect.objectContaining({ permissionSlug: 'feedback:read' }),
            },
            update: expect.objectContaining({
              status: PluginGrantStatus.Granted,
              decidedRiskLevel: RiskLevel.Critical,
              actId: 'act-approve',
            }),
          }),
        );
      });

      it("reads the Server unit's decisions inside the transaction, after the claim, with a plain read (#1336)", async () => {
        // The plugin row is held FOR UPDATE, and every writer of a server-scope
        // decision claims it FOR SHARE first, so a plain read is stable; no
        // raw lock is taken on the grants table (the router throws on one).
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));

        await service.approve(approveInput());

        const serverRead = { where: { pluginId: 'plugin-1', scopeType: PluginGrantScope.Server, scopeId: '' } };
        expect(db.pluginGrant.findMany).toHaveBeenCalledWith(serverRead);
        const readAt = db.pluginGrant.findMany.mock.calls.findIndex(
          ([args]) => JSON.stringify(args) === JSON.stringify(serverRead),
        );
        expect(db.plugin.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
          db.pluginGrant.findMany.mock.invocationCallOrder[readAt],
        );
      });

      it('grants a required permission whose denial landed after the gates, as read inside the transaction (#1336)', async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextRequiringFeedbackRead()));
        db.pluginGrant.findMany
          .mockResolvedValueOnce([]) // compare(): nothing decided yet
          // Inside the transaction: a denial committed between the gates and the claim.
          .mockResolvedValueOnce([deniedFeedbackRead(), grantedDigest()]);

        const result = await service.approve(approveInput());

        expect(upsertedSlugs()).toEqual(['feedback:read', 'plugin|acme.demo-sink|manage:digest']);
        expect(result.seededGrants.every((grant) => grant.status === PluginGrantStatus.Granted)).toBe(true);
      });

      it('leaves alone an optional decision made while the approval was in flight, as read inside the transaction (#1336)', async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));
        db.pluginGrant.findMany
          .mockResolvedValueOnce([]) // compare(): both undecided, so feedback:read would be accepted
          // Inside the transaction: a server admin refused feedback:read meanwhile.
          .mockResolvedValueOnce([deniedFeedbackRead()]);

        await service.approve(approveInput());

        expect(upsertedSlugs()).toEqual(['plugin|acme.demo-sink|manage:digest']);
        expect(emitter.emit).toHaveBeenCalledWith(
          PluginUpdateApprovedEvent.eventName,
          expect.objectContaining({
            grantedPermissions: [expect.objectContaining({ slug: 'plugin|acme.demo-sink|manage:digest' })],
          }),
        );
      });

      it('re-challenges from inside the transaction when a decision made in flight shrinks the Critical expectation (#1336)', async () => {
        const next = nextManifest({
          permissions: {
            ...activeManifest.permissions,
            checks: [
              ...activeManifest.permissions.checks,
              {
                slug: 'user:impersonate',
                required: true,
                reason: { en: 'Acts as members.' },
                consentScope: 'server' as const,
              },
            ],
          },
        });
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(next));
        db.permission.findMany.mockResolvedValue([
          feedbackRead,
          { slug: 'user:impersonate', subject: 'user', riskLevel: RiskLevel.Critical } as Permission,
        ]);
        db.pluginGrant.findMany
          .mockResolvedValueOnce([]) // compare(): user:impersonate undecided — the expectation is [user:impersonate]
          // Inside the transaction: granted at Critical meanwhile, so this
          // approval confers nothing new through it.
          .mockResolvedValueOnce([
            makeGrant({ id: 'grant-3', permissionSlug: 'user:impersonate', decidedRiskLevel: RiskLevel.Critical }),
          ]);

        const failure = await service
          .approve(approveInput({ confirmCriticalSlugs: ['user:impersonate'] }))
          .catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(PluginUpdateCriticalConfirmationError);
        expect(failure).toMatchObject({ expectedSlugs: [], receivedSlugs: ['user:impersonate'] });
        expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
        expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
      });

      /**
       * The writes are upserts under the plugin row's `FOR UPDATE`, which every
       * writer of a server-scope decision claims first, so no decision can
       * commit between the transaction's read and its writes: a unique
       * violation has nothing to explain, and the aborted approval reaches the
       * caller as it is (#1152).
       */
      it.each([
        [
          'on the consent decision unique',
          () =>
            uniqueViolation({
              index: 'plugin_grants_plugin_id_scope_type_scope_id_permission_slug_key',
              constraintName: 'plugin_grants_plugin_id_scope_type_scope_id_permission_slug_key',
            }),
        ],
        [
          'on some other constraint',
          () => uniqueViolation({ fields: ['plugin_id', 'slug'], constraintName: 'plugin_permissions_slug_key' }),
        ],
        ['carrying no identifiable constraint', () => uniqueViolationWithoutMeta()],
      ])('propagates a unique violation %s as it is (#1336, #1152)', async (_label, makeError) => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));
        const failure = makeError();
        db.pluginGrant.upsert.mockRejectedValue(failure);

        await expect(service.approve(approveInput())).rejects.toBe(failure);
        expect(db.pluginGrant.upsert).toHaveBeenCalledTimes(1);
        expect(db.plugin.updateMany).toHaveBeenCalledTimes(1);
        expect(emitter.emit).not.toHaveBeenCalled();
      });
    });

    /**
     * A deadlock: nothing about this transaction was wrong, Postgres simply
     * chose it as the victim of a cycle. The abort took it whole, and the API
     * answers it as a retryable 409, so the approval is not replayed here
     * (#398, #1152).
     */
    describe('a deadlock that aborts the activation transaction', () => {
      it('propagates the deadlock as it is: the transaction runs once (#1152)', async () => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(nextManifest()));
        const victim = deadlock();
        db.pluginGrant.upsert.mockRejectedValueOnce(victim);

        await expect(
          service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' }),
        ).rejects.toBe(victim);
        expect(db.plugin.updateMany).toHaveBeenCalledTimes(1);
        expect(db.pluginConsentAct.create).toHaveBeenCalledTimes(1);
        expect(emitter.emit).not.toHaveBeenCalled();
      });
    });

    it('demands exact Critical re-entry for the NEW server checks it will grant, as install does', async () => {
      const next = nextManifest({
        permissions: {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'user:impersonate',
              required: true,
              reason: { en: 'Acts as members.' },
              consentScope: 'server' as const,
            },
          ],
        },
      });
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(next));
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        { slug: 'user:impersonate', subject: 'user', riskLevel: RiskLevel.Critical } as Permission,
      ]);
      db.pluginGrant.findMany.mockResolvedValueOnce([makeGrant()]); // compare(): the rows the expectation is judged on

      await expect(
        service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginUpdateCriticalConfirmationError);
      expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
    });

    it('activates: grants the required and the undecided server-scope requested permissions under the act, promotes pending, announces re-consent to unconsented units (#1149, #1336)', async () => {
      const next = nextManifest({
        scope: 'household',
        permissions: {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'calendar:read',
              required: true,
              reason: { en: 'Schedules digests around events.' },
              consentScope: 'household' as const,
            },
            {
              slug: 'user:impersonate',
              required: true,
              reason: { en: 'Acts as members.' },
              consentScope: 'server' as const,
            },
          ],
        },
      });
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(next));
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        { slug: 'user:impersonate', subject: 'user', riskLevel: RiskLevel.Critical } as Permission,
        {
          slug: 'calendar:read',
          ...UNIT_BOUND_RULES.Household,
          riskLevel: RiskLevel.Low,
        } as unknown as Permission,
      ]);
      // Install already granted the v1.2.0 server checks; the update's NEW
      // server check is undecided. The household unit has consented to
      // nothing.
      const installed = [
        makeGrant(),
        makeGrant({
          id: 'grant-2',
          permissionSlug: 'plugin|acme.demo-sink|manage:digest',
          decidedRiskLevel: RiskLevel.Low,
        }),
      ];
      // Call order: compare() → the server read inside the transaction → the household read
      db.pluginGrant.findMany
        .mockResolvedValueOnce(installed)
        .mockResolvedValueOnce(installed)
        .mockResolvedValueOnce([]);
      db.householdPlugin.findMany.mockResolvedValue([makeUnit()]);

      const result = await service.approve({
        slug: 'acme.demo-sink',
        approverId: 'admin-1',
        stagingId: 'staging-a',
        confirmCriticalSlugs: ['user:impersonate'],
      });

      // The two required server checks, in permission order; the optional
      // feedback:read was decided at install and is left as it stands.
      expect(result.seededGrants.map((grant) => [grant.permissionSlug, grant.decidedRiskLevel])).toEqual([
        ['plugin|acme.demo-sink|manage:digest', RiskLevel.Low],
        ['user:impersonate', RiskLevel.Critical],
      ]);
      expect(db.pluginGrant.upsert).toHaveBeenCalledTimes(2);
      expect(db.pluginGrant.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            permissionSlug: 'user:impersonate',
            scopeType: PluginGrantScope.Server,
            scopeId: '',
            status: PluginGrantStatus.Granted,
            decidedById: 'admin-1',
            decidedRiskLevel: RiskLevel.Critical,
            actId: 'act-approve',
          }),
        }),
      );
      expect(db.pluginGrant.create).not.toHaveBeenCalled();
      // Enabled units only: a switched-off unit's standing is read when it
      // switches on, not announced now.
      expect(db.householdPlugin.findMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1', enabled: true } });
      // Activation writes nothing to unit enablements (#1149): the unit keeps running
      // on the grants it gave, and its consent standing reports the review.
      expect(db.householdPlugin.updateMany).not.toHaveBeenCalled();
      expect(db.userPlugin.updateMany).not.toHaveBeenCalled();
      // One grouped grant read — the query count must not follow the number
      // of households (the transaction would time out and roll the whole
      // update back).
      expect(db.pluginGrant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            scopeType: PluginGrantScope.Household,
            scopeId: { in: ['household-1'] },
            status: PluginGrantStatus.Granted,
          }),
        }),
      );
      const announced = householdReconsentEvents();
      expect(announced).toHaveLength(1);
      expect(announced[0]).toMatchObject({
        outstandingPermissionSlugs: ['calendar:read'],
        manifestVersion: '1.3.0',
        subjectId: 'hp-1',
        before: { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', enabled: true },
      });
      // The snapshot is the switch alone: nothing on the row moved.
      expect(announced[0].before).toEqual(announced[0].after);
      expect(announced[0].after).not.toHaveProperty('suspendedForConsent');
      expect(userReconsentEvents()).toEqual([]);
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdateApprovedEvent.eventName,
        expect.objectContaining({
          grantedPermissions: [
            expect.objectContaining({ slug: 'plugin|acme.demo-sink|manage:digest', consentScope: 'server' }),
            expect.objectContaining({ slug: 'user:impersonate', consentScope: 'server' }),
          ],
        }),
      );
      // The per-unit consequences ride the result (#321): the server admin who
      // approved sees them synchronously, not only on the event stream.
      expect(result.reconsentHouseholdUnits).toEqual([{ householdId: 'household-1', outstanding: ['calendar:read'] }]);
      expect(result.reconsentUserUnits).toEqual([]);
    });

    /**
     * Whether a household's unit can run under the manifest this activation
     * promotes is worked out when read, from the active manifest's scope and
     * the unit's retained `config` (#1151). Activation therefore has nothing to
     * write to any household unit enablement, whichever way the scope or the
     * schema moved, and its one read of them is the re-consent read (#392).
     */
    it.each([
      ['a household → server re-scope', nextManifest({ scope: 'server' })],
      ['a household-scope manifest', nextManifest({ scope: 'household' })],
      [
        'a household-scope manifest whose household part rejects a retained document',
        nextManifest({
          scope: 'household',
          config: {
            household: {
              schema: { type: 'object', properties: { webhookUrl: { type: 'string' } }, required: ['webhookUrl'] },
              required: true,
            },
          },
        }),
      ],
    ])(
      "activation writes no household unit enablement, whatever the new manifest's scope or schema: %s (#1151, #392)",
      async (_, next) => {
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(next, { scope: PluginScope.Household }));
        db.plugin.findUniqueOrThrow.mockResolvedValue(pendingPlugin(next, { scope: PluginScope.Household }));
        db.householdPlugin.findMany.mockResolvedValue([
          makeUnit({ config: { webhookUrl: 42 } }),
          makeUnit({ id: 'hp-2', householdId: 'household-2', config: { webhookUrl: 'https://example.test/hook' } }),
        ]);

        await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

        expect(db.householdPlugin.updateMany).not.toHaveBeenCalled();
        expect(db.householdPlugin.update).not.toHaveBeenCalled();
        expect(db.householdPlugin.findMany.mock.calls.length).toBeLessThanOrEqual(1);
      },
    );

    it('reads household unit enablements once, for the re-consent, and writes none, when the new manifest adds a household-scope permission (#392, #1151)', async () => {
      const next = nextManifest({
        scope: 'household',
        config: {
          household: {
            schema: { type: 'object', properties: { webhookUrl: { type: 'string' } }, required: ['webhookUrl'] },
            required: true,
          },
        },
        permissions: {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'calendar:read',
              required: true,
              reason: { en: 'Schedules digests around events.' },
              consentScope: 'household' as const,
            },
          ],
        },
      });
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(next, { scope: PluginScope.Household }));
      db.plugin.findUniqueOrThrow.mockResolvedValue(pendingPlugin(next, { scope: PluginScope.Household }));
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        { slug: 'calendar:read', ...UNIT_BOUND_RULES.Household, riskLevel: RiskLevel.Low } as unknown as Permission,
      ]);
      db.householdPlugin.findMany.mockResolvedValue([
        makeUnit({ config: { webhookUrl: 42 } }),
        makeUnit({ id: 'hp-2', householdId: 'household-2', config: { webhookUrl: 'https://example.test/hook' } }),
      ]);

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      // The re-consent read ran: both households owe the new permission.
      expect(result.reconsentHouseholdUnits).toHaveLength(2);
      expect(db.householdPlugin.findMany).toHaveBeenCalledTimes(1);

      for (const [name, method] of Object.entries(db.householdPlugin)) {
        if (name !== 'findMany') {
          expect(method).not.toHaveBeenCalled();
        }
      }
    });

    /**
     * Activation leaves the server's document as it was. One the new schema
     * rejects is read as the Server unit needing settings, worked out when
     * read, until a server admin saves settings that fit; a household unit's
     * document is judged the same way (#697, #1151).
     */
    it('activation leaves Plugin.config as it was, even when the new schema rejects it (#697)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(
          nextManifest({
            config: {
              server: {
                schema: { type: 'object', properties: { apiBase: { type: 'string' } }, required: ['apiBase'] },
              },
            },
          }),
          { config: { apiBase: 42 } },
        ),
      );

      await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      // The activation claim is the write that promotes the staged manifest.
      const claim = (db.plugin.updateMany.mock.calls as [{ data: Record<string, unknown> }][])
        .map(([args]) => args.data)
        .find((data) => data['manifestJson'] !== undefined);
      expect(claim).toBeDefined();
      expect(claim).not.toHaveProperty('config');
    });

    /**
     * A required permission whose catalog risk rose since it was decided.
     * Approving re-writes it at today's risk under the act, so the stale
     * baseline does not re-fire the escalation on every future update, and the
     * Critical confirmation sees the reclassification (#1336).
     */
    describe('risk-escalated required server decision', () => {
      beforeEach(() => {
        db.plugin.findUnique.mockResolvedValue(
          pendingPlugin(
            nextManifest({
              permissions: {
                ...activeManifest.permissions,
                checks: activeManifest.permissions.checks.map((check) =>
                  check.slug === 'feedback:read' ? { ...check, required: true } : check,
                ),
              },
            }),
          ),
        );
        // feedback:read was decided at Medium (makeGrant) and is Critical now.
        db.permission.findMany.mockResolvedValue([
          {
            slug: 'feedback:read',
            ...UNIT_BOUND_RULES.Household,
            riskLevel: RiskLevel.Critical,
          } as unknown as Permission,
        ]);
        db.pluginGrant.findMany.mockResolvedValue([
          makeGrant(),
          makeGrant({
            id: 'grant-2',
            permissionSlug: 'plugin|acme.demo-sink|manage:digest',
            decidedRiskLevel: RiskLevel.Low,
          }),
        ]);
      });

      it('demands the Critical confirmation even though no permission is new', async () => {
        const failure = await service
          .approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' })
          .catch((e: unknown) => e);

        expect(failure).toBeInstanceOf(PluginUpdateCriticalConfirmationError);
        expect(failure).toMatchObject({ expectedSlugs: ['feedback:read'] });
        expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
      });

      it('re-writes the existing decision at the new risk and approver, under the act', async () => {
        await service.approve({
          slug: 'acme.demo-sink',
          approverId: 'admin-2',
          stagingId: 'staging-a',
          confirmCriticalSlugs: ['feedback:read'],
        });

        expect(db.pluginGrant.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              pluginId_scopeType_scopeId_permissionSlug: {
                pluginId: 'plugin-1',
                scopeType: PluginGrantScope.Server,
                scopeId: '',
                permissionSlug: 'feedback:read',
              },
            },
            update: {
              status: PluginGrantStatus.Granted,
              decidedRiskLevel: RiskLevel.Critical,
              decidedById: 'admin-2',
              decidedAt: expect.any(Date),
              actId: 'act-approve',
            },
          }),
        );
        expect(db.pluginGrant.update).not.toHaveBeenCalled();
        // The re-stamp is a change to a decision that stood, listed on the
        // approval's event rather than announced on its own (#1153).
        expect(approvedEvent().changedDecisions).toEqual([
          {
            permissionSlug: 'feedback:read',
            before: { status: PluginGrantStatus.Granted, decidedRiskLevel: RiskLevel.Medium },
            after: { status: PluginGrantStatus.Granted, decidedRiskLevel: RiskLevel.Critical },
          },
        ]);
      });
    });

    /**
     * A permission moving consent scope is a different consent act, not a
     * widening: the new scope needs a grant that only this approval will
     * create. The old scope's decision is kept and confers nothing while the
     * permission is requested at another scope (#1152).
     */
    it('activation seeds the new scope and deletes no consent decision when a permission moves household → server (#1152)', async () => {
      const householdActive = buildPluginManifest({
        scope: 'household',
        permissions: {
          ...activeManifest.permissions,
          checks: activeManifest.permissions.checks.map((check) =>
            check.slug === 'feedback:read' ? { ...check, consentScope: 'household' as const } : check,
          ),
        },
      });
      const staleHouseholdGrant = makeGrant({
        id: 'grant-hh',
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
        permissionSlug: 'feedback:read',
      });
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(nextManifest(), { manifestJson: householdActive as unknown as Prisma.JsonValue }),
      );
      // compare() → the server read inside the transaction (nothing decided at
      // server scope)
      db.pluginGrant.findMany.mockResolvedValueOnce([staleHouseholdGrant]).mockResolvedValueOnce([]);

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(result.comparison.escalations).toEqual([
        expect.objectContaining({ kind: 'consent-scope-changed', from: 'household', to: 'server' }),
      ]);
      expect(db.pluginGrant.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ permissionSlug: 'feedback:read', scopeType: PluginGrantScope.Server }),
        }),
      );
      expect(db.pluginGrant.deleteMany).not.toHaveBeenCalled();
      expect(db.pluginGrant.delete).not.toHaveBeenCalled();
    });

    it('a later activation that declares a permission again creates its catalog row at Low and writes no consent decision (#1152)', async () => {
      // The active manifest stopped declaring and requesting manage:digest;
      // the Server unit's decision on it was kept. The staged one declares it
      // again and requests it as an optional server permission, so approving
      // leaves the kept decision as it stands, and it counts again.
      const withoutDigest = buildPluginManifest({
        permissions: {
          declares: [],
          checks: activeManifest.permissions.checks.filter((check) => check.slug !== 'manage:digest'),
        },
      });
      const next = nextManifest({
        permissions: {
          ...activeManifest.permissions,
          checks: activeManifest.permissions.checks.map((check) =>
            check.slug === 'manage:digest' ? { ...check, required: false } : check,
          ),
        },
      });
      const keptGrant = makeGrant({
        id: 'grant-2',
        permissionSlug: 'plugin|acme.demo-sink|manage:digest',
        decidedRiskLevel: RiskLevel.Low,
      });
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(next, { manifestJson: withoutDigest as unknown as Prisma.JsonValue }),
      );
      db.pluginGrant.findMany.mockResolvedValue([makeGrant(), keptGrant]);

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(result.comparison.escalations).toEqual([
        expect.objectContaining({ kind: 'new-permission', slug: 'plugin|acme.demo-sink|manage:digest' }),
      ]);
      expect(db.pluginPermission.create).toHaveBeenCalledWith({
        data: { pluginId: 'plugin-1', slug: 'plugin|acme.demo-sink|manage:digest', riskLevel: RiskLevel.Low },
      });
      expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
      expect(db.pluginGrant.create).not.toHaveBeenCalled();
      expect(db.pluginGrant.deleteMany).not.toHaveBeenCalled();
      expect(result.seededGrants).toEqual([]);
    });

    it('announces re-consent to a unit holding a STALE Granted row — presence of a grant is not consent at the new risk', async () => {
      const next = nextManifest({
        scope: 'household',
        permissions: {
          ...activeManifest.permissions,
          checks: activeManifest.permissions.checks.map((check) =>
            check.slug === 'feedback:read' ? { ...check, consentScope: 'household' as const, required: true } : check,
          ),
        },
      });
      const householdActive = buildPluginManifest({
        scope: 'household',
        permissions: {
          ...activeManifest.permissions,
          checks: activeManifest.permissions.checks.map((check) =>
            check.slug === 'feedback:read' ? { ...check, consentScope: 'household' as const, required: true } : check,
          ),
        },
      });
      // Decided at Medium, reclassified Critical: the row exists, so a
      // presence-only check would leave this unit running on stale consent.
      const staleGrant = makeGrant({
        id: 'grant-hh',
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
        permissionSlug: 'feedback:read',
        decidedRiskLevel: RiskLevel.Medium,
      });
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(next, { manifestJson: householdActive as unknown as Prisma.JsonValue }),
      );
      db.permission.findMany.mockResolvedValue([
        {
          slug: 'feedback:read',
          ...UNIT_BOUND_RULES.Household,
          riskLevel: RiskLevel.Critical,
        } as unknown as Permission,
      ]);
      // compare() → the server read inside the transaction → the grouped household read
      db.pluginGrant.findMany
        .mockResolvedValueOnce([staleGrant])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([staleGrant]);
      db.householdPlugin.findMany.mockResolvedValue([makeUnit()]);

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(db.householdPlugin.updateMany).not.toHaveBeenCalled();
      expect(householdReconsentEvents()).toEqual([
        expect.objectContaining({ subjectId: 'hp-1', outstandingPermissionSlugs: ['feedback:read'] }),
      ]);
      expect(result.reconsentHouseholdUnits).toEqual([{ householdId: 'household-1', outstanding: ['feedback:read'] }]);
    });

    it('reports and announces every uncovered unit, the result and the events naming the same units and slugs', async () => {
      const next = nextManifest({
        scope: 'household',
        permissions: {
          ...activeManifest.permissions,
          checks: activeManifest.permissions.checks.map((check) =>
            check.slug === 'feedback:read' ? { ...check, consentScope: 'household' as const, required: true } : check,
          ),
        },
      });
      // Active has it OPTIONAL at household scope; next promotes it to
      // required, so both units owe a fresh decision.
      const householdActive = buildPluginManifest({
        scope: 'household',
        permissions: {
          ...activeManifest.permissions,
          checks: activeManifest.permissions.checks.map((check) =>
            check.slug === 'feedback:read' ? { ...check, consentScope: 'household' as const, required: false } : check,
          ),
        },
      });
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(next, { manifestJson: householdActive as unknown as Prisma.JsonValue }),
      );
      db.permission.findMany.mockResolvedValue([feedbackRead]);
      // compare() → the server read inside the transaction → the grouped household read
      db.pluginGrant.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([makeGrant({ permissionSlug: 'plugin|acme.demo-sink|manage:digest' })])
        .mockResolvedValueOnce([]);
      db.householdPlugin.findMany.mockResolvedValue([makeUnit(), makeUnit({ id: 'hp-2', householdId: 'household-2' })]);

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      // One announcement per unit, and the result names exactly the units and
      // slugs the events do (#321, #1149).
      const announced = householdReconsentEvents();
      expect(announced.map((event) => [event.before.householdId, event.outstandingPermissionSlugs])).toEqual([
        ['household-1', ['feedback:read']],
        ['household-2', ['feedback:read']],
      ]);
      expect(result.reconsentHouseholdUnits).toEqual(
        announced.map((event) => ({
          householdId: event.before.householdId,
          outstanding: event.outstandingPermissionSlugs,
        })),
      );
      expect(result.reconsentUserUnits).toEqual([]);
      expect(db.householdPlugin.updateMany).not.toHaveBeenCalled();
    });

    it('does NOT announce re-consent when the recorded risk still covers the current classification', async () => {
      const householdChecks = activeManifest.permissions.checks.map((check) =>
        check.slug === 'feedback:read' ? { ...check, consentScope: 'household' as const, required: true } : check,
      );
      const next = nextManifest({
        scope: 'household',
        permissions: { ...activeManifest.permissions, checks: householdChecks },
      });
      const householdActive = buildPluginManifest({
        scope: 'household',
        permissions: { ...activeManifest.permissions, checks: householdChecks },
      });
      const coveringGrant = makeGrant({
        id: 'grant-hh',
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
        permissionSlug: 'feedback:read',
        decidedRiskLevel: RiskLevel.High,
      });
      db.plugin.findUnique.mockResolvedValue(
        pendingPlugin(next, { manifestJson: householdActive as unknown as Prisma.JsonValue }),
      );
      db.permission.findMany.mockResolvedValue([
        {
          slug: 'feedback:read',
          ...UNIT_BOUND_RULES.Household,
          riskLevel: RiskLevel.Medium,
        } as unknown as Permission,
      ]);
      db.pluginGrant.findMany
        .mockResolvedValueOnce([coveringGrant])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([coveringGrant]);
      db.householdPlugin.findMany.mockResolvedValue([makeUnit()]);

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(householdReconsentEvents()).toEqual([]);
      expect(result.reconsentHouseholdUnits).toEqual([]);
      expect(db.householdPlugin.updateMany).not.toHaveBeenCalled();
    });

    it('a unit that already covers the new slug at covering risk is neither reported nor announced', async () => {
      // A household that granted the new permission on the staged manifest
      // ahead of time (pre-consent) owes nothing once it lands; one that did
      // not still does. Both run the plugin.
      const next = nextManifest({
        scope: 'household',
        permissions: {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'calendar:read',
              required: true,
              reason: { en: 'Schedules digests around events.' },
              consentScope: 'household' as const,
            },
          ],
        },
      });
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(next));
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        {
          slug: 'calendar:read',
          ...UNIT_BOUND_RULES.Household,
          riskLevel: RiskLevel.Medium,
        } as unknown as Permission,
      ]);
      const preConsent = makeGrant({
        id: 'grant-pre',
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
        permissionSlug: 'calendar:read',
        decidedRiskLevel: RiskLevel.Medium,
      });
      // compare() → the server read inside the transaction → the grouped household read
      db.pluginGrant.findMany
        .mockResolvedValueOnce([makeGrant(), preConsent])
        .mockResolvedValueOnce([makeGrant()])
        .mockResolvedValueOnce([preConsent]);
      db.householdPlugin.findMany.mockResolvedValue([makeUnit(), makeUnit({ id: 'hp-2', householdId: 'household-2' })]);

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(result.reconsentHouseholdUnits).toEqual([{ householdId: 'household-2', outstanding: ['calendar:read'] }]);
      expect(householdReconsentEvents()).toEqual([
        expect.objectContaining({ subjectId: 'hp-2', outstandingPermissionSlugs: ['calendar:read'] }),
      ]);
      expect(db.householdPlugin.updateMany).not.toHaveBeenCalled();
    });

    it('a disabled unit is not announced; its standing is read when it switches on', async () => {
      const next = nextManifest({
        scope: 'household',
        permissions: {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'calendar:read',
              required: true,
              reason: { en: 'Schedules digests around events.' },
              consentScope: 'household' as const,
            },
          ],
        },
      });
      db.plugin.findUnique.mockResolvedValue(pendingPlugin(next));
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        {
          slug: 'calendar:read',
          ...UNIT_BOUND_RULES.Household,
          riskLevel: RiskLevel.Low,
        } as unknown as Permission,
      ]);
      // Call order: compare() → the server read inside the transaction; no
      // enabled unit, so the household grant read never runs.
      db.pluginGrant.findMany
        .mockResolvedValueOnce([makeGrant()]) // compare()
        .mockResolvedValueOnce([makeGrant()]); // the server read inside the transaction
      // The household switched the plugin off and consented to nothing. The
      // mock honours the `enabled` filter the way the database would, so the
      // assertion is on behaviour, not on the query's spelling alone.
      const switchedOff = makeUnit({ enabled: false });
      db.householdPlugin.findMany.mockImplementation(((args: { where?: { enabled?: boolean } }) =>
        Promise.resolve(
          [switchedOff].filter((unit) => args.where?.enabled === undefined || unit.enabled === args.where.enabled),
        )) as never);

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(db.householdPlugin.findMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1', enabled: true } });
      expect(result.reconsentHouseholdUnits).toEqual([]);
      expect(householdReconsentEvents()).toEqual([]);
      expect(db.householdPlugin.updateMany).not.toHaveBeenCalled();
    });

    /**
     * A unit owes what its consent standing reads under the next manifest
     * (#1153). An optional permission it holds no Granted decision on is off,
     * not owed, so only a unit whose Granted decision no longer covers the
     * risk is asked about it. A required permission is owed by every unit its
     * decisions do not cover (#1369).
     */
    describe('a unit with no consent decision on a permission whose risk rose (#1369)', () => {
      const calendarRisen = {
        slug: 'calendar:read',
        ...UNIT_BOUND_RULES.Household,
        riskLevel: RiskLevel.Medium,
      } as unknown as Permission;

      const lowDecision = makeGrant({
        id: 'grant-hh-1',
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
        permissionSlug: 'calendar:read',
        decidedRiskLevel: RiskLevel.Low,
      });

      /** Both manifests ask households for calendar:read; only the catalog risk moved. */
      const stageRisenCalendar = (required: boolean): void => {
        const permissions = {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'calendar:read',
              required,
              reason: { en: 'Schedules digests around events.' },
              consentScope: 'household' as const,
            },
          ],
        };
        const householdActive = buildPluginManifest({ scope: 'household', permissions });

        db.plugin.findUnique.mockResolvedValue(
          pendingPlugin(nextManifest({ scope: 'household', permissions }), {
            manifestJson: householdActive as unknown as Prisma.JsonValue,
          }),
        );
        db.permission.findMany.mockResolvedValue([feedbackRead, calendarRisen]);
        // Routed by the read's scope, as the database would answer it, so the
        // staged read and the approval see the same rows.
        routeGrantsByScope([makeGrant(), lowDecision]);
        db.householdPlugin.findMany.mockResolvedValue([
          makeUnit(),
          makeUnit({ id: 'hp-2', householdId: 'household-2' }),
        ]);
      };

      it('does not announce a household unit with no consent decision on an optional permission whose risk rose (#1369)', async () => {
        stageRisenCalendar(false);

        const description = await service.describePending('acme.demo-sink');
        const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

        expect(result.reconsentHouseholdUnits).toEqual([
          { householdId: 'household-1', outstanding: ['calendar:read'] },
        ]);
        expect(householdReconsentEvents()).toEqual([
          expect.objectContaining({ subjectId: 'hp-1', outstandingPermissionSlugs: ['calendar:read'] }),
        ]);
        // The household that owes nothing is told the update landed (#1153).
        expect(householdUpdatedEvents().map((event) => event.subjectId)).toEqual(['hp-2']);
        expect(description.unitCoverage.household).toEqual({ switchedOn: 2, covered: 1 });
      });

      it('still announces a unit with no decision on a required permission whose risk rose (#1369)', async () => {
        stageRisenCalendar(true);

        const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

        expect(result.reconsentHouseholdUnits).toEqual([
          { householdId: 'household-1', outstanding: ['calendar:read'] },
          { householdId: 'household-2', outstanding: ['calendar:read'] },
        ]);
        expect(householdUpdatedEvents()).toEqual([]);
      });
    });

    /**
     * Activation tells every switched-on household and user unit what the
     * update asks of it (#1153): `plugin.re_consent_requested` when it owes
     * something, `plugin.updated` when it owes nothing, never both. A
     * switched-off unit is told neither: it is asked the whole required set
     * when it switches on again (#1149).
     */
    describe('activation tells each switched-on unit whether it owes anything (#1153)', () => {
      const makeUserUnit = (overrides: Partial<UserPlugin> = {}): UserPlugin => ({
        id: 'up-1',
        userId: 'user-1',
        pluginId: 'plugin-1',
        enabled: true,
        config: {},
        createdAt: new Date(0),
        updatedAt: new Date(0),
        ...overrides,
      });

      const households = [
        makeUnit(),
        makeUnit({ id: 'hp-2', householdId: 'household-2' }),
        makeUnit({ id: 'hp-3', householdId: 'household-3', enabled: false }),
      ];
      const users = [makeUserUnit(), makeUserUnit({ id: 'up-2', userId: 'user-2', enabled: false })];

      /** What happened, in order: each emit's routing key, and the commit of the activation transaction. */
      let order: string[];

      beforeEach(() => {
        // The mocks honour the `enabled` filter the way the database would, so
        // a switched-off unit is left out by the read, not by the assertion.
        db.householdPlugin.findMany.mockImplementation(((args: { where?: { enabled?: boolean } }) =>
          Promise.resolve(
            households.filter((unit) => args.where?.enabled === undefined || unit.enabled === args.where.enabled),
          )) as never);
        db.userPlugin.findMany.mockImplementation(((args: { where?: { enabled?: boolean } }) =>
          Promise.resolve(
            users.filter((unit) => args.where?.enabled === undefined || unit.enabled === args.where.enabled),
          )) as never);

        order = [];
        db.$transaction.mockImplementation((async (callback: (tx: MockDatabaseService) => Promise<unknown>) => {
          const value = await callback(db);
          order.push('commit');

          return value;
        }) as never);
        emitter.emit.mockImplementation((name: string) => {
          order.push(name);

          return true;
        });
      });

      it('a patch release asks nothing, so every switched-on unit is told it was updated and none is asked to re-consent (#1153)', async () => {
        // Nothing escalates, so the update activates as it is staged.
        await writeManifest(nextManifest());

        const result = await service.stage(input());

        expect(result.activated).toBe(true);
        expect(householdReconsentEvents()).toEqual([]);
        expect(userReconsentEvents()).toEqual([]);
        expect(householdUpdatedEvents().map((event) => [event.subjectId, event.manifestVersion])).toEqual([
          ['hp-1', '1.3.0'],
          ['hp-2', '1.3.0'],
        ]);
        expect(userUpdatedEvents().map((event) => [event.subjectId, event.manifestVersion])).toEqual([
          ['up-1', '1.3.0'],
        ]);
        // Nothing on the unit enablement moved: the event carries one snapshot.
        expect(householdUpdatedEvents()[0].before).toEqual({
          id: 'hp-1',
          householdId: 'household-1',
          pluginId: 'plugin-1',
          enabled: true,
        });
        expect(householdUpdatedEvents()[0].after).toEqual(householdUpdatedEvents()[0].before);
        expect(userUpdatedEvents()[0].after).toEqual({
          id: 'up-1',
          userId: 'user-1',
          pluginId: 'plugin-1',
          enabled: true,
        });
        // A fixed number of reads under the plugin row's lock: each scope's
        // switched-on units once, and no unit decision at all, since the
        // manifest asks households and users for no permission.
        expect(db.householdPlugin.findMany).toHaveBeenCalledTimes(1);
        expect(db.householdPlugin.findMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1', enabled: true } });
        expect(db.userPlugin.findMany).toHaveBeenCalledTimes(1);
        expect(db.userPlugin.findMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1', enabled: true } });
        // compare() and the Server unit's decisions under the claim; no unit's.
        expect(db.pluginGrant.findMany).toHaveBeenCalledTimes(2);
        // Announced after the commit, never from inside the transaction.
        const committedAt = order.indexOf('commit');
        expect(committedAt).toBeGreaterThanOrEqual(0);
        expect(order.slice(0, committedAt)).toEqual([]);
      });

      it('a unit that owes is asked to re-consent and a unit that owes nothing is told it was updated, never both (#1153)', async () => {
        // v1.3.0 asks every household for calendar:read; household-2 granted
        // it on the staged manifest ahead of time. Users are asked nothing new.
        const next = nextManifest({
          scope: 'household',
          permissions: {
            ...activeManifest.permissions,
            checks: [
              ...activeManifest.permissions.checks,
              {
                slug: 'calendar:read',
                required: true,
                reason: { en: 'Schedules digests around events.' },
                consentScope: 'household' as const,
              },
            ],
          },
        });
        db.plugin.findUnique.mockResolvedValue(pendingPlugin(next));
        db.permission.findMany.mockResolvedValue([
          feedbackRead,
          {
            slug: 'calendar:read',
            ...UNIT_BOUND_RULES.Household,
            riskLevel: RiskLevel.Medium,
          } as unknown as Permission,
        ]);
        routeGrantsByScope([
          makeGrant(),
          makeGrant({
            id: 'grant-2',
            permissionSlug: 'plugin|acme.demo-sink|manage:digest',
            decidedRiskLevel: RiskLevel.Low,
          }),
          makeGrant({
            id: 'grant-pre',
            scopeType: PluginGrantScope.Household,
            scopeId: 'household-2',
            permissionSlug: 'calendar:read',
            decidedRiskLevel: RiskLevel.Medium,
          }),
        ]);

        const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

        expect(householdReconsentEvents().map((event) => [event.subjectId, event.outstandingPermissionSlugs])).toEqual([
          ['hp-1', ['calendar:read']],
        ]);
        expect(householdUpdatedEvents().map((event) => event.subjectId)).toEqual(['hp-2']);
        expect(userUpdatedEvents().map((event) => event.subjectId)).toEqual(['up-1']);
        expect(userReconsentEvents()).toEqual([]);

        // Every switched-on unit hears exactly once; the switched-off ones never.
        const told = [...householdReconsentEvents(), ...householdUpdatedEvents()].map((event) => event.subjectId);
        expect(told.sort()).toEqual(['hp-1', 'hp-2']);
        expect([...userReconsentEvents(), ...userUpdatedEvents()].map((event) => event.subjectId)).toEqual(['up-1']);

        // The approval's result still names only the units that owe.
        expect(result.reconsentHouseholdUnits).toEqual([
          { householdId: 'household-1', outstanding: ['calendar:read'] },
        ]);
        expect(result.reconsentUserUnits).toEqual([]);
        // compare(), the Server unit's decisions under the claim, and one
        // grouped household read; users are asked nothing, so none of theirs.
        expect(db.pluginGrant.findMany).toHaveBeenCalledTimes(3);
        expect(db.userPlugin.findMany).toHaveBeenCalledTimes(1);
        expect(order.slice(0, order.indexOf('commit'))).toEqual([]);
      });

      /**
       * What a unit owes is its consent standing under the activated manifest,
       * not only what this update changed (#1153). A household that never
       * answered a permission an earlier update required is still review
       * pending after a patch release that asks nothing new, so it is asked
       * again rather than told the update asks it nothing.
       */
      describe('a unit still owing a permission an earlier update required (#1153)', () => {
        const calendarRequired = {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'calendar:read',
              required: true,
              reason: { en: 'Schedules digests around events.' },
              consentScope: 'household' as const,
            },
          ],
        };

        beforeEach(() => {
          // Both manifests already require calendar:read of households at the
          // same risk, so the update itself asks no household anything new.
          const householdActive = buildPluginManifest({ scope: 'household', permissions: calendarRequired });
          db.plugin.findUnique.mockResolvedValue(
            pendingPlugin(nextManifest({ scope: 'household', permissions: calendarRequired }), {
              manifestJson: householdActive as unknown as Prisma.JsonValue,
            }),
          );
          db.permission.findMany.mockResolvedValue([
            feedbackRead,
            {
              slug: 'calendar:read',
              ...UNIT_BOUND_RULES.Household,
              riskLevel: RiskLevel.Medium,
            } as unknown as Permission,
          ]);
          // household-1 consented to calendar:read when it was asked;
          // household-2 never answered.
          routeGrantsByScope([
            makeGrant(),
            makeGrant({
              id: 'grant-2',
              permissionSlug: 'plugin|acme.demo-sink|manage:digest',
              decidedRiskLevel: RiskLevel.Low,
            }),
            makeGrant({
              id: 'grant-hh-1',
              scopeType: PluginGrantScope.Household,
              scopeId: 'household-1',
              permissionSlug: 'calendar:read',
              decidedRiskLevel: RiskLevel.Medium,
            }),
          ]);
        });

        it('asks the unit with no covering decision to re-consent, naming the permission, and sends it no updated event (#1153)', async () => {
          const result = await service.approve({
            slug: 'acme.demo-sink',
            approverId: 'admin-1',
            stagingId: 'staging-a',
          });

          // The update's own comparison names nothing for households.
          expect(result.comparison.householdReconsentSlugs).toEqual([]);
          expect(
            householdReconsentEvents().map((event) => [event.subjectId, event.outstandingPermissionSlugs]),
          ).toEqual([['hp-2', ['calendar:read']]]);
          expect(result.reconsentHouseholdUnits).toEqual([
            { householdId: 'household-2', outstanding: ['calendar:read'] },
          ]);
          expect(householdUpdatedEvents().map((event) => event.subjectId)).not.toContain('hp-2');
        });

        it('still tells a unit covered on every required permission that it was updated (#1153)', async () => {
          await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

          expect(householdUpdatedEvents().map((event) => event.subjectId)).toEqual(['hp-1']);
          expect(householdReconsentEvents().map((event) => event.subjectId)).not.toContain('hp-1');
        });

        it('the staged-update read counts the unit with no covering decision as owing (#1153, #1336)', async () => {
          const description = await service.describePending('acme.demo-sink');

          expect(description.unitCoverage.household).toEqual({ switchedOn: 2, covered: 1 });
        });
      });

      it('asks again about an optional permission whose consent an earlier rise left stale, on a release that changes nothing about it (#1153, #1369)', async () => {
        // Both manifests ask households for calendar:read as optional. Its
        // risk rose to Medium before this release; household-1 consented at
        // Low and never answered again, household-2 never chose it.
        const calendarOptional = {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'calendar:read',
              required: false,
              reason: { en: 'Schedules digests around events.' },
              consentScope: 'household' as const,
            },
          ],
        };
        const householdActive = buildPluginManifest({ scope: 'household', permissions: calendarOptional });
        db.plugin.findUnique.mockResolvedValue(
          pendingPlugin(nextManifest({ scope: 'household', permissions: calendarOptional }), {
            manifestJson: householdActive as unknown as Prisma.JsonValue,
          }),
        );
        db.permission.findMany.mockResolvedValue([
          feedbackRead,
          {
            slug: 'calendar:read',
            ...UNIT_BOUND_RULES.Household,
            riskLevel: RiskLevel.Medium,
          } as unknown as Permission,
        ]);
        routeGrantsByScope([
          makeGrant(),
          makeGrant({
            id: 'grant-2',
            permissionSlug: 'plugin|acme.demo-sink|manage:digest',
            decidedRiskLevel: RiskLevel.Low,
          }),
          makeGrant({
            id: 'grant-hh-1',
            scopeType: PluginGrantScope.Household,
            scopeId: 'household-1',
            permissionSlug: 'calendar:read',
            decidedRiskLevel: RiskLevel.Low,
          }),
        ]);

        const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

        expect(householdReconsentEvents().map((event) => [event.subjectId, event.outstandingPermissionSlugs])).toEqual([
          ['hp-1', ['calendar:read']],
        ]);
        expect(result.reconsentHouseholdUnits).toEqual([
          { householdId: 'household-1', outstanding: ['calendar:read'] },
        ]);
        // The stale unit is not told it was updated; the one that never chose
        // the optional permission owes nothing and is.
        expect(householdUpdatedEvents().map((event) => event.subjectId)).toEqual(['hp-2']);
      });
    });
  });

  /**
   * The household pass's exact user-scope mirror (#225): same batched
   * candidate shape against `UserPlugin`, driven by the user-scope checks of
   * the next manifest (#1153).
   * Household coverage above owns the full matrix; these assert the mirrored
   * wiring plus the two behaviors unique to the scope — user escalations never
   * server-gate, and rowless users are untouched by construction.
   */
  describe('user-scope re-consent (#225, #1149)', () => {
    const makeUserUnit = (overrides: Partial<UserPlugin> = {}): UserPlugin => ({
      id: 'up-1',
      userId: 'user-1',
      pluginId: 'plugin-1',
      enabled: true,
      config: {},
      createdAt: new Date(0),
      updatedAt: new Date(0),
      ...overrides,
    });

    // A required user check on the (server-scope) fixture is legal under
    // Narrowed by #225 — UserPlugin is the per-user enable surface
    // at any plugin scope.
    const nextWithUserCheck = (): PluginManifest =>
      nextManifest({
        permissions: {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'read:user_digest',
              required: true,
              reason: { en: 'Reads the digest each member curated for themselves.' },
              consentScope: 'user' as const,
            },
          ],
        },
      });

    beforeEach(() => {
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        {
          slug: 'read:user_digest',
          ...UNIT_BOUND_RULES.User,
          riskLevel: RiskLevel.Low,
        } as unknown as Permission,
      ]);
    });

    it('a new required user check does NOT server-gate: the update activates in place and announces re-consent to uncovered user units', async () => {
      db.userPlugin.findMany.mockResolvedValue([makeUserUnit()]);
      // stage(): compare() → immediate activation, which reads the Server
      // unit's decisions under its claim → activate() reads user grants.
      db.pluginGrant.findMany
        .mockResolvedValueOnce([
          makeGrant(),
          makeGrant({
            id: 'grant-2',
            permissionSlug: 'plugin|acme.demo-sink|manage:digest',
            decidedRiskLevel: RiskLevel.Low,
          }),
        ]) // compare()
        .mockResolvedValueOnce([makeGrant()]) // activate() – the Server unit's decisions, under the claim
        .mockResolvedValueOnce([]); // activate() – user grants for the unit
      await writeManifest(nextWithUserCheck());

      const result = await service.stage(input());

      expect(result.activated).toBe(true);
      expect(result.comparison.serverGating).toBe(false);
      expect(result.comparison.userReconsentSlugs).toEqual(['read:user_digest']);
      expect(db.userPlugin.findMany).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1', enabled: true },
      });
      expect(db.pluginGrant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            scopeType: PluginGrantScope.User,
            scopeId: { in: ['user-1'] },
            status: PluginGrantStatus.Granted,
          }),
        }),
      );
      expect(db.userPlugin.updateMany).not.toHaveBeenCalled();
      expect(db.householdPlugin.updateMany).not.toHaveBeenCalled();
      const announced = userReconsentEvents();
      expect(announced).toHaveLength(1);
      expect(announced[0]).toMatchObject({
        outstandingPermissionSlugs: ['read:user_digest'],
        manifestVersion: '1.3.0',
        subjectId: 'up-1',
        after: { id: 'up-1', userId: 'user-1', pluginId: 'plugin-1', enabled: true },
      });
      expect(announced[0].after).not.toHaveProperty('suspendedForConsent');
      expect(householdReconsentEvents()).toEqual([]);
    });

    it('approve reports the user units that owe re-consent, matching the events (#321, #1149)', async () => {
      const next = nextWithUserCheck();
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          pendingVersion: next.version,
          pendingManifestJson: next as unknown as Prisma.JsonValue,
          pendingSha256: 'f'.repeat(64),
          pendingSince: new Date('2026-07-29T00:00:00Z'),
          pendingStagingId: 'staging-a',
        }),
      );
      db.userPlugin.findMany.mockResolvedValue([makeUserUnit(), makeUserUnit({ id: 'up-2', userId: 'user-2' })]);
      // compare() → the server read inside the transaction → user grants: user-2
      // already granted the new check (pre-consent), user-1 did not.
      db.pluginGrant.findMany
        .mockResolvedValueOnce([makeGrant()])
        .mockResolvedValueOnce([makeGrant()])
        .mockResolvedValueOnce([
          makeGrant({
            id: 'grant-u2',
            scopeType: PluginGrantScope.User,
            scopeId: 'user-2',
            permissionSlug: 'read:user_digest',
            decidedRiskLevel: RiskLevel.Low,
          }),
        ]);

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(result.reconsentUserUnits).toEqual([{ userId: 'user-1', outstanding: ['read:user_digest'] }]);
      expect(result.reconsentHouseholdUnits).toEqual([]);
      expect(
        userReconsentEvents().map((event) => ({
          userId: event.before.userId,
          outstanding: event.outstandingPermissionSlugs,
        })),
      ).toEqual(result.reconsentUserUnits);
      expect(db.userPlugin.updateMany).not.toHaveBeenCalled();
    });

    it('does not announce re-consent to a unit whose Granted row still covers the current risk — and rowless users never enter the pass', async () => {
      db.userPlugin.findMany.mockResolvedValue([makeUserUnit()]);
      db.pluginGrant.findMany
        .mockResolvedValueOnce([
          makeGrant(),
          makeGrant({
            id: 'grant-2',
            permissionSlug: 'plugin|acme.demo-sink|manage:digest',
            decidedRiskLevel: RiskLevel.Low,
          }),
        ]) // compare()
        .mockResolvedValueOnce([makeGrant()]) // activate() – the Server unit's decisions, under the claim
        .mockResolvedValueOnce([
          makeGrant({
            id: 'grant-u1',
            scopeType: PluginGrantScope.User,
            scopeId: 'user-1',
            permissionSlug: 'read:user_digest',
            decidedRiskLevel: RiskLevel.Low,
          }),
        ]); // activate() – user grants for the unit
      await writeManifest(nextWithUserCheck());

      await service.stage(input());

      // The unit query is the whole universe: users with no UserPlugin row
      // never appear, so nothing rowless can be announced by construction.
      expect(db.userPlugin.updateMany).not.toHaveBeenCalled();
      expect(userReconsentEvents()).toEqual([]);
    });

    it('announces re-consent to a unit holding a STALE Granted row — presence is not consent at the new risk', async () => {
      // Active AND next both request the user check; only the catalog risk
      // moved (Low → High) above the risk the user consented under.
      const shared = nextWithUserCheck();
      const activeWithUserCheck = buildPluginManifest({ permissions: { ...shared.permissions } });
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({ manifestJson: activeWithUserCheck as unknown as Prisma.JsonValue }),
      );
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        {
          slug: 'read:user_digest',
          ...UNIT_BOUND_RULES.User,
          riskLevel: RiskLevel.High,
        } as unknown as Permission,
      ]);
      const staleUserGrant = makeGrant({
        id: 'grant-u1',
        scopeType: PluginGrantScope.User,
        scopeId: 'user-1',
        permissionSlug: 'read:user_digest',
        decidedRiskLevel: RiskLevel.Low,
      });
      db.pluginGrant.findMany
        .mockResolvedValueOnce([makeGrant(), staleUserGrant]) // compare()
        .mockResolvedValueOnce([makeGrant()]) // activate() – the Server unit's decisions, under the claim
        .mockResolvedValueOnce([staleUserGrant]); // activate() – user grants
      db.userPlugin.findMany.mockResolvedValue([makeUserUnit()]);
      await writeManifest(shared);

      const result = await service.stage(input());

      expect(result.comparison.userReconsentSlugs).toEqual(['read:user_digest']);
      expect(db.userPlugin.updateMany).not.toHaveBeenCalled();
      expect(userReconsentEvents()).toEqual([
        expect.objectContaining({ subjectId: 'up-1', outstandingPermissionSlugs: ['read:user_digest'] }),
      ]);
    });

    it('does not announce a user with no consent decision on an optional permission whose risk rose (#1369)', async () => {
      // Both manifests request the user check as optional; only the catalog
      // risk moved. user-1 holds the Granted decision at Low, user-2 none.
      const permissions = {
        ...activeManifest.permissions,
        checks: [
          ...activeManifest.permissions.checks,
          {
            slug: 'read:user_digest',
            required: false,
            reason: { en: 'Reads the digest each member curated for themselves.' },
            consentScope: 'user' as const,
          },
        ],
      };
      const activeWithUserCheck = buildPluginManifest({ permissions });
      const next = nextManifest({ permissions });
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          manifestJson: activeWithUserCheck as unknown as Prisma.JsonValue,
          pendingVersion: next.version,
          pendingManifestJson: next as unknown as Prisma.JsonValue,
          pendingSha256: 'f'.repeat(64),
          pendingSince: new Date('2026-07-29T00:00:00Z'),
          pendingStagingId: 'staging-a',
        }),
      );
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        { slug: 'read:user_digest', ...UNIT_BOUND_RULES.User, riskLevel: RiskLevel.High } as unknown as Permission,
      ]);
      const lowDecision = makeGrant({
        id: 'grant-u1',
        scopeType: PluginGrantScope.User,
        scopeId: 'user-1',
        permissionSlug: 'read:user_digest',
        decidedRiskLevel: RiskLevel.Low,
      });
      routeGrantsByScope([makeGrant(), lowDecision]);
      db.userPlugin.findMany.mockResolvedValue([makeUserUnit(), makeUserUnit({ id: 'up-2', userId: 'user-2' })]);

      const description = await service.describePending('acme.demo-sink');
      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

      expect(result.reconsentUserUnits).toEqual([{ userId: 'user-1', outstanding: ['read:user_digest'] }]);
      expect(userReconsentEvents()).toEqual([
        expect.objectContaining({ subjectId: 'up-1', outstandingPermissionSlugs: ['read:user_digest'] }),
      ]);
      expect(description.unitCoverage.user).toEqual({ switchedOn: 2, covered: 1 });
    });
  });

  /**
   * Staging and activation tell the people of each switched-on consent unit
   * what the update asks of it, through the batched notifier, after the commit
   * (#1645). The notifier is stubbed here; its own spec covers who it writes to.
   */
  describe('consent notifications (#1645)', () => {
    const makeUserUnit = (overrides: Partial<UserPlugin> = {}): UserPlugin => ({
      id: 'up-1',
      userId: 'user-1',
      pluginId: 'plugin-1',
      enabled: true,
      config: {},
      createdAt: new Date(0),
      updatedAt: new Date(0),
      ...overrides,
    });

    const households = [
      makeUnit(),
      makeUnit({ id: 'hp-2', householdId: 'household-2' }),
      makeUnit({ id: 'hp-3', householdId: 'household-3', enabled: false }),
    ];
    const users = [
      makeUserUnit(),
      makeUserUnit({ id: 'up-2', userId: 'user-2', enabled: false }),
      makeUserUnit({ id: 'up-3', userId: 'user-3' }),
    ];

    /**
     * v1.3.0 asks every household for calendar:read and every user for
     * read:user_digest, both required. The display name lists German first,
     * so a name not resolved in the server's default locale would show.
     */
    const consentManifest = (overrides: Parameters<typeof buildPluginManifest>[0] = {}): PluginManifest =>
      nextManifest({
        scope: 'household',
        displayName: { de: 'Digest-Versender', en: 'Digest Sender' },
        permissions: {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'calendar:read',
              required: true,
              reason: { en: 'Schedules digests around events.' },
              consentScope: 'household' as const,
            },
            {
              slug: 'read:user_digest',
              required: true,
              reason: { en: 'Reads the digest each member curated for themselves.' },
              consentScope: 'user' as const,
            },
          ],
        },
        ...overrides,
      });

    /** A core-model write server-gates, so staging this manifest waits for approval. */
    const gatedConsentManifest = (): PluginManifest =>
      consentManifest({ storage: { ...activeManifest.storage, writesCore: ['GameNight'] } });

    /** The plugin row with `next` staged, as `approve()` and the staged-update read load it. */
    const stagedPlugin = (next: PluginManifest): Plugin =>
      makePlugin({
        pendingVersion: next.version,
        pendingManifestJson: next as unknown as Prisma.JsonValue,
        pendingSha256: 'f'.repeat(64),
        pendingSince: new Date('2026-07-29T00:00:00Z'),
        pendingStagingId: 'staging-a',
      });

    const ref = { pluginSlug: 'acme.demo-sink', pluginName: 'Digest Sender', version: '1.3.0' };

    /** The notifier is called without being awaited, so its calls land after the caller resolves. */
    const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

    beforeEach(() => {
      // The mocks honour the `enabled` filter the way the database would, so
      // a switched-off unit is left out by the read, not by the assertion.
      db.householdPlugin.findMany.mockImplementation(((args: { where?: { enabled?: boolean } }) =>
        Promise.resolve(
          households.filter((unit) => args.where?.enabled === undefined || unit.enabled === args.where.enabled),
        )) as never);
      db.userPlugin.findMany.mockImplementation(((args: { where?: { enabled?: boolean } }) =>
        Promise.resolve(
          users.filter((unit) => args.where?.enabled === undefined || unit.enabled === args.where.enabled),
        )) as never);
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        { slug: 'calendar:read', ...UNIT_BOUND_RULES.Household, riskLevel: RiskLevel.Medium } as unknown as Permission,
        { slug: 'read:user_digest', ...UNIT_BOUND_RULES.User, riskLevel: RiskLevel.Low } as unknown as Permission,
      ]);
      // household-2 and user-3 consented ahead of time at covering risks;
      // household-1 and user-1 never answered.
      routeGrantsByScope([
        makeGrant(),
        makeGrant({
          id: 'grant-2',
          permissionSlug: 'plugin|acme.demo-sink|manage:digest',
          decidedRiskLevel: RiskLevel.Low,
        }),
        makeGrant({
          id: 'grant-hh-2',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-2',
          permissionSlug: 'calendar:read',
          decidedRiskLevel: RiskLevel.Medium,
        }),
        makeGrant({
          id: 'grant-u-3',
          scopeType: PluginGrantScope.User,
          scopeId: 'user-3',
          permissionSlug: 'read:user_digest',
          decidedRiskLevel: RiskLevel.Low,
        }),
      ]);
    });

    it('a staged update tells the units that would owe re-consent, by the rule the staged-update count uses (#1645)', async () => {
      await writeManifest(gatedConsentManifest());

      const result = await service.stage(input());
      await settle();

      expect(result.activated).toBe(false);
      expect(consentNotifier.notifyStaged).toHaveBeenCalledTimes(1);
      expect(consentNotifier.notifyStaged).toHaveBeenCalledWith(ref, {
        household: [{ householdId: 'household-1', permissionSlugs: ['calendar:read'] }],
        user: [{ userId: 'user-1', permissionSlugs: ['read:user_digest'] }],
      });
      expect(consentNotifier.notifyActivated).not.toHaveBeenCalled();

      // The approval surface's count reads the same units as owing, so the
      // people told and the count shown to the server admin cannot disagree.
      db.plugin.findUnique.mockResolvedValue(stagedPlugin(gatedConsentManifest()));
      const description = await service.describePending('acme.demo-sink');
      expect(description.unitCoverage).toEqual({
        household: { switchedOn: 2, covered: 1 },
        user: { switchedOn: 2, covered: 1 },
      });
    });

    it('an update that activates at once tells no unit it was staged (#1645)', async () => {
      // Nothing escalates, so the update activates as it is staged.
      await writeManifest(nextManifest());

      const result = await service.stage(input());
      await settle();

      expect(result.activated).toBe(true);
      expect(consentNotifier.notifyStaged).not.toHaveBeenCalled();
      expect(consentNotifier.notifyActivated).toHaveBeenCalledTimes(1);
    });

    it('activation tells owing units review is pending and settled units the update landed (#1645)', async () => {
      db.plugin.findUnique.mockResolvedValue(stagedPlugin(consentManifest()));

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });
      await settle();

      expect(consentNotifier.notifyActivated).toHaveBeenCalledTimes(1);
      expect(consentNotifier.notifyActivated).toHaveBeenCalledWith(
        ref,
        {
          household: [{ householdId: 'household-1', permissionSlugs: ['calendar:read'] }],
          user: [{ userId: 'user-1', permissionSlugs: ['read:user_digest'] }],
        },
        { householdIds: ['household-2'], userIds: ['user-3'] },
      );
      // The same units the approval reports and the per-unit events announce.
      expect(result.reconsentHouseholdUnits).toEqual([{ householdId: 'household-1', outstanding: ['calendar:read'] }]);
      expect(result.reconsentUserUnits).toEqual([{ userId: 'user-1', outstanding: ['read:user_digest'] }]);
      expect(householdUpdatedEvents().map((event) => event.subjectId)).toEqual(['hp-2']);
      expect(userUpdatedEvents().map((event) => event.subjectId)).toEqual(['up-3']);
      expect(consentNotifier.notifyStaged).not.toHaveBeenCalled();
    });

    it('activation stands when the notifications write fails, and the failure is logged (#1645)', async () => {
      // A real notifier over this spec's database mock, whose writes fail.
      // The activation has committed by then, so approve() resolves, and the
      // notifier logs each failed write rather than rejecting into it.
      const createMany = jest.fn().mockRejectedValue(new Error('notifications write refused'));
      service = buildService(new PluginConsentNotifier(db as never, { createMany } as unknown as NotificationsService));
      db.householdMember.findMany.mockResolvedValue([
        { userId: 'owner-1', householdId: 'household-1', household: { name: 'Home' } },
        { userId: 'owner-2', householdId: 'household-2', household: { name: 'Club' } },
      ] as never);
      db.plugin.findUnique.mockResolvedValue(stagedPlugin(consentManifest()));
      jest.mocked(Logger.prototype.error).mockClear();

      const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });
      await settle();

      expect(result.reconsentHouseholdUnits).toEqual([{ householdId: 'household-1', outstanding: ['calendar:read'] }]);
      // Review pending first, then update activated: each write fails on its own.
      expect(createMany).toHaveBeenCalledTimes(2);
      expect(Logger.prototype.error).toHaveBeenCalledTimes(2);
      expect(Logger.prototype.error).toHaveBeenCalledWith(
        expect.stringMatching(/review-pending.*acme.demo-sink.*notifications write refused/),
        expect.stringContaining('Error: notifications write refused'),
      );
      expect(Logger.prototype.error).toHaveBeenCalledWith(
        expect.stringMatching(/update-activated.*acme.demo-sink.*notifications write refused/),
        expect.stringContaining('Error: notifications write refused'),
      );
    });

    it('a failure to work out who to tell at staging still stages the update (#1645)', async () => {
      // The staged path reads unit enablements only after the commit, for
      // the notification; the staging must not depend on that read.
      db.householdPlugin.findMany.mockRejectedValue(new Error('connection reset'));
      await writeManifest(gatedConsentManifest());

      const result = await service.stage(input());
      await settle();

      expect(result.activated).toBe(false);
      expect(db.plugin.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ pendingVersion: '1.3.0' }) }),
      );
      expect(consentNotifier.notifyStaged).not.toHaveBeenCalled();
      // nestjs-pino drops an Error argument, so the message and stack go as text.
      expect(Logger.prototype.error).toHaveBeenCalledWith(
        expect.stringContaining('connection reset'),
        expect.stringContaining('Error: connection reset'),
      );
    });

    it('a failure at staging that is not an Error is logged once, and the staging stands (#1645)', async () => {
      // A null-prototype value has no toString, so String() on it throws. The
      // call is not awaited, so a catch that throws would be a rejection with
      // no handler. Its fields still reach the line (#1426).
      db.householdPlugin.findMany.mockRejectedValue(Object.assign(Object.create(null), { code: 'ECONNRESET' }));
      await writeManifest(gatedConsentManifest());
      jest.mocked(Logger.prototype.error).mockClear();

      const result = await service.stage(input());
      await settle();

      expect(result.activated).toBe(false);
      expect(consentNotifier.notifyStaged).not.toHaveBeenCalled();
      expect(Logger.prototype.error).toHaveBeenCalledTimes(1);
      expect(Logger.prototype.error).toHaveBeenCalledWith(
        "Failed to work out which consent units to tell that acme.demo-sink 1.3.0 is staged: [Object: null prototype] { code: 'ECONNRESET' }",
      );
    });
  });

  describe('reject()', () => {
    const staged = (overrides: Partial<Plugin> = {}): Plugin =>
      makePlugin({
        pendingVersion: '1.3.0',
        pendingSha256: 'f'.repeat(64),
        pendingSince: new Date('2026-08-10T09:00:00Z'),
        pendingStagingId: 'staging-a',
        ...overrides,
      });
    const rejectedEvents = (): PluginUpdateRejectedEvent[] =>
      (emitter.emit.mock.calls as [string, unknown][])
        .map(([, event]) => event)
        .filter((event): event is PluginUpdateRejectedEvent => event instanceof PluginUpdateRejectedEvent);

    beforeEach(() => {
      // No household or user has pre-consented, unless a case says so.
      db.pluginGrant.findMany.mockResolvedValue([]);
    });

    it('rejection deletes the consent decisions whose act names the rejected staging, and no others (#1152)', async () => {
      // One household and one user accepted the staged update's new
      // permissions ahead of time, each in a staged review that recorded this
      // staging.
      db.plugin.findUnique.mockResolvedValue(staged());
      db.pluginConsentAct.findMany.mockResolvedValue([{ id: 'act-hh' }, { id: 'act-user' }] as never);
      const householdPreConsent = makeGrant({
        id: 'grant-hh',
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
        permissionSlug: 'events:read',
        actId: 'act-hh',
      });
      const userPreConsent = makeGrant({
        id: 'grant-user',
        scopeType: PluginGrantScope.User,
        scopeId: 'user-1',
        permissionSlug: 'notes:read',
        actId: 'act-user',
      });
      db.pluginGrant.findMany.mockResolvedValue([householdPreConsent, userPreConsent]);

      await service.reject({ slug: 'acme.demo-sink', rejectorId: 'admin-1', stagingId: 'staging-a' });

      // The acts that answered this staging, by the id the rejection was sent
      // with, then exactly the decisions those acts wrote: a decision given
      // under the active manifest names another act, whatever its permission.
      expect(db.pluginConsentAct.findMany).toHaveBeenCalledWith({
        where: {
          pluginId: 'plugin-1',
          stagingId: 'staging-a',
          scopeType: { in: [PluginGrantScope.Household, PluginGrantScope.User] },
        },
        select: { id: true },
      });
      // Read in a fixed order, by consent unit and then permission, so the
      // rejection's list does not depend on how the database returns rows
      // (#1153).
      expect(db.pluginGrant.findMany).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1', actId: { in: ['act-hh', 'act-user'] } },
        orderBy: [{ scopeType: 'asc' }, { scopeId: 'asc' }, { permissionSlug: 'asc' }],
      });
      expect(db.pluginGrant.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['grant-hh', 'grant-user'] } } });
      // The clear claims the plugin row before the acts and decisions are
      // read, so a staged review in flight is either read here or refused
      // afterwards.
      expect(db.plugin.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        db.pluginConsentAct.findMany.mock.invocationCallOrder[0] ?? 0,
      );
      expect(db.pluginConsentAct.findMany.mock.invocationCallOrder[0]).toBeLessThan(
        db.pluginGrant.findMany.mock.invocationCallOrder[0] ?? 0,
      );
      expect(db.pluginGrant.findMany.mock.invocationCallOrder[0]).toBeLessThan(
        db.pluginGrant.deleteMany.mock.invocationCallOrder[0] ?? 0,
      );
      // The rejection's one lifecycle event lists what went, by consent unit
      // and with the act that gave each (#1153). The row is gone, so this list
      // is its only record, and the rejection is the one event emitted.
      expect(emitter.emit).toHaveBeenCalledTimes(1);
      expect(rejectedEvents()).toHaveLength(1);
      expect(rejectedEvents()[0].deletedPreConsents).toEqual([
        {
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
          permissionSlug: 'events:read',
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Medium,
          actId: 'act-hh',
        },
        {
          scopeType: PluginGrantScope.User,
          scopeId: 'user-1',
          permissionSlug: 'notes:read',
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Medium,
          actId: 'act-user',
        },
      ]);
    });

    it('reject deletes nothing and lists no pre-consent when nobody pre-consented (#1150, #1153)', async () => {
      db.plugin.findUnique.mockResolvedValue(staged());

      await service.reject({ slug: 'acme.demo-sink', rejectorId: 'admin-1', stagingId: 'staging-a' });

      // No staged review names the staging, so no decision is read either (#1152).
      expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
      expect(db.pluginGrant.deleteMany).not.toHaveBeenCalled();
      // One event and nothing else: the rejection, with an empty list.
      expect(emitter.emit).toHaveBeenCalledTimes(1);
      expect(rejectedEvents()).toHaveLength(1);
      expect(rejectedEvents()[0].deletedPreConsents).toEqual([]);
    });

    it('rejection over an unreadable active manifest still deletes the pre-consents given to the staging (#1152)', async () => {
      // The acts say which decisions answered the staging, so no manifest is
      // read to tell a pre-consent from a decision in force: an active
      // manifest that no longer validates blocks nothing.
      db.plugin.findUnique.mockResolvedValue(staged({ manifestJson: { slug: 'acme.demo-sink' } as Prisma.JsonValue }));
      db.pluginConsentAct.findMany.mockResolvedValue([{ id: 'act-hh' }] as never);
      db.pluginGrant.findMany.mockResolvedValue([
        makeGrant({
          id: 'grant-hh',
          scopeType: PluginGrantScope.Household,
          scopeId: 'household-1',
          permissionSlug: 'events:read',
          actId: 'act-hh',
        }),
      ]);

      await service.reject({ slug: 'acme.demo-sink', rejectorId: 'admin-1', stagingId: 'staging-a' });

      expect(db.plugin.updateMany).toHaveBeenCalledTimes(1);
      expect(db.pluginGrant.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['grant-hh'] } } });
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdateRejectedEvent.eventName,
        expect.any(PluginUpdateRejectedEvent),
      );
      expect(rejectedEvents()[0].deletedPreConsents).toEqual([
        expect.objectContaining({ scopeId: 'household-1', permissionSlug: 'events:read', actId: 'act-hh' }),
      ]);
    });

    it('reject clears only the staging it loaded, by its staging id (#357)', async () => {
      // The staging id joins the version in the predicate: a rejected
      // version can be re-staged under the same number from the same bytes,
      // and this clear must never take a replacement staging with it.
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          pendingVersion: '1.3.0',
          pendingSha256: 'f'.repeat(64),
          pendingSince: new Date('2026-08-10T09:00:00Z'),
          pendingStagingId: 'staging-a',
        }),
      );

      await service.reject({ slug: 'acme.demo-sink', rejectorId: 'admin-1', stagingId: 'staging-a' });

      expect(db.plugin.updateMany).toHaveBeenCalledWith({
        where: { id: 'plugin-1', pendingVersion: '1.3.0', pendingStagingId: 'staging-a', uninstalledAt: null },
        data: {
          pendingVersion: null,
          pendingManifestJson: Prisma.DbNull,
          pendingSha256: null,
          pendingSince: null,
          pendingStagingId: null,
          pendingFromUrl: null,
          pendingRegistrySlug: null,
        },
      });
      expect(emitter.emit).toHaveBeenCalledWith(
        PluginUpdateRejectedEvent.eventName,
        expect.any(PluginUpdateRejectedEvent),
      );
    });

    it('refuses without a pending update', async () => {
      await expect(
        service.reject({ slug: 'acme.demo-sink', rejectorId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginUpdateNoPendingError);
    });

    it('reject refuses a staging id that is not the current staging, and writes nothing (#357)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({ pendingVersion: '1.3.0', pendingSha256: 'f'.repeat(64), pendingStagingId: 'staging-b' }),
      );

      const failure = await service
        .reject({ slug: 'acme.demo-sink', rejectorId: 'admin-1', stagingId: 'staging-a' })
        .catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateStagingReplacedError);
      expect(failure).toMatchObject({ slug: 'acme.demo-sink', stagingId: 'staging-a' });
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('reject answers a replaced staging when another one takes the slot between its check and its clear (#357)', async () => {
      db.plugin.findUnique
        .mockResolvedValueOnce(
          makePlugin({ pendingVersion: '1.3.0', pendingSha256: 'f'.repeat(64), pendingStagingId: 'staging-a' }),
        ) // the load
        .mockResolvedValue(
          makePlugin({ pendingVersion: '1.3.0', pendingSha256: 'f'.repeat(64), pendingStagingId: 'staging-b' }),
        ); // the guard's re-read
      db.plugin.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.reject({ slug: 'acme.demo-sink', rejectorId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginUpdateStagingReplacedError);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses — with no event — when the staged update it targeted resolved or was replaced mid-flight', async () => {
      // A reject racing an approve must not report "rejected" for an update
      // that in fact activated, and racing a replacement stage it must not
      // clear a version nobody decided on. The guarded write turns both
      // races into the typed no-pending refusal.
      db.plugin.findUnique
        .mockResolvedValueOnce(
          makePlugin({ pendingVersion: '1.3.0', pendingSha256: 'f'.repeat(64), pendingStagingId: 'staging-a' }),
        ) // the load
        .mockResolvedValue(makePlugin()); // the guard's re-read: still installed, pending gone
      db.plugin.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.reject({ slug: 'acme.demo-sink', rejectorId: 'admin-1', stagingId: 'staging-a' }),
      ).rejects.toThrow(PluginUpdateNoPendingError);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('answers the tombstone, not no-pending, when an uninstall won the race', async () => {
      const uninstalledAt = new Date('2026-08-16T12:00:00Z');
      db.plugin.findUnique
        .mockResolvedValueOnce(
          makePlugin({ pendingVersion: '1.3.0', pendingSha256: 'f'.repeat(64), pendingStagingId: 'staging-a' }),
        )
        .mockResolvedValue(makePlugin({ uninstalledAt }));
      db.plugin.updateMany.mockResolvedValue({ count: 0 });

      const failure = await service
        .reject({ slug: 'acme.demo-sink', rejectorId: 'admin-1', stagingId: 'staging-a' })
        .catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(PluginUpdateTombstonedError);
      expect(failure).toMatchObject({ uninstalledAt });
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  /**
   * What the server admin is shown before staging (#1096): the same changes
   * `stage()` acts on, read without writing, emitting, or checking authority.
   */
  describe('assess() (#1096)', () => {
    /** A version that server-gates, renames its declared permission and stops requesting `feedback:read`. */
    const gatingManifest = (overrides: Parameters<typeof buildPluginManifest>[0] = {}): PluginManifest =>
      nextManifest({
        storage: { ...activeManifest.storage, writesCore: ['GameNight'] },
        permissions: {
          declares: ['manage:archive'],
          checks: [
            {
              slug: 'manage:archive',
              required: true,
              reason: { en: 'Stores and manages the archive it owns.' },
              consentScope: 'server',
            },
          ],
        },
        ...overrides,
      });

    it("answers null for a slug no living plugin has, an uninstalled plugin's included", async () => {
      await writeManifest(nextManifest());
      db.plugin.findUnique.mockResolvedValueOnce(null);

      await expect(service.assess(directory())).resolves.toBeNull();

      db.plugin.findUnique.mockResolvedValueOnce(makePlugin({ uninstalledAt: new Date('2026-08-01T00:00:00Z') }));

      await expect(service.assess(directory())).resolves.toBeNull();
    });

    it('reports an update that would be activated at once', async () => {
      await writeManifest(nextManifest());

      const assessment = await service.assess(directory());

      expect(assessment).toMatchObject({ activeVersion: '1.2.0', refusal: null });
      expect(assessment?.changes).toMatchObject({
        activatesAtOnce: true,
        comparison: { escalations: [], serverGating: false },
        declares: { added: [], removed: [] },
        noLongerRequested: [],
        dataGatewayNameConflict: null,
      });
    });

    it('reports a server-gating update as waiting for approval, with what it escalates, adds, removes and stops requesting', async () => {
      await writeManifest(gatingManifest());

      const assessment = await service.assess(directory());

      expect(assessment).toMatchObject({ activeVersion: '1.2.0', refusal: null });
      expect(assessment?.changes?.activatesAtOnce).toBe(false);
      expect(assessment?.changes?.comparison.serverGating).toBe(true);
      expect(assessment?.changes?.comparison.escalations).toEqual(
        expect.arrayContaining([{ kind: 'writes-core-added', model: 'GameNight' }]),
      );
      expect(assessment?.changes?.declares).toEqual({
        added: ['plugin|acme.demo-sink|manage:archive'],
        removed: ['plugin|acme.demo-sink|manage:digest'],
      });
      expect(assessment?.changes?.noLongerRequested).toEqual(['feedback:read']);
    });

    it('reports the active version as a refusal, with nothing to compare', async () => {
      await writeManifest(buildPluginManifest());

      await expect(service.assess(directory())).resolves.toEqual({
        activeVersion: '1.2.0',
        refusal: 'active_version',
        changes: null,
      });
    });

    it('reports a staged update already waiting, and still says what this one would change', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ pendingVersion: '1.3.0', pendingSha256: 'f'.repeat(64) }));
      await writeManifest(gatingManifest({ version: '1.4.0' }));

      const assessment = await service.assess(directory());

      expect(assessment).toMatchObject({ activeVersion: '1.2.0', refusal: 'staged_update_waiting' });
      expect(assessment?.changes?.comparison.escalations).toEqual(
        expect.arrayContaining([{ kind: 'writes-core-added', model: 'GameNight' }]),
      );
    });

    // The assessment judges by version and by the staged slot, while staging
    // answers a repeat by checksum: the very artifact the plugin runs, or has
    // staged, is answered with 200 and the current record, not refused. These
    // two pin both sides, so neither is changed alone (#1096).
    it('reports the active version for the very artifact the plugin runs, which staging answers as already done (#1096)', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ installedSha256: sha('b') }));
      await writeManifest(buildPluginManifest());

      await expect(service.assess(directory())).resolves.toMatchObject({
        refusal: 'active_version',
        changes: null,
      });
    });

    it('reports a staged update waiting for the very artifact that is staged, which staging answers as already done (#1096)', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ pendingVersion: '1.3.0', pendingSha256: sha('b') }));
      await writeManifest(nextManifest());

      const assessment = await service.assess(directory());

      expect(assessment).toMatchObject({ refusal: 'staged_update_waiting' });
    });

    it('still answers when the active plugin manifest cannot be read (#1096)', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ manifestJson: { not: 'a manifest' } }));
      await writeManifest(nextManifest());

      await expect(service.assess(directory())).resolves.toEqual({
        activeVersion: '1.2.0',
        refusal: 'active_manifest_unreadable',
        changes: null,
      });
    });

    // Rejecting the staged update would not make this artifact stageable, so
    // the unreadable active manifest is the cause the server admin has to
    // deal with (#1096).
    it('names the unreadable active manifest even while a staged update waits, since rejecting that update would not help', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          manifestJson: { not: 'a manifest' },
          pendingVersion: '1.3.0',
          pendingSha256: 'f'.repeat(64),
        }),
      );
      await writeManifest(nextManifest({ version: '1.4.0' }));

      await expect(service.assess(directory())).resolves.toEqual({
        activeVersion: '1.2.0',
        refusal: 'active_manifest_unreadable',
        changes: null,
      });
    });

    // The assessment does not lean on its caller having screened the new
    // manifest: the categorical exclusions staging applies, it applies (#1096).
    it('refuses a new manifest that requests a forbidden permission, as staging does', async () => {
      const manifest = nextManifest();
      await writeManifest({
        ...manifest,
        permissions: { ...manifest.permissions, declares: [...manifest.permissions.declares, 'read:all'] },
      });

      await expect(service.assess(directory())).rejects.toBeInstanceOf(PluginUpdateForbiddenPermissionError);
    });

    // A plugin's ability denies play notes after every allow (#2011).
    it('refuses a new manifest that requests a permission on play notes (#2011)', async () => {
      const manifest = nextManifest();
      await writeManifest({
        ...manifest,
        permissions: {
          ...manifest.permissions,
          checks: [
            ...manifest.permissions.checks,
            { slug: 'read:play_note:people', required: false, reason: { en: 'Reads play notes.' } },
          ],
        },
      });
      const held = await db.permission.findMany();
      db.permission.findMany.mockResolvedValue([
        ...held,
        { slug: 'read:play_note:people', subject: 'PlayNote', riskLevel: RiskLevel.Low } as Permission,
      ]);

      await expect(service.assess(directory())).rejects.toMatchObject({
        constructor: PluginUpdateForbiddenPermissionError,
        permissionSlug: 'read:play_note:people',
      });
    });

    it('reports the DataGateway name a move into data-gateway would take when another row holds it', async () => {
      dataGatewayNameHeld();
      await writeManifest(nextManifest({ category: 'data-gateway' }));

      const assessment = await service.assess(directory());

      expect(assessment?.changes?.dataGatewayNameConflict).toBe('Demo Sink');
    });

    // Staging answers 409 here, so the assessment names it: what the server
    // admin is shown agrees with what staging does (#197, #1096).
    it("names a separate-process override the next category can't honour as the refusal (#197)", async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({ executionModeOverride: PluginExecutionMode.SeparateProcess, pendingVersion: '1.2.5' }),
      );
      await writeManifest(nextManifest());

      const assessment = await service.assess(directory());

      // Ahead of the staged update waiting, as staging checks the override first.
      expect(assessment).toMatchObject({ activeVersion: '1.2.0', refusal: 'execution_mode_override_unsupported' });
      expect(assessment?.changes).not.toBeNull();
    });

    // Staging refuses this case, so the assessment says so itself; a client
    // does not have to work the refusal out from the changes (#1096).
    it('names a taken DataGateway name as the refusal when the update would be activated at once', async () => {
      dataGatewayNameHeld();
      await writeManifest(nextManifest({ category: 'data-gateway' }));

      const assessment = await service.assess(directory());

      expect(assessment).toMatchObject({ activeVersion: '1.2.0', refusal: 'data_gateway_name_taken' });
      expect(assessment?.changes).toMatchObject({ activatesAtOnce: true, dataGatewayNameConflict: 'Demo Sink' });
    });

    // Staging stages it, since the name can be freed before the update
    // approval; the name is reported, not refused (#1096).
    it('reports a taken DataGateway name without refusing an update that waits for approval', async () => {
      dataGatewayNameHeld();
      await writeManifest(gatingManifest({ category: 'data-gateway' }));

      const assessment = await service.assess(directory());

      expect(assessment).toMatchObject({ activeVersion: '1.2.0', refusal: null });
      expect(assessment?.changes).toMatchObject({ activatesAtOnce: false, dataGatewayNameConflict: 'Demo Sink' });
    });

    // Staging refuses over the staged update before it looks at the name, so
    // the assessment names the same cause; the name still shows (#1096).
    it('a staged update already waiting is the refusal even under a taken DataGateway name', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ pendingVersion: '1.3.0', pendingSha256: 'f'.repeat(64) }));
      dataGatewayNameHeld();
      await writeManifest(nextManifest({ version: '1.4.0', category: 'data-gateway' }));

      const assessment = await service.assess(directory());

      expect(assessment).toMatchObject({ activeVersion: '1.2.0', refusal: 'staged_update_waiting' });
      expect(assessment?.changes).toMatchObject({ activatesAtOnce: true, dataGatewayNameConflict: 'Demo Sink' });
    });

    it('reports none when the plugin kept its own row', async () => {
      dataGatewayNameHeld({ ownRow: true });
      await writeManifest(nextManifest({ category: 'data-gateway' }));

      const assessment = await service.assess(directory());

      expect(assessment?.changes?.dataGatewayNameConflict).toBeNull();
    });

    it('reports none for an update that stays in data-gateway', async () => {
      db.plugin.findUnique.mockResolvedValue(makePlugin({ category: PluginCategory.DataGateway }));
      dataGatewayNameHeld();
      await writeManifest(nextManifest({ category: 'data-gateway' }));

      const assessment = await service.assess(directory());

      expect(assessment?.changes?.dataGatewayNameConflict).toBeNull();
      expect(db.dataGateway.findUnique).not.toHaveBeenCalled();
    });

    it('writes nothing and emits nothing', async () => {
      dataGatewayNameHeld();
      await writeManifest(gatingManifest({ category: 'data-gateway' }));

      await service.assess(directory());

      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(db.dataGateway.create).not.toHaveBeenCalled();
      expect(db.dataGateway.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
      // No consent act, so no authority; and no static analysis or directory
      // confirmation, which the artifact step and staging own.
      expect(authority.isServerAdmin).not.toHaveBeenCalled();
      expect(analyzer.analyze).not.toHaveBeenCalled();
      expect(directories.confirm).not.toHaveBeenCalled();
    });
  });

  // A repeated staging answers as the first did (ADR 0002), so the warnings
  // are worked out again from the stored manifest, never stored (#197).
  describe('stagingWarnings() (#197)', () => {
    it('re-derives the warnings staging answered, from the staged or the active manifest', () => {
      const asked = nextManifest({ category: 'data-gateway', executionMode: 'in-process' });
      const plugin = makePlugin({
        manifestJson: asked as unknown as Prisma.JsonValue,
        pendingVersion: '1.3.0',
        pendingManifestJson: asked as unknown as Prisma.JsonValue,
      });

      for (const manifest of ['pending', 'active'] as const) {
        expect(service.stagingWarnings(plugin, manifest)).toEqual([
          expect.objectContaining({ code: ManifestWarningCode.IN_PROCESS_REQUESTED, path: 'executionMode' }),
        ]);
      }
    });

    it('throws PluginUpdateManifestError, naming the stored manifest, when it no longer passes', () => {
      const plugin = makePlugin({
        pendingVersion: '1.3.0',
        pendingManifestJson: nextManifest({ executionMode: 'separate-process' }) as unknown as Prisma.JsonValue,
      });

      let failure: unknown;

      try {
        service.stagingWarnings(plugin, 'pending');
      } catch (err) {
        failure = err;
      }

      expect(failure).toBeInstanceOf(PluginUpdateManifestError);
      expect(failure).toMatchObject({ source: 'pending' });
    });
  });

  /**
   * The pending-read seam (#321): the approval screen's data source.
   * Same load/validate/compare pipeline as `approve()` — RECOMPUTED against
   * today's decisions, so the screen and the approval cannot disagree — but
   * a pure read: it reports the denied permissions approving would grant as
   * `deniedRequiredSlugs` (#1336).
   */
  describe('describePending()', () => {
    const pendingSince = new Date('2026-07-29T00:00:00Z');

    const stagedPlugin = (nextJson: PluginManifest, overrides: Partial<Plugin> = {}): Plugin =>
      makePlugin({
        pendingVersion: nextJson.version,
        pendingManifestJson: nextJson as unknown as Prisma.JsonValue,
        pendingSha256: 'f'.repeat(64),
        pendingSince,
        pendingStagingId: 'staging-a',
        ...overrides,
      });

    it('throws the not-found error for an unknown slug', async () => {
      db.plugin.findUnique.mockResolvedValue(null);

      await expect(service.describePending('absent')).rejects.toThrow(PluginUpdatePluginNotFoundError);
    });

    it('throws the tombstone error for an uninstalled plugin — a 410, never a 404', async () => {
      db.plugin.findUnique.mockResolvedValue(
        stagedPlugin(nextManifest(), { uninstalledAt: new Date('2026-08-01T00:00:00Z') }),
      );

      await expect(service.describePending('acme.demo-sink')).rejects.toThrow(PluginUpdateTombstonedError);
    });

    it('throws the no-pending error when nothing is staged', async () => {
      await expect(service.describePending('acme.demo-sink')).rejects.toThrow(PluginUpdateNoPendingError);
    });

    // The staging service answers a repeated staging from the row it read, so
    // the description must be of that row's staging: a rejection or another
    // staging landing since can neither refuse it nor be described in its
    // place (#1096).
    it('describes the staging in a row the caller read, without reading the row again (#1096)', async () => {
      const row = stagedPlugin(nextManifest());

      const description = await service.describeStaging(row);

      expect(db.plugin.findUnique).not.toHaveBeenCalled();
      expect(description.plugin).toBe(row);
      expect(description.plugin.pendingStagingId).toBe('staging-a');
    });

    it('refuses a tombstoned row handed to it, as the read by slug does (#1096)', async () => {
      const row = stagedPlugin(nextManifest(), { uninstalledAt: new Date('2026-08-01T00:00:00Z') });

      await expect(service.describeStaging(row)).rejects.toThrow(PluginUpdateTombstonedError);
    });

    it('reads a staged update whose checksum is not a checksum, since only approval uses it (#1117)', async () => {
      // Refusing it here would hide a staging the server admin may want to reject.
      db.plugin.findUnique.mockResolvedValue(stagedPlugin(nextManifest(), { pendingSha256: 'not-a-checksum' }));

      const description = await service.describePending('acme.demo-sink');

      expect(description.plugin.pendingStagingId).toBe('staging-a');
      expect(description.plugin.pendingVersion).toBe('1.3.0');
      expect(description.comparison.escalations).toEqual([]);
    });

    it('returns the row, pendingSince, and a comparison recomputed against today, without requiring authority', async () => {
      const next = nextManifest({
        permissions: {
          ...activeManifest.permissions,
          checks: [
            ...activeManifest.permissions.checks,
            {
              slug: 'user:impersonate',
              required: true,
              reason: { en: 'Acts as members.' },
              consentScope: 'server' as const,
            },
          ],
        },
      });
      db.plugin.findUnique.mockResolvedValue(stagedPlugin(next));
      db.permission.findMany.mockResolvedValue([
        feedbackRead,
        { slug: 'user:impersonate', subject: 'user', riskLevel: RiskLevel.Critical } as Permission,
      ]);

      const description = await service.describePending('acme.demo-sink');

      expect(description.plugin.pendingVersion).toBe('1.3.0');
      expect(description.pendingSince).toEqual(pendingSince);
      expect(description.comparison.serverGating).toBe(true);
      expect(description.comparison.escalations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'new-permission', slug: 'user:impersonate', consentScope: 'server' }),
        ]),
      );
      // A read is not a consent act: the edge guards it with read:plugin,
      // and no server-admin re-verification runs here.
      expect(authority.isServerAdmin).not.toHaveBeenCalled();
      // Nothing was written or emitted — describe is a pure read.
      expect(db.plugin.update).not.toHaveBeenCalled();
      expect(db.plugin.updateMany).not.toHaveBeenCalled();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('reports the declares[] catalog diff approving would apply — the destructive half of the screen', async () => {
      // Same rename the applied-diff test stages: manage:digest → manage:archive.
      // Both paths compute it through one helper, so the screen cannot
      // promise a diff the transaction would not apply.
      db.plugin.findUnique.mockResolvedValue(
        stagedPlugin(
          nextManifest({
            permissions: {
              declares: ['manage:archive'],
              checks: activeManifest.permissions.checks.filter((check) => check.slug !== 'manage:digest'),
            },
          }),
        ),
      );

      const description = await service.describePending('acme.demo-sink');

      expect(description.declares).toEqual({
        added: ['plugin|acme.demo-sink|manage:archive'],
        removed: ['plugin|acme.demo-sink|manage:digest'],
      });
    });

    it('reports an empty declares[] diff when the update leaves the catalog alone', async () => {
      db.plugin.findUnique.mockResolvedValue(stagedPlugin(nextManifest()));

      const description = await service.describePending('acme.demo-sink');

      // Empty, not absent: a client rendering "no catalog changes" should not
      // have to distinguish an omitted field from an unchanged catalog.
      expect(description.declares).toEqual({ added: [], removed: [] });
      expect(description.noLongerRequested).toEqual([]);
    });

    it('reports the requested permissions approving stops requesting, whose decisions then stop conferring (#577, #1152)', async () => {
      // The same drop the activation test applies: feedback:read leaves the
      // checks while declares[] stays put. Approving keeps every decision on
      // it, and none of them confers afterwards, so the screen has to say so
      // before the admin approves.
      db.plugin.findUnique.mockResolvedValue(
        stagedPlugin(
          nextManifest({
            permissions: {
              ...activeManifest.permissions,
              checks: activeManifest.permissions.checks.filter((check) => check.slug !== 'feedback:read'),
            },
          }),
        ),
      );

      const description = await service.describePending('acme.demo-sink');

      expect(description.noLongerRequested).toEqual(['feedback:read']);
      expect(description.declares).toEqual({ added: [], removed: [] });
    });

    it('leaves a dropped declaration to the declares diff, never listing it twice (#577)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        stagedPlugin(
          nextManifest({
            permissions: {
              declares: ['manage:archive'],
              checks: activeManifest.permissions.checks.filter((check) => check.slug !== 'manage:digest'),
            },
          }),
        ),
      );

      const description = await service.describePending('acme.demo-sink');

      expect(description.declares.removed).toEqual(['plugin|acme.demo-sink|manage:digest']);
      expect(description.noLongerRequested).toEqual([]);
    });

    it('reports a denied permission the update requires as deniedRequiredSlugs, which approving grants (#1336)', async () => {
      const next = nextManifest({
        permissions: {
          ...activeManifest.permissions,
          checks: activeManifest.permissions.checks.map((check) =>
            check.slug === 'feedback:read' ? { ...check, required: true } : check,
          ),
        },
      });
      db.plugin.findUnique.mockResolvedValue(stagedPlugin(next));
      db.pluginGrant.findMany.mockResolvedValue([makeGrant({ status: PluginGrantStatus.Denied })]);

      const description = await service.describePending('acme.demo-sink');

      expect(description.comparison.deniedRequiredSlugs).toEqual(['feedback:read']);
      expect(description.comparison.serverGating).toBe(true);
    });

    /**
     * The approval surface counts, per scope, the switched-on units and the
     * ones activation would ask nothing of (#1336). Both come from the one
     * read activation uses to work out who owes re-consent, so the count the
     * server admin reads and the units the approval then reports agree.
     */
    describe('unitCoverage (#1336)', () => {
      const calendarRead = {
        slug: 'calendar:read',
        ...UNIT_BOUND_RULES.Household,
        riskLevel: RiskLevel.Medium,
      } as unknown as Permission;

      /** v1.3.0 asking every household for calendar:read, and users for nothing new. */
      const householdAsking = (): PluginManifest =>
        nextManifest({
          scope: 'household',
          permissions: {
            ...activeManifest.permissions,
            checks: [
              ...activeManifest.permissions.checks,
              {
                slug: 'calendar:read',
                required: true,
                reason: { en: 'Schedules digests around events.' },
                consentScope: 'household' as const,
              },
            ],
          },
        });

      const preConsent = makeGrant({
        id: 'grant-pre',
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
        permissionSlug: 'calendar:read',
        decidedRiskLevel: RiskLevel.Medium,
      });

      beforeEach(() => {
        db.plugin.findUnique.mockResolvedValue(stagedPlugin(householdAsking()));
        db.permission.findMany.mockResolvedValue([feedbackRead, calendarRead]);
        // Routed by the read's scope, as the database would answer it, so the
        // read and the approval below see the same rows.
        routeGrantsByScope([makeGrant(), preConsent]);
        db.householdPlugin.findMany.mockResolvedValue([
          makeUnit(),
          makeUnit({ id: 'hp-2', householdId: 'household-2' }),
          makeUnit({ id: 'hp-3', householdId: 'household-3' }),
        ]);
        db.userPlugin.count.mockResolvedValue(2);
      });

      it('counts three switched-on households, one of which accepted the staged update ahead of time, as one covered (#1336)', async () => {
        const description = await service.describePending('acme.demo-sink');

        expect(description.unitCoverage.household).toEqual({ switchedOn: 3, covered: 1 });
        expect(db.householdPlugin.findMany).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1', enabled: true } });
      });

      it('counts every switched-on user as covered when the staged update asks users for no permission (#1336, #1153)', async () => {
        const description = await service.describePending('acme.demo-sink');

        expect(description.unitCoverage.user).toEqual({ switchedOn: 2, covered: 2 });
        // A count, not a row read: there is nothing to judge per user.
        expect(db.userPlugin.count).toHaveBeenCalledWith({ where: { pluginId: 'plugin-1', enabled: true } });
        expect(db.userPlugin.findMany).not.toHaveBeenCalled();
      });

      it('activation counts no units while it holds the plugin row, and reads the switched-on users once to tell them of the update (#1336, #1153)', async () => {
        await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

        expect(db.userPlugin.count).not.toHaveBeenCalled();
        expect(db.householdPlugin.count).not.toHaveBeenCalled();
        // The staged update asks users for no permission, so their decisions
        // are not read: only the units, for the `plugin.updated` each
        // switched-on one is told.
        expect(db.userPlugin.findMany).toHaveBeenCalledTimes(1);
        expect(db.pluginGrant.findMany).not.toHaveBeenCalledWith(
          expect.objectContaining({ where: expect.objectContaining({ scopeType: PluginGrantScope.User }) }),
        );
      });

      it('names, on approval, exactly the households the read left uncovered (#1336)', async () => {
        const description = await service.describePending('acme.demo-sink');
        const result = await service.approve({ slug: 'acme.demo-sink', approverId: 'admin-1', stagingId: 'staging-a' });

        expect(result.reconsentHouseholdUnits).toEqual([
          { householdId: 'household-2', outstanding: ['calendar:read'] },
          { householdId: 'household-3', outstanding: ['calendar:read'] },
        ]);
        expect(result.reconsentHouseholdUnits).toHaveLength(
          description.unitCoverage.household.switchedOn - description.unitCoverage.household.covered,
        );
        expect(result.reconsentUserUnits).toHaveLength(
          description.unitCoverage.user.switchedOn - description.unitCoverage.user.covered,
        );
      });
    });

    // Not recorded at staging: the name can be freed, or taken, between the
    // staging and the update approval, so the read asks the same question
    // the assessment asks, now.
    it('the staged-update read reports the DataGateway name conflict, worked out when read (#1096)', async () => {
      db.plugin.findUnique.mockResolvedValue(stagedPlugin(nextManifest({ category: 'data-gateway' })));
      dataGatewayNameHeld();

      const description = await service.describePending('acme.demo-sink');

      expect(description.dataGatewayNameConflict).toBe('Demo Sink');
    });

    it('enforces bgeCompat on the stored pending manifest, mirroring approve() — the 422 names the pending source', async () => {
      db.plugin.findUnique.mockResolvedValue(stagedPlugin(nextManifest({ bgeCompat: '>=99.0.0' })));

      await expect(service.describePending('acme.demo-sink')).rejects.toMatchObject({
        name: 'PluginUpdateManifestError',
        source: 'pending',
      });
    });
  });
});
