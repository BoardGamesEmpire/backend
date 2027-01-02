import type { AuditContextService } from '@bge/actor-context';
import type { HouseholdPlugin, Plugin, PluginGrant, Prisma, UserPlugin } from '@bge/database';
import { PluginCategory, PluginGrantScope, PluginGrantStatus, PluginScope, RiskLevel } from '@bge/database';
import { deadlock } from '@bge/database/testing';
import { EncryptionService } from '@bge/services';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import type { PluginManifest, PluginSettingsOverrides } from '@boardgamesempire/plugin-manifest';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import {
  PluginConfigSchemaUnusableError,
  PluginConfigValidationError,
  PluginSettingsUndeclaredError,
} from '../config/config-schema.errors';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import {
  PluginConsentGivenEvent,
  PluginConsentRefusedEvent,
  PluginUnitSwitchedOnEvent,
} from '../events/consent-unit.events';
import { HouseholdPluginConfigUpdatedEvent } from '../events/plugin.events';
import type { PluginGrantAuthorityService } from '../grants/plugin-grant-authority.service';
import { PluginSecretService } from '../secrets/plugin-secret.service';
import { buildPluginModuleOptions } from '../testing/plugin-module-options.fixture';
import {
  PluginServerSettingsRequiredError,
  PluginUnitAuthorityError,
  PluginUnitConfigRequiredError,
} from '../units/unit.errors';
import type { ConsentCheckClassification } from './consent-classification.types';
import {
  PluginConsentActNoUserScopeError,
  PluginConsentActRequiredSetError,
  PluginConsentActStaleError,
  PluginConsentActUnitOffError,
} from './plugin-consent-act.errors';
import type { ConsentActInput, SwitchOnInput } from './plugin-consent-act.service';
import { PluginConsentActService } from './plugin-consent-act.service';
import type { ConsentActAnswer } from './plugin-consent-act.types';
import type { PluginConsentCheckClassifier } from './plugin-consent-check-classifier.service';

describe('PluginConsentActService', () => {
  const options = buildPluginModuleOptions();

  const REQUIRED = 'plugin|acme.demo-sink|manage:digest';
  const OPTIONAL = 'update:calendar';
  const USER_OPTIONAL = 'read:public_content';
  const STAGED_NEW = 'feedback:read';

  const ACTIVE_SHA = 'sha-active';
  const STAGED_SHA = 'sha-staged';

  const activeChecks: PluginManifest['permissions']['checks'] = [
    {
      slug: 'manage:digest',
      required: true,
      reason: { en: 'Stores and manages the digest configuration it owns.' },
      consentScope: 'household',
    },
    {
      slug: OPTIONAL,
      required: false,
      reason: { en: 'Writes digest reminders to the household calendar.' },
      consentScope: 'household',
    },
    {
      slug: USER_OPTIONAL,
      required: false,
      reason: { en: 'Shows public content excerpts inside per-user digests.' },
      consentScope: 'user',
    },
  ];

  /** The schema both settings parts use unless a test says otherwise: it types webhookUrl as a string (#581). */
  const WEBHOOK_SCHEMA = { type: 'object', properties: { webhookUrl: { type: 'string' } } };

  /** A household-scope manifest with a `server` and a `household` part; `config` replaces the parts it names. */
  const householdManifest = (config: PluginSettingsOverrides = {}): PluginManifest =>
    buildPluginManifest({
      scope: 'household',
      permissions: { declares: ['manage:digest'], checks: activeChecks },
      config: { server: { schema: WEBHOOK_SCHEMA }, household: { schema: WEBHOOK_SCHEMA, required: false }, ...config },
    });

  /** The staged update requests one household permission the active manifest does not. */
  const stagedManifest = (): PluginManifest =>
    buildPluginManifest({
      version: '1.3.0',
      scope: 'household',
      permissions: {
        declares: ['manage:digest'],
        checks: [
          ...activeChecks,
          {
            slug: STAGED_NEW,
            required: false,
            reason: { en: 'Reads submitted feedback for the digest.' },
            consentScope: 'household',
          },
        ],
      },
    });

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
    installedSha256: ACTIVE_SHA,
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

  const stagedPlugin = (overrides: Partial<Plugin> = {}): Plugin =>
    makePlugin({
      pendingVersion: '1.3.0',
      pendingManifestJson: stagedManifest() as unknown as Prisma.JsonValue,
      pendingSha256: STAGED_SHA,
      ...overrides,
    });

  interface ClaimRow {
    readonly config: Prisma.JsonValue;
    readonly installed_sha256: string;
    readonly pending_sha256: string | null;
    readonly pending_staging_id: string | null;
    readonly scope: PluginScope;
    readonly uninstalled_at: Date | null;
  }

  const claimRow = (overrides: Partial<ClaimRow> = {}): ClaimRow => ({
    config: {},
    uninstalled_at: null,
    scope: PluginScope.Household,
    installed_sha256: ACTIVE_SHA,
    pending_sha256: null,
    pending_staging_id: null,
    ...overrides,
  });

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

  const standingGrant = (
    permissionSlug: string,
    status: PluginGrantStatus,
    overrides: Partial<PluginGrant> = {},
  ): PluginGrant => ({
    id: `grant-${permissionSlug}`,
    pluginId: 'plugin-1',
    scopeType: PluginGrantScope.Household,
    scopeId: 'hh-1',
    permissionSlug,
    status,
    decidedById: 'admin-1',
    actId: 'act-0',
    decidedAt: new Date(0),
    decidedRiskLevel: RiskLevel.Low,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...overrides,
  });

  const granted = (permissionSlug: string): ConsentActAnswer => ({
    permissionSlug,
    status: PluginGrantStatus.Granted,
    riskLevel: RiskLevel.Low,
  });
  const denied = (permissionSlug: string): ConsentActAnswer => ({
    permissionSlug,
    status: PluginGrantStatus.Denied,
    riskLevel: RiskLevel.Low,
  });

  const HOUSEHOLD_UNIT = { scopeType: 'Household', householdId: 'hh-1' } as const;
  const USER_UNIT = { scopeType: 'User', userId: 'user-1' } as const;

  const householdSwitchOn: SwitchOnInput = {
    slug: 'acme.demo-sink',
    unit: HOUSEHOLD_UNIT,
    actorId: 'admin-1',
    manifestSha256: ACTIVE_SHA,
    answers: [granted(REQUIRED), granted(OPTIONAL)],
  };

  const householdToggle: ConsentActInput = {
    slug: 'acme.demo-sink',
    unit: HOUSEHOLD_UNIT,
    actorId: 'admin-1',
    manifestSha256: ACTIVE_SHA,
    answers: [granted(OPTIONAL)],
  };

  const requiredRefusingReview: ConsentActInput = {
    ...householdToggle,
    answers: [denied(REQUIRED)],
  };

  let db: MockDatabaseService;
  let order: string[];
  let claim: ClaimRow;
  let householdRow: HouseholdPlugin | null;
  let userRow: UserPlugin | null;
  let standing: PluginGrant[];
  let classifier: { classify: jest.Mock };
  let authority: jest.Mocked<Pick<PluginGrantAuthorityService, 'householdAdminStanding'>>;
  let emitter: { emit: jest.Mock };
  let service: PluginConsentActService;

  /** Every requested permission pending at Low risk: nothing decided yet, nothing ungrantable. */
  const pendingClassification = (_pluginId: string, _unit: unknown, checks: { canonicalSlug: string }[]) =>
    Promise.resolve<ConsentCheckClassification>({
      decisions: new Map(
        checks.map((check) => [
          check.canonicalSlug,
          { decision: 'pending', decidedRiskLevel: null, staleRisk: false, ungrantable: null },
        ]),
      ),
      currentRiskBySlug: new Map(checks.map((check) => [check.canonicalSlug, RiskLevel.Low])),
    });

  beforeEach(() => {
    order = [];
    claim = claimRow();
    householdRow = null;
    userRow = null;
    standing = [];

    db = createMockDatabaseService();
    db.$transaction.mockImplementation((cb) => cb(db));
    db.plugin.findUnique.mockResolvedValue(makePlugin());

    db.$queryRaw.mockImplementation(((query: unknown) => {
      const sql = rawQueryText(query);

      if (sql.includes('FROM households')) {
        order.push('household lock');
        return Promise.resolve([{ id: 'hh-1' }]);
      }

      if (sql.includes('FROM users')) {
        order.push('user lock');
        return Promise.resolve([{ id: 'user-1' }]);
      }

      if (sql.includes('FROM plugins')) {
        order.push('plugin claim');
        return Promise.resolve([claim]);
      }

      throw new Error(`Unrouted $queryRaw in test: ${sql}`);
    }) as never);

    db.pluginConsentAct.create.mockImplementation((({ data }: { data: Record<string, unknown> }) => {
      order.push('act');
      return Promise.resolve({ id: 'act-1', createdAt: new Date(0), ...data });
    }) as never);
    db.pluginGrant.findMany.mockImplementation((() => {
      order.push('standing read');
      return Promise.resolve(standing);
    }) as never);
    db.pluginGrant.upsert.mockImplementation((({
      create,
    }: {
      create: Omit<PluginGrant, 'id' | 'createdAt' | 'updatedAt'>;
    }) => {
      order.push(`grant:${create.permissionSlug}`);
      return Promise.resolve({
        ...create,
        id: `grant-${create.permissionSlug}`,
        createdAt: new Date(0),
        updatedAt: new Date(0),
      });
    }) as never);

    db.householdPlugin.findUnique.mockImplementation((() => {
      order.push('unit read');
      return Promise.resolve(householdRow);
    }) as never);
    db.householdPlugin.update.mockImplementation((({ data }: { data: Partial<HouseholdPlugin> }) => {
      order.push('unit');
      // Prisma leaves a column whose value is `undefined` as it is.
      const written = Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
      return Promise.resolve({ ...(householdRow as HouseholdPlugin), ...written });
    }) as never);
    db.householdPlugin.upsert.mockImplementation((({
      create,
      update,
    }: {
      create: Partial<HouseholdPlugin>;
      update: Partial<HouseholdPlugin>;
    }) => {
      order.push('unit');

      if (householdRow === null) {
        return Promise.resolve(makeHouseholdRow(create));
      }

      // Prisma leaves a column whose value is `undefined` as it is.
      const written = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined));
      return Promise.resolve({ ...householdRow, ...written });
    }) as never);
    db.userPlugin.findUnique.mockImplementation((() => {
      order.push('unit read');
      return Promise.resolve(userRow);
    }) as never);
    db.userPlugin.upsert.mockImplementation((({
      create,
      update,
    }: {
      create: Partial<UserPlugin>;
      update: Partial<UserPlugin>;
    }) => {
      order.push('unit');

      if (userRow === null) {
        return Promise.resolve(makeUserRow(create));
      }

      // Prisma leaves a column whose value is `undefined` as it is.
      const written = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined));
      return Promise.resolve({ ...userRow, ...written });
    }) as never);
    db.userPlugin.update.mockImplementation((({ data }: { data: Partial<UserPlugin> }) => {
      order.push('unit');
      return Promise.resolve({ ...(userRow as UserPlugin), ...data });
    }) as never);

    // No plugin secret is set unless a test says otherwise.
    db.pluginSecret.findMany.mockResolvedValue([]);

    classifier = { classify: jest.fn(pendingClassification) };
    authority = { householdAdminStanding: jest.fn().mockResolvedValue('admin') };
    emitter = { emit: jest.fn() };

    service = new PluginConsentActService(
      db as never,
      classifier as unknown as PluginConsentCheckClassifier,
      authority as unknown as PluginGrantAuthorityService,
      new PluginConfigSchemaService(),
      new PluginSecretService(
        new EncryptionService({ get: () => 'the-servers-own-key' } as unknown as ConstructorParameters<
          typeof EncryptionService
        >[0]),
      ),
      { getCorrelationId: () => 'corr-1' } as unknown as AuditContextService,
      emitter as never,
      options,
    );
  });

  const emitted = () => emitter.emit.mock.calls.map(([name, event]) => ({ name, event }));

  /** The household unit enablement as a consent-unit event carries it. */
  const householdSnapshot = (row: HouseholdPlugin) => ({
    id: row.id,
    householdId: row.householdId,
    pluginId: row.pluginId,
    enabled: row.enabled,
  });

  const HOUSEHOLD_REF = { scopeType: 'Household', householdId: 'hh-1', pluginId: 'plugin-1' } as const;

  /** A decision as an act's outcome lists it: every one in the tests is decided at Low risk. */
  const decided = (permissionSlug: string) => ({ permissionSlug, decidedRiskLevel: RiskLevel.Low });

  /** Nothing reached the tables a consent act writes. */
  const expectNothingWritten = () => {
    expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
    expect(db.pluginGrant.upsert).not.toHaveBeenCalled();
    expect(db.householdPlugin.update).not.toHaveBeenCalled();
    expect(db.householdPlugin.upsert).not.toHaveBeenCalled();
    expect(db.userPlugin.upsert).not.toHaveBeenCalled();
    expect(db.userPlugin.update).not.toHaveBeenCalled();
  };

  describe('switchOn', () => {
    it('a household switch-on claims the plugin row, reads the unit, then writes one act, the decisions in permission order and the unit enablement (#1150, #1152)', async () => {
      const result = await service.switchOn(householdSwitchOn);

      // The household row and the plugin row are the only locks taken before
      // the writes: nothing orders two acts on one unit (#1152).
      expect(db.$executeRaw).not.toHaveBeenCalled();
      expect(order).toEqual([
        'household lock',
        'plugin claim',
        'unit read',
        'standing read',
        'act',
        `grant:${REQUIRED}`,
        `grant:${OPTIONAL}`,
        'unit',
      ]);

      const [[{ data: act }]] = db.pluginConsentAct.create.mock.calls as unknown as [
        [{ data: Record<string, unknown> }],
      ];
      expect(act).toEqual(
        expect.objectContaining({
          pluginId: 'plugin-1',
          pluginSlug: 'acme.demo-sink',
          scopeType: PluginGrantScope.Household,
          scopeId: 'hh-1',
          kind: 'SwitchOn',
          manifestVersion: '1.2.0',
          manifestSha256: ACTIVE_SHA,
          // An act on the active manifest answered no staging (#1152).
          stagingId: null,
          decidedById: 'admin-1',
          correlationId: 'corr-1',
        }),
      );
      expect(act['presentation']).toEqual({
        locale: 'en',
        source: 'active',
        checks: [
          expect.objectContaining({ slug: REQUIRED, required: true, outcome: 'granted' }),
          expect.objectContaining({ slug: OPTIONAL, required: false, outcome: 'granted' }),
        ],
      });

      const upserts = db.pluginGrant.upsert.mock.calls.map(([args]) => args) as unknown as {
        create: Record<string, unknown>;
        update: Record<string, unknown>;
      }[];
      expect(upserts).toHaveLength(2);
      for (const upsert of upserts) {
        expect(upsert.create).toEqual(
          expect.objectContaining({ actId: 'act-1', decidedById: 'admin-1', status: PluginGrantStatus.Granted }),
        );
        expect(upsert.update).toEqual(expect.objectContaining({ actId: 'act-1', decidedById: 'admin-1' }));
        expect(upsert.create['decidedAt']).toBe(act['decidedAt']);
      }

      expect(db.householdPlugin.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: { householdId: 'hh-1', pluginId: 'plugin-1', enabled: true, config: {} },
        }),
      );
      expect(result).toEqual(
        expect.objectContaining({ changed: true, switchedOff: false, act: expect.objectContaining({ id: 'act-1' }) }),
      );
    });

    it('a household switch-on writes the unit enablement by upsert, so a racing first switch-on updates rather than collides (#1152)', async () => {
      // No unit enablement; a document supplied.
      await service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://example.test/hook' } });

      expect(db.householdPlugin.upsert).toHaveBeenCalledWith({
        where: { householdId_pluginId: { householdId: 'hh-1', pluginId: 'plugin-1' } },
        create: {
          householdId: 'hh-1',
          pluginId: 'plugin-1',
          enabled: true,
          config: { webhookUrl: 'https://example.test/hook' },
        },
        update: { enabled: true, config: { webhookUrl: 'https://example.test/hook' } },
      });
      expect(db.householdPlugin.create).not.toHaveBeenCalled();
    });

    it('a household switch-on with no document creates the unit enablement holding {} and leaves a retained document as it is (#1152)', async () => {
      await service.switchOn(householdSwitchOn);

      const [[upsert]] = db.householdPlugin.upsert.mock.calls as unknown as [
        [{ create: Record<string, unknown>; update: Record<string, unknown> }],
      ];
      expect(upsert.create).toEqual({ householdId: 'hh-1', pluginId: 'plugin-1', enabled: true, config: {} });
      // `undefined` writes no column, so the update arm keeps a document a
      // racing switch-on's insert left.
      expect(upsert.update).toEqual({ enabled: true, config: undefined });
      expect(upsert.update['config']).toBeUndefined();
    });

    it("classifies the unit's decisions only under the plugin-row claim, so the plan judges the manifest the claim pinned (#1150, #1152)", async () => {
      // Classified before the claim, the plan could judge a manifest an
      // activation has since replaced, which the claim's sha comparison exists
      // to refuse.
      classifier.classify.mockImplementation((...args: Parameters<typeof pendingClassification>) => {
        order.push('classify');
        return pendingClassification(...args);
      });

      await service.switchOn(householdSwitchOn);

      expect(order.slice(0, 3)).toEqual(['household lock', 'plugin claim', 'classify']);
    });

    it('a switch-on naming a sha the plugin has moved off is refused before anything is written (#1150)', async () => {
      await expect(service.switchOn({ ...householdSwitchOn, manifestSha256: 'sha-elsewhere' })).rejects.toEqual(
        expect.objectContaining({ constructor: PluginConsentActStaleError, kind: 'manifest' }),
      );
      expect(db.$transaction).not.toHaveBeenCalled();
      expectNothingWritten();

      // The claim, under the plugin row's share lock, sees an activation that
      // committed after the pre-transaction read.
      claim = claimRow({ installed_sha256: 'sha-newer' });

      await expect(service.switchOn(householdSwitchOn)).rejects.toEqual(
        expect.objectContaining({ constructor: PluginConsentActStaleError, kind: 'manifest' }),
      );
      expect(order).toEqual(['household lock', 'plugin claim']);
      expectNothingWritten();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it("a user's switch-on creates their unit enablement (#1150)", async () => {
      const result = await service.switchOn({
        slug: 'acme.demo-sink',
        unit: USER_UNIT,
        actorId: 'user-1',
        manifestSha256: ACTIVE_SHA,
        answers: [granted(USER_OPTIONAL)],
      });

      // The user row first, as a household's act takes the household row, so
      // the user's account deletion can't deadlock with the act (#228).
      expect(order).toEqual([
        'user lock',
        'plugin claim',
        'unit read',
        'standing read',
        'act',
        `grant:${USER_OPTIONAL}`,
        'unit',
      ]);
      // A new unit enablement holds `{}`, as a household's does (#228).
      expect(db.userPlugin.upsert).toHaveBeenCalledWith({
        where: { userId_pluginId: { userId: 'user-1', pluginId: 'plugin-1' } },
        create: { userId: 'user-1', pluginId: 'plugin-1', enabled: true, config: {} },
        update: { enabled: true, config: undefined },
      });
      expect(db.pluginGrant.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ scopeType: PluginGrantScope.User, scopeId: 'user-1', actId: 'act-1' }),
        }),
      );
      expect(result.unit).toEqual(expect.objectContaining({ userId: 'user-1', enabled: true }));

      // One lifecycle event for the act, naming the user's unit (#1153).
      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginUnitSwitchedOnEvent]);

      const [{ event }] = emitted();
      expect(event.unit).toEqual({ scopeType: 'User', userId: 'user-1', pluginId: 'plugin-1' });
      expect(event.before).toBeNull();
      expect(event.after).toEqual({ id: 'up-1', userId: 'user-1', pluginId: 'plugin-1', enabled: true });
      expect(event.act).toEqual(
        expect.objectContaining({ actId: 'act-1', actKind: 'SwitchOn', granted: [decided(USER_OPTIONAL)] }),
      );
    });

    it('a user switch-on of a plugin that requests nothing at user scope is refused before any lock (#381, #1150)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          manifestJson: buildPluginManifest({
            scope: 'household',
            permissions: {
              declares: ['manage:digest'],
              checks: activeChecks.filter((check) => check.consentScope !== 'user'),
            },
          }) as unknown as Prisma.JsonValue,
        }),
      );

      await expect(
        service.switchOn({
          slug: 'acme.demo-sink',
          unit: USER_UNIT,
          actorId: 'user-1',
          manifestSha256: ACTIVE_SHA,
          answers: [],
        }),
      ).rejects.toEqual(
        expect.objectContaining({ constructor: PluginConsentActNoUserScopeError, pluginSlug: 'acme.demo-sink' }),
      );
      expect(db.$transaction).not.toHaveBeenCalled();
      expectNothingWritten();

      // A household switch-on of the same plugin is unaffected: it requests
      // something at household scope.
      await expect(service.switchOn(householdSwitchOn)).resolves.toEqual(expect.objectContaining({ changed: true }));
    });

    it('a user cannot switch a plugin on for someone else (#1150)', async () => {
      await expect(
        service.switchOn({
          slug: 'acme.demo-sink',
          unit: USER_UNIT,
          actorId: 'user-2',
          manifestSha256: ACTIVE_SHA,
          answers: [granted(USER_OPTIONAL)],
        }),
      ).rejects.toBeInstanceOf(PluginUnitAuthorityError);
      expect(db.$transaction).not.toHaveBeenCalled();
      expectNothingWritten();
    });

    /**
     * A user's own settings at switch-on (#228): the household's switch-on
     * settings, for the one unit a user acts for. The manifest adds a user
     * part typing digestDay as a string, with a required `personalToken`
     * secret where a test says so.
     */
    describe("a user's settings at switch-on (#228)", () => {
      const TOKEN = 'user-token-the-value-itself';
      const WRITTEN_AT = new Date('2026-12-05T10:00:00.000Z');
      const USER_SCHEMA = { type: 'object', properties: { digestDay: { type: 'string' } } };

      const userSwitchOn: SwitchOnInput = {
        slug: 'acme.demo-sink',
        unit: USER_UNIT,
        actorId: 'user-1',
        manifestSha256: ACTIVE_SHA,
        answers: [granted(USER_OPTIONAL)],
      };

      /** The household manifest with a user part. */
      const withUserPart = (user: PluginSettingsOverrides['user']) =>
        makePlugin({ manifestJson: householdManifest({ user }) as unknown as Prisma.JsonValue });

      let secretRows: { name: string; scopeId: string; scopeType: PluginGrantScope; updatedAt: Date }[];

      beforeEach(() => {
        secretRows = [];
        db.pluginSecret.findMany.mockImplementation((({
          where,
        }: {
          where: {
            name?: { in: string[] };
            OR?: { scopeId: string; scopeType: PluginGrantScope }[];
            scopeId?: string;
          };
        }) =>
          Promise.resolve(
            secretRows.filter(
              (row) =>
                (where.scopeId === undefined || row.scopeId === where.scopeId) &&
                (where.OR === undefined ||
                  where.OR.some((unit) => unit.scopeType === row.scopeType && unit.scopeId === row.scopeId)) &&
                (where.name === undefined || where.name.in.includes(row.name)),
            ),
          )) as never);
        db.pluginSecret.upsert.mockImplementation((({
          create,
        }: {
          create: { name: string; scopeId: string; scopeType: PluginGrantScope };
        }) => {
          order.push(`secret:${create.name}`);
          secretRows = [
            ...secretRows.filter((row) => row.name !== create.name),
            { name: create.name, scopeType: create.scopeType, scopeId: create.scopeId, updatedAt: WRITTEN_AT },
          ];

          return Promise.resolve({ name: create.name });
        }) as never);
      });

      it('a first user switch-on is refused without a document when the user part is required (#228)', async () => {
        db.plugin.findUnique.mockResolvedValue(
          withUserPart({
            schema: USER_SCHEMA,
            required: true,
            secrets: [{ name: 'personalToken', label: 'Personal token', required: true }],
          }),
        );
        const documentRequired = expect.objectContaining({
          constructor: PluginUnitConfigRequiredError,
          pluginSlug: 'acme.demo-sink',
          issues: [],
          documentRequired: true,
        });

        await expect(service.switchOn(userSwitchOn)).rejects.toEqual(documentRequired);
        // A secret sent without the document does not stand in for it.
        await expect(service.switchOn({ ...userSwitchOn, secrets: { personalToken: TOKEN } })).rejects.toEqual(
          documentRequired,
        );
        expectNothingWritten();
        expect(db.pluginSecret.upsert).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();

        // With the document and the secret, the first switch-on is admitted.
        await expect(
          service.switchOn({ ...userSwitchOn, config: { digestDay: 'monday' }, secrets: { personalToken: TOKEN } }),
        ).resolves.toEqual(expect.objectContaining({ changed: true }));
      });

      it("writes the user's document with the unit enablement, then the secrets, and the event names them without values (#228)", async () => {
        db.plugin.findUnique.mockResolvedValue(
          withUserPart({
            schema: USER_SCHEMA,
            required: false,
            secrets: [{ name: 'personalToken', label: 'Personal token', required: true }],
          }),
        );

        const result = await service.switchOn({
          ...userSwitchOn,
          config: { digestDay: 'monday' },
          secrets: { personalToken: TOKEN },
        });

        expect(order).toEqual([
          'user lock',
          'plugin claim',
          'unit read',
          'standing read',
          'act',
          `grant:${USER_OPTIONAL}`,
          'unit',
          'secret:personalToken',
        ]);
        expect(db.userPlugin.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: { userId: 'user-1', pluginId: 'plugin-1', enabled: true, config: { digestDay: 'monday' } },
          }),
        );
        expect(secretRows).toEqual([
          { name: 'personalToken', scopeType: PluginGrantScope.User, scopeId: 'user-1', updatedAt: WRITTEN_AT },
        ]);
        expect(result.secrets).toEqual([{ name: 'personalToken', set: true, updatedAt: WRITTEN_AT }]);

        const [{ event }] = emitted();
        expect(event).toBeInstanceOf(PluginUnitSwitchedOnEvent);
        expect(event.before).toBeNull();
        expect(event.after).toEqual({
          id: 'up-1',
          userId: 'user-1',
          pluginId: 'plugin-1',
          enabled: true,
          config: { digestDay: 'monday' },
          secrets: { personalToken: WRITTEN_AT.toISOString() },
        });
        expect(event.act).toEqual(expect.objectContaining({ configWritten: true }));
        expect(JSON.stringify(event)).not.toContain(TOKEN);
        expect(JSON.stringify(result)).not.toContain(TOKEN);
      });

      it("refuses a switch-on over a user's retained document the user part rejects, listing a missing required secret beside it (#228)", async () => {
        db.plugin.findUnique.mockResolvedValue(
          withUserPart({
            schema: USER_SCHEMA,
            required: false,
            secrets: [{ name: 'personalToken', label: 'Personal token', required: true }],
          }),
        );
        userRow = makeUserRow({ enabled: false, config: { digestDay: 42 } });

        await expect(service.switchOn(userSwitchOn)).rejects.toEqual(
          expect.objectContaining({
            constructor: PluginUnitConfigRequiredError,
            documentRequired: false,
            issues: [
              expect.objectContaining({ keyword: 'type', path: '/digestDay' }),
              expect.objectContaining({ keyword: 'secret-required', path: 'secrets.personalToken' }),
            ],
          }),
        );
        expectNothingWritten();
      });

      it("refuses a user switch-on's document and secrets issues together in one 422, before any lock (#228)", async () => {
        db.plugin.findUnique.mockResolvedValue(withUserPart({ schema: USER_SCHEMA, required: false }));

        const refused = service.switchOn({ ...userSwitchOn, config: { digestDay: 42 }, secrets: { token: 'k' } });

        await expect(refused).rejects.toBeInstanceOf(PluginConfigValidationError);
        const { issues } = (await refused.catch((error: unknown) => error)) as PluginConfigValidationError;
        expect(issues.map(({ path, keyword }) => [path, keyword])).toEqual([
          ['/digestDay', 'type'],
          ['secrets.token', 'secret-undeclared'],
        ]);
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it('refuses settings sent to a plugin whose manifest has no user part, before any lock (#228)', async () => {
        await expect(service.switchOn({ ...userSwitchOn, config: { digestDay: 'monday' } })).rejects.toEqual(
          expect.objectContaining({ constructor: PluginSettingsUndeclaredError, slug: 'acme.demo-sink', part: 'user' }),
        );
        expect(db.$transaction).not.toHaveBeenCalled();
        expectNothingWritten();
      });

      it('refuses a user switch-on under a user part schema that cannot be used, before any lock (#228)', async () => {
        db.plugin.findUnique.mockResolvedValue(withUserPart({ schema: { type: 'no-such-type' }, required: false }));

        await expect(service.switchOn(userSwitchOn)).rejects.toBeInstanceOf(PluginConfigSchemaUnusableError);
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(order).toEqual([]);
      });

      it('a user switch-on resent with the stored document over a unit already on changes nothing (#903, #228)', async () => {
        db.plugin.findUnique.mockResolvedValue(withUserPart({ schema: USER_SCHEMA, required: false }));
        userRow = makeUserRow({ config: { digestDay: 'monday' } });
        standing = [
          standingGrant(USER_OPTIONAL, PluginGrantStatus.Granted, {
            scopeType: PluginGrantScope.User,
            scopeId: 'user-1',
          }),
        ];

        const result = await service.switchOn({ ...userSwitchOn, config: { digestDay: 'monday' } });

        expect(result).toEqual(expect.objectContaining({ act: null, changed: false, unit: userRow }));
        expectNothingWritten();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      // The household's twin: the user's switch-on, as the household's, writes
      // no unit enablement for a unit already on that is sent no document
      // (#1150, #228).
      it('a user switch-on over a unit already in service changes the decisions, not the unit enablement (#1150, #228)', async () => {
        db.plugin.findUnique.mockResolvedValue(withUserPart({ schema: USER_SCHEMA, required: false }));
        userRow = makeUserRow({ config: { digestDay: 'monday' } });
        standing = [
          standingGrant(USER_OPTIONAL, PluginGrantStatus.Denied, {
            scopeType: PluginGrantScope.User,
            scopeId: 'user-1',
          }),
        ];

        const result = await service.switchOn(userSwitchOn);

        expect(db.pluginConsentAct.create).toHaveBeenCalledTimes(1);
        expect(db.pluginGrant.upsert).toHaveBeenCalledTimes(1);
        expect(db.userPlugin.upsert).not.toHaveBeenCalled();
        expect(db.userPlugin.update).not.toHaveBeenCalled();
        expect(result).toEqual(expect.objectContaining({ changed: true, switchedOff: false, unit: userRow }));
        expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginConsentGivenEvent]);

        // No document was written, so the snapshots carry the switch alone.
        const [{ event }] = emitted();
        expect(event.after).toEqual(event.before);
        expect(event.after).not.toHaveProperty('config');
      });
    });

    it('a switch-on sent again after it succeeded changes nothing: no act, no decision write, no event (#1150)', async () => {
      householdRow = makeHouseholdRow();
      standing = [
        standingGrant(REQUIRED, PluginGrantStatus.Granted),
        standingGrant(OPTIONAL, PluginGrantStatus.Granted),
      ];

      const result = await service.switchOn(householdSwitchOn);

      expect(result).toEqual({ act: null, changed: false, unit: householdRow, switchedOff: false, secrets: [] });
      expectNothingWritten();
      expect(order).toEqual(['household lock', 'plugin claim', 'unit read', 'standing read']);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('a switch-on over a switched-off unit with every decision already standing still writes an act and switches it on (#1150)', async () => {
      householdRow = makeHouseholdRow({ enabled: false });
      standing = [
        standingGrant(REQUIRED, PluginGrantStatus.Granted),
        standingGrant(OPTIONAL, PluginGrantStatus.Granted),
      ];

      const result = await service.switchOn(householdSwitchOn);

      expect(db.pluginConsentAct.create).toHaveBeenCalledTimes(1);
      // Every planned decision is written with the act, so its actId names the
      // act that last set it.
      expect(db.pluginGrant.upsert).toHaveBeenCalledTimes(2);
      expect(db.householdPlugin.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { enabled: true, config: undefined } }),
      );
      expect(result.changed).toBe(true);
      expect(result.unit).toEqual(expect.objectContaining({ enabled: true }));
      // No consent decision changed, but the act is still one event, and it
      // lists every decision the act wrote (#1153).
      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginUnitSwitchedOnEvent]);

      const [{ event }] = emitted();
      expect(event.before).toEqual(householdSnapshot(makeHouseholdRow({ enabled: false })));
      expect(event.after).toEqual(householdSnapshot(makeHouseholdRow()));
      expect(event.act).toEqual(
        expect.objectContaining({ actId: 'act-1', granted: [decided(REQUIRED), decided(OPTIONAL)], refused: [] }),
      );
    });

    it('a household switch-on without config is refused when the manifest requires one and none is retained (#1150)', async () => {
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          manifestJson: householdManifest({
            household: { schema: WEBHOOK_SCHEMA, required: true },
          }) as unknown as Prisma.JsonValue,
        }),
      );

      await expect(service.switchOn(householdSwitchOn)).rejects.toBeInstanceOf(PluginUnitConfigRequiredError);
      expectNothingWritten();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    describe('a manifest with no household part (#581)', () => {
      beforeEach(() => {
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({ manifestJson: householdManifest({ household: undefined }) as unknown as Prisma.JsonValue }),
        );
      });

      it('refuses a household switch-on that sends settings, before any lock: no household holds settings for it', async () => {
        await expect(
          service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://example.test/hook' } }),
        ).rejects.toEqual(
          expect.objectContaining({
            constructor: PluginSettingsUndeclaredError,
            slug: 'acme.demo-sink',
            part: 'household',
          }),
        );
        expect(db.$transaction).not.toHaveBeenCalled();
        expectNothingWritten();
      });

      it('refuses a household switch-on that sends secrets, before any lock: no household holds secrets for it', async () => {
        await expect(service.switchOn({ ...householdSwitchOn, secrets: { token: 'k' } })).rejects.toEqual(
          expect.objectContaining({ constructor: PluginSettingsUndeclaredError, part: 'household' }),
        );
        expect(db.$transaction).not.toHaveBeenCalled();
        expectNothingWritten();
      });

      it('switches on a household that sends none, whatever its retained document: there is nothing to judge', async () => {
        householdRow = makeHouseholdRow({ enabled: false, config: { anything: 42 } });

        await expect(service.switchOn(householdSwitchOn)).resolves.toEqual(expect.objectContaining({ changed: true }));
      });
    });

    it('a household switch-on over a unit already in service changes the decisions, not the unit enablement (#1150)', async () => {
      householdRow = makeHouseholdRow();

      const result = await service.switchOn(householdSwitchOn);

      expect(db.pluginConsentAct.create).toHaveBeenCalledTimes(1);
      expect(db.pluginGrant.upsert).toHaveBeenCalledTimes(2);
      // A unit already switched on, with no document supplied, needs no
      // write: the document it holds passed the config gate (#323, #1151).
      expect(db.householdPlugin.upsert).not.toHaveBeenCalled();
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ changed: true, switchedOff: false, unit: householdRow }));
      // The unit was already on, so the act gave consent rather than
      // switching anything on (#1153).
      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginConsentGivenEvent]);

      const [{ event }] = emitted();
      expect(event.before).toEqual(householdSnapshot(makeHouseholdRow()));
      expect(event.after).toEqual(event.before);
      expect(event.act).toEqual(expect.objectContaining({ granted: [decided(REQUIRED), decided(OPTIONAL)] }));
    });

    it('a first household switch-on that refuses an optional permission is the unit switching on, listing the refusal (#1153)', async () => {
      await service.switchOn({ ...householdSwitchOn, answers: [granted(REQUIRED), denied(OPTIONAL)] });

      // Switched on comes first in the kind order, whatever the act refused.
      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginUnitSwitchedOnEvent]);
      expect(emitted()[0].event.act).toEqual(
        expect.objectContaining({ granted: [decided(REQUIRED)], refused: [decided(OPTIONAL)], switchedOff: false }),
      );
    });

    /**
     * A household unit's dormancy is worked out when read from the document
     * its unit enablement holds, so a switch-on that supplies no document is
     * judged on the one it would leave the unit holding, whether or not the
     * manifest requires configuration (#1151).
     */
    describe('the document a household unit would hold (#1151)', () => {
      /**
       * A household part `{}` and `{ webhookUrl: 42 }` both fail; the manifest
       * does not require settings. The server's `{}` conforms to its own part.
       */
      const schemaRequiringWebhook = () =>
        makePlugin({
          manifestJson: householdManifest({
            household: { schema: { ...WEBHOOK_SCHEMA, required: ['webhookUrl'] }, required: false },
          }) as unknown as Prisma.JsonValue,
        });

      beforeEach(() => {
        const plugin = schemaRequiringWebhook();

        db.plugin.findUnique.mockResolvedValue(plugin);
        // The claim's locked read holds the same server document.
        claim = claimRow({ config: plugin.config });
        standing = [
          standingGrant(REQUIRED, PluginGrantStatus.Granted),
          standingGrant(OPTIONAL, PluginGrantStatus.Granted),
        ];
      });

      it('refuses a switch-on sent again for a unit already on whose retained document no longer conforms (#1151)', async () => {
        householdRow = makeHouseholdRow({ enabled: true, config: { webhookUrl: 42 } });

        await expect(service.switchOn(householdSwitchOn)).rejects.toEqual(
          expect.objectContaining({
            constructor: PluginUnitConfigRequiredError,
            issues: [expect.objectContaining({ keyword: 'type' })],
          }),
        );
        // Refused before the act: the document is judged as soon as the unit
        // enablement is read, so no act, decision or unit write is made.
        expectNothingWritten();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('refuses a first switch-on when {} fails the schema, though the manifest does not require configuration (#1151)', async () => {
        standing = [];

        await expect(service.switchOn(householdSwitchOn)).rejects.toEqual(
          expect.objectContaining({
            constructor: PluginUnitConfigRequiredError,
            issues: [expect.objectContaining({ keyword: 'required' })],
          }),
        );
        expectNothingWritten();
      });

      it('refuses a switch-on with no document under a household schema that cannot be used before any lock is taken (#1151, #581)', async () => {
        // The read calls such a unit `unavailable`, and no settings cure it,
        // so the act refuses it before the transaction opens.
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({
            manifestJson: householdManifest({
              household: { schema: { type: 'no-such-type' }, required: false },
            }) as unknown as Prisma.JsonValue,
          }),
        );
        householdRow = makeHouseholdRow({ enabled: true, config: { webhookUrl: 'https://retained.test' } });

        await expect(service.switchOn(householdSwitchOn)).rejects.toBeInstanceOf(PluginConfigSchemaUnusableError);
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(order).toEqual([]);
        expectNothingWritten();
      });

      it('answers changed: false for a switch-on sent again when the retained document conforms (#1151)', async () => {
        householdRow = makeHouseholdRow({ enabled: true, config: { webhookUrl: 'https://retained.test' } });

        const result = await service.switchOn(householdSwitchOn);

        expect(result).toEqual({ act: null, changed: false, unit: householdRow, switchedOff: false, secrets: [] });
        expectNothingWritten();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      // A document equal to the stored one is no document: the switch-on
      // answers as one that sent none (#903).
      it('a switch-on resent with the stored document answers changed: false and records no act (#903)', async () => {
        householdRow = makeHouseholdRow({ enabled: true, config: { webhookUrl: 'https://same.test' } });

        const result = await service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://same.test' } });

        expect(result).toEqual({ act: null, changed: false, unit: householdRow, switchedOff: false, secrets: [] });
        expectNothingWritten();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('switching on with the stored document records the act and emits no config event (#903)', async () => {
        householdRow = makeHouseholdRow({ enabled: false, config: { webhookUrl: 'https://same.test' } });

        const result = await service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://same.test' } });

        expect(result.changed).toBe(true);
        expect(db.pluginConsentAct.create).toHaveBeenCalled();
        const [[{ update }]] = db.householdPlugin.upsert.mock.calls as unknown as [
          [{ update: Record<string, unknown> }],
        ];
        expect(update).toEqual({ enabled: true });
        expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginUnitSwitchedOnEvent]);
        expect(emitted()[0].event.act).toEqual(expect.objectContaining({ configWritten: false }));
      });

      it('refuses a supplied document the active schema rejects before any lock is taken, naming each issue (#323, #697)', async () => {
        // The server's settings conform here, so the household's document is
        // what is judged, and it is judged before the transaction opens.
        await expect(service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 42 } })).rejects.toEqual(
          expect.objectContaining({
            constructor: PluginConfigValidationError,
            issues: [expect.objectContaining({ keyword: 'type', path: '/webhookUrl' })],
          }),
        );
        expect(db.$transaction).not.toHaveBeenCalled();
        expect(order).toEqual([]);
        expectNothingWritten();
      });

      it('switches on with a supplied document and writes only the switch and the document (#1151)', async () => {
        householdRow = makeHouseholdRow({ enabled: false, config: { webhookUrl: 42 } });

        const result = await service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://new.test' } });

        const [[{ update }]] = db.householdPlugin.upsert.mock.calls as unknown as [
          [{ update: Record<string, unknown> }],
        ];
        expect(Object.keys(update).sort()).toEqual(['config', 'enabled']);
        expect(update).toEqual({ enabled: true, config: { webhookUrl: 'https://new.test' } });
        expect(result.unit).toEqual(
          expect.objectContaining({ enabled: true, config: { webhookUrl: 'https://new.test' } }),
        );
      });

      it('emits no dormancy event: a supplied document over one the schema rejects is one consent-given event that wrote the configuration (#1151, #1153)', async () => {
        // The held document reads as needs_configuration. Dormancy is worked
        // out when read, so the act announces only what it wrote.
        householdRow = makeHouseholdRow({ enabled: true, config: { webhookUrl: 42 } });

        const result = await service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://new.test' } });

        expect(result.changed).toBe(true);
        expect(db.householdPlugin.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ update: { enabled: true, config: { webhookUrl: 'https://new.test' } } }),
        );
        // The decisions stood and the switch was already on: the act's one
        // event records the configuration it wrote, and no configuration
        // event follows it (#1153).
        expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginConsentGivenEvent]);
        expect(emitter.emit).not.toHaveBeenCalledWith(HouseholdPluginConfigUpdatedEvent.eventName, expect.anything());
        expect(emitted()[0].event.act).toEqual(
          expect.objectContaining({ actId: 'act-1', manifestVersion: '1.2.0', configWritten: true, refused: [] }),
        );
        // The one event is the write's only audit row, so its snapshots carry
        // the document replaced and the one written (#1153).
        expect(emitted()[0].event.before).toEqual(
          expect.objectContaining({ enabled: true, config: { webhookUrl: 42 } }),
        );
        expect(emitted()[0].event.after).toEqual(
          expect.objectContaining({ enabled: true, config: { webhookUrl: 'https://new.test' } }),
        );
      });
    });

    /**
     * The rule judges the server's settings (`Plugin.config`) for every unit,
     * and reads every household and user unit `unavailable` while the active
     * schema rejects them (#697). A switch-on would leave its unit switched on
     * in that state, so every switch-on path refuses it, with or without a
     * document, before any lock is taken.
     */
    describe("the server's settings (#697)", () => {
      /** The household manifest's server part types webhookUrl as a string, so 42 is a server document it rejects. */
      const REJECTED_SERVER_DOCUMENT = { webhookUrl: 42 };

      const userSwitchOn: SwitchOnInput = {
        slug: 'acme.demo-sink',
        unit: USER_UNIT,
        actorId: 'user-1',
        manifestSha256: ACTIVE_SHA,
        answers: [granted(USER_OPTIONAL)],
      };

      const serverRefusal = expect.objectContaining({
        constructor: PluginServerSettingsRequiredError,
        pluginSlug: 'acme.demo-sink',
      });

      beforeEach(() => {
        db.plugin.findUnique.mockResolvedValue(makePlugin({ config: REJECTED_SERVER_DOCUMENT }));
      });

      it('refuses a user switch-on while the server document fails (#697)', async () => {
        await expect(service.switchOn(userSwitchOn)).rejects.toEqual(serverRefusal);
        expect(db.$transaction).not.toHaveBeenCalled();
        expectNothingWritten();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('refuses a household switch-on that sends no document while the server document fails (#697)', async () => {
        householdRow = makeHouseholdRow({ enabled: false, config: { webhookUrl: 'https://retained.test' } });

        await expect(service.switchOn(householdSwitchOn)).rejects.toEqual(serverRefusal);
        expect(db.$transaction).not.toHaveBeenCalled();
        expectNothingWritten();
      });

      it('refuses a household switch-on that sends a conforming document while the server document fails (#697)', async () => {
        // The household's document is not what reads dormant, so no document
        // it sends can cure it: only a server admin's settings write can.
        await expect(
          service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://new.test' } }),
        ).rejects.toEqual(serverRefusal);
        expect(db.$transaction).not.toHaveBeenCalled();
        expectNothingWritten();
      });

      it('refuses a switch-on of a unit already on, whose decisions already stand, so the server check precedes the nothing-changed return (#697)', async () => {
        householdRow = makeHouseholdRow({ enabled: true });
        standing = [
          standingGrant(REQUIRED, PluginGrantStatus.Granted),
          standingGrant(OPTIONAL, PluginGrantStatus.Granted),
        ];

        await expect(service.switchOn(householdSwitchOn)).rejects.toEqual(serverRefusal);
        expectNothingWritten();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it("refuses on the locked plugin row's settings when the earlier read still conformed, as after an uninstall with purge and a reinstall of the same artifact (#697, #581)", async () => {
        // The sha the claim compares does not move across that pair, so the
        // document the claim reads under its lock is the one that counts.
        db.plugin.findUnique.mockResolvedValue(makePlugin({ config: { webhookUrl: 'https://fixed.test' } }));
        claim = claimRow({ config: REJECTED_SERVER_DOCUMENT });
        householdRow = makeHouseholdRow({ enabled: true });
        standing = [
          standingGrant(REQUIRED, PluginGrantStatus.Granted),
          standingGrant(OPTIONAL, PluginGrantStatus.Granted),
        ];

        await expect(service.switchOn(householdSwitchOn)).rejects.toEqual(serverRefusal);
        expect(order).toEqual(['household lock', 'plugin claim']);
        expectNothingWritten();
        expect(emitter.emit).not.toHaveBeenCalled();

        await expect(service.switchOn(userSwitchOn)).rejects.toEqual(serverRefusal);
        expectNothingWritten();
      });

      it("refuses before judging a supplied document, so a rejected one still hears about the server's settings (#697)", async () => {
        await expect(service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 7 } })).rejects.toEqual(
          serverRefusal,
        );
      });

      it('refuses a user switch-on under a server settings schema that cannot be used (#697)', async () => {
        // The read calls a user unit `unavailable` under such a schema too, so
        // a user switch-on is refused as a household's is.
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({
            manifestJson: householdManifest({
              server: { schema: { type: 'no-such-type' } },
            }) as unknown as Prisma.JsonValue,
          }),
        );

        await expect(service.switchOn(userSwitchOn)).rejects.toBeInstanceOf(PluginConfigSchemaUnusableError);
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it('lets a toggle through, which switches no unit on, as it does for a household document that fails (#697)', async () => {
        householdRow = makeHouseholdRow({ enabled: true });

        await expect(service.toggle(householdToggle)).resolves.toEqual(expect.objectContaining({ changed: true }));
      });

      it('switches on once the server document conforms (#697)', async () => {
        db.plugin.findUnique.mockResolvedValue(makePlugin({ config: { webhookUrl: 'https://fixed.test' } }));

        await expect(service.switchOn(userSwitchOn)).resolves.toEqual(expect.objectContaining({ changed: true }));
        await expect(service.switchOn(householdSwitchOn)).resolves.toEqual(expect.objectContaining({ changed: true }));
      });
    });

    describe('plugin secrets (#581)', () => {
      const secret = (name: string) => ({ name, label: { en: name }, required: true });
      const serverRefusal = expect.objectContaining({
        constructor: PluginServerSettingsRequiredError,
        pluginSlug: 'acme.demo-sink',
      });

      /** The secret names the store answers, one answer per read, in order; each read is recorded. */
      const setNamesRead = (
        ...answers: { name: string; pluginId: string; scopeId: string; scopeType: PluginGrantScope }[][]
      ) => {
        for (const answer of answers) {
          db.pluginSecret.findMany.mockImplementationOnce((() => {
            order.push('secret names');
            return Promise.resolve(answer);
          }) as never);
        }
      };

      const withSecrets = (config: PluginSettingsOverrides) =>
        makePlugin({ manifestJson: householdManifest(config) as unknown as Prisma.JsonValue });

      it('judges the server secrets again inside the transaction, so one cleared mid-switch-on is seen (#581)', async () => {
        db.plugin.findUnique.mockResolvedValue(
          withSecrets({ server: { schema: WEBHOOK_SCHEMA, secrets: [secret('token')] } }),
        );
        householdRow = makeHouseholdRow({ enabled: false, config: {} });
        const token = { pluginId: 'plugin-1', scopeType: PluginGrantScope.Server, scopeId: '', name: 'token' };
        // Set when the request first reads it, cleared by the time the claim does.
        setNamesRead([token], []);

        await expect(service.switchOn(householdSwitchOn)).rejects.toEqual(serverRefusal);
        expect(order).toEqual(['secret names', 'household lock', 'plugin claim', 'secret names']);
        expectNothingWritten();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('refuses a switch-on before any lock while a required server secret is not set (#581)', async () => {
        db.plugin.findUnique.mockResolvedValue(
          withSecrets({ server: { schema: WEBHOOK_SCHEMA, secrets: [secret('token')] } }),
        );
        setNamesRead([]);

        await expect(service.switchOn(householdSwitchOn)).rejects.toEqual(serverRefusal);
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it('a household missing a required household secret needs configuration, whether or not the switch-on sends a document (#581)', async () => {
        db.plugin.findUnique.mockResolvedValue(
          withSecrets({ household: { schema: WEBHOOK_SCHEMA, required: false, secrets: [secret('apiKey')] } }),
        );
        const missing = expect.objectContaining({
          constructor: PluginUnitConfigRequiredError,
          issues: [expect.objectContaining({ keyword: 'secret-required', path: 'secrets.apiKey' })],
        });
        setNamesRead([], []);

        await expect(service.switchOn(householdSwitchOn)).rejects.toEqual(missing);
        await expect(
          service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://sent.test' } }),
        ).rejects.toEqual(missing);
        // The server part requires none, so the only reads are the claim's, of the household's names.
        expect(order.filter((step) => step === 'secret names')).toHaveLength(2);
        expectNothingWritten();

        setNamesRead([
          { pluginId: 'plugin-1', scopeType: PluginGrantScope.Household, scopeId: 'hh-1', name: 'apiKey' },
        ]);

        await expect(service.switchOn(householdSwitchOn)).resolves.toEqual(expect.objectContaining({ changed: true }));
      });

      it('reads no secret names for a plugin that requires none (#581)', async () => {
        await expect(service.switchOn(householdSwitchOn)).resolves.toEqual(expect.objectContaining({ changed: true }));
        expect(db.pluginSecret.findMany).not.toHaveBeenCalled();
      });
    });

    /**
     * A household switch-on is a settings write too, so it takes the
     * household's plugin secrets beside its document and writes them in the
     * act's transaction (#581). The table below answers both the claim's name
     * read and the secret service's calls the way Postgres would.
     */
    describe('secrets a household switch-on sends (#581)', () => {
      const TOKEN = 'hh-token-the-value-itself';
      const STORED_AT = new Date('2026-12-01T09:00:00.000Z');
      const WRITTEN_AT = new Date('2026-12-05T10:00:00.000Z');

      interface SecretRow {
        readonly name: string;
        readonly pluginId: string;
        readonly scopeId: string;
        readonly scopeType: PluginGrantScope;
        readonly updatedAt: Date;
      }

      interface SecretWhere {
        readonly name?: string | { readonly in: readonly string[] };
        readonly OR?: readonly { readonly scopeId: string; readonly scopeType: PluginGrantScope }[];
        readonly scopeId?: string;
        readonly scopeType?: PluginGrantScope;
      }

      const matches = (row: SecretRow, where: SecretWhere): boolean =>
        (where.scopeType === undefined || row.scopeType === where.scopeType) &&
        (where.scopeId === undefined || row.scopeId === where.scopeId) &&
        (where.OR === undefined ||
          where.OR.some((unit) => unit.scopeType === row.scopeType && unit.scopeId === row.scopeId)) &&
        (where.name === undefined ||
          (typeof where.name === 'string' ? row.name === where.name : where.name.in.includes(row.name)));

      const householdSecret = (name: string, updatedAt = STORED_AT): SecretRow => ({
        name,
        pluginId: 'plugin-1',
        scopeType: PluginGrantScope.Household,
        scopeId: 'hh-1',
        updatedAt,
      });

      let rows: SecretRow[];

      beforeEach(() => {
        rows = [];
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({
            manifestJson: householdManifest({
              household: {
                schema: WEBHOOK_SCHEMA,
                required: false,
                secrets: [
                  { name: 'token', label: 'Token', required: true },
                  { name: 'signingKey', label: 'Signing key', required: false },
                ],
              },
            }) as unknown as Prisma.JsonValue,
          }),
        );
        db.pluginSecret.findMany.mockImplementation((({ where }: { where: SecretWhere }) =>
          Promise.resolve(rows.filter((row) => matches(row, where)))) as never);
        db.pluginSecret.upsert.mockImplementation((({ create }: { create: Omit<SecretRow, 'updatedAt'> }) => {
          order.push(`secret:${create.name}`);
          rows = [...rows.filter((row) => row.name !== create.name), { ...create, updatedAt: WRITTEN_AT }];

          return Promise.resolve({ name: create.name });
        }) as never);
        db.pluginSecret.deleteMany.mockImplementation((({ where }: { where: SecretWhere }) => {
          order.push('secret cleared');
          const before = rows.length;
          rows = rows.filter((row) => !matches(row, where));

          return Promise.resolve({ count: before - rows.length });
        }) as never);
      });

      it('a switch-on that sends the missing required secret is admitted: the gate judges the names it sends (#581)', async () => {
        const result = await service.switchOn({ ...householdSwitchOn, secrets: { token: TOKEN } });

        expect(result.changed).toBe(true);
        expect(rows.map(({ name, scopeId }) => [name, scopeId])).toEqual([['token', 'hh-1']]);
        expect(result.secrets).toEqual([
          { name: 'token', set: true, updatedAt: WRITTEN_AT },
          { name: 'signingKey', set: false, updatedAt: null },
        ]);
      });

      it('a switch-on that clears a required secret is refused with a 422 before any lock (#581)', async () => {
        rows = [householdSecret('token')];
        householdRow = makeHouseholdRow({ enabled: false });

        await expect(service.switchOn({ ...householdSwitchOn, secrets: { token: null } })).rejects.toEqual(
          expect.objectContaining({
            constructor: PluginConfigValidationError,
            issues: [expect.objectContaining({ keyword: 'secret-required-clear', path: 'secrets.token' })],
          }),
        );
        expect(db.$transaction).not.toHaveBeenCalled();
        expectNothingWritten();
        expect(db.pluginSecret.deleteMany).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it('writes the secrets it sends in the act transaction, after the unit enablement (#581)', async () => {
        await service.switchOn({ ...householdSwitchOn, secrets: { signingKey: 'sk', token: TOKEN } });

        expect(order).toEqual([
          'household lock',
          'plugin claim',
          'unit read',
          'standing read',
          'act',
          `grant:${REQUIRED}`,
          `grant:${OPTIONAL}`,
          'unit',
          'secret:signingKey',
          'secret:token',
        ]);
      });

      it('a switch-on sent again with secrets over a unit already on writes them and records the act (#581)', async () => {
        rows = [householdSecret('token')];
        householdRow = makeHouseholdRow();
        standing = [
          standingGrant(REQUIRED, PluginGrantStatus.Granted),
          standingGrant(OPTIONAL, PluginGrantStatus.Granted),
        ];

        const result = await service.switchOn({ ...householdSwitchOn, secrets: { token: TOKEN } });

        // Sent again without them, it would change nothing (#903); a sent
        // secret always writes, so it is a change.
        expect(result.changed).toBe(true);
        expect(db.pluginConsentAct.create).toHaveBeenCalledTimes(1);
        expect(db.householdPlugin.upsert).not.toHaveBeenCalled();
        expect(rows).toEqual([expect.objectContaining(householdSecret('token', WRITTEN_AT))]);
        expect(emitted()).toHaveLength(1);
      });

      it('the switch-on event names the secrets it wrote with their times, never values (#581)', async () => {
        rows = [householdSecret('token')];
        householdRow = makeHouseholdRow({ enabled: false });

        await service.switchOn({ ...householdSwitchOn, secrets: { signingKey: TOKEN } });

        const [{ event }] = emitted();
        expect(event).toBeInstanceOf(PluginUnitSwitchedOnEvent);
        expect(event.before).toEqual({
          ...householdSnapshot(makeHouseholdRow({ enabled: false })),
          secrets: { token: STORED_AT.toISOString() },
        });
        expect(event.after).toEqual({
          ...householdSnapshot(makeHouseholdRow()),
          secrets: { token: STORED_AT.toISOString(), signingKey: WRITTEN_AT.toISOString() },
        });
        expect(JSON.stringify(event)).not.toContain(TOKEN);
      });

      it('a switch-on that sends no secret carries none on its event (#581)', async () => {
        rows = [householdSecret('token')];
        householdRow = makeHouseholdRow({ enabled: false });

        await service.switchOn(householdSwitchOn);

        const [{ event }] = emitted();
        expect(event.after).toEqual(householdSnapshot(makeHouseholdRow()));
        expect(db.pluginSecret.upsert).not.toHaveBeenCalled();
      });

      it("refuses the document's and the secrets' issues together in one 422, before any lock (#581)", async () => {
        const refused = service.switchOn({
          ...householdSwitchOn,
          config: { webhookUrl: 42 },
          secrets: { token: '', apiKey: 'k' },
        });

        await expect(refused).rejects.toBeInstanceOf(PluginConfigValidationError);
        const { issues } = (await refused.catch((error: unknown) => error)) as PluginConfigValidationError;
        expect(issues.map(({ path, keyword }) => [path, keyword])).toEqual([
          ['/webhookUrl', 'type'],
          ['secrets.token', 'secret-empty'],
          ['secrets.apiKey', 'secret-undeclared'],
        ]);
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      it("a toggle answers with the household's secret status beside its unit (#581)", async () => {
        rows = [householdSecret('token')];
        householdRow = makeHouseholdRow();

        const result = await service.toggle(householdToggle);

        expect(result.secrets).toEqual([
          { name: 'token', set: true, updatedAt: STORED_AT },
          { name: 'signingKey', set: false, updatedAt: null },
        ]);
      });

      describe('a switch-on over a running unit whose decisions stand', () => {
        beforeEach(() => {
          householdRow = makeHouseholdRow();
          standing = [
            standingGrant(REQUIRED, PluginGrantStatus.Granted),
            standingGrant(OPTIONAL, PluginGrantStatus.Granted),
          ];
        });

        it('that clears a set optional secret deletes it and records the act, the secret named before and gone after (#581)', async () => {
          rows = [householdSecret('token'), householdSecret('signingKey')];

          const result = await service.switchOn({ ...householdSwitchOn, secrets: { signingKey: null } });

          expect(result.changed).toBe(true);
          expect(db.pluginConsentAct.create).toHaveBeenCalledTimes(1);
          expect(db.pluginSecret.deleteMany).toHaveBeenCalledTimes(1);
          expect(rows.map(({ name }) => name)).toEqual(['token']);
          expect(result.secrets).toEqual([
            { name: 'token', set: true, updatedAt: STORED_AT },
            { name: 'signingKey', set: false, updatedAt: null },
          ]);

          const [{ event }] = emitted();
          expect(event).toBeInstanceOf(PluginConsentGivenEvent);
          expect(event.before).toEqual({
            ...householdSnapshot(makeHouseholdRow()),
            secrets: { token: STORED_AT.toISOString(), signingKey: STORED_AT.toISOString() },
          });
          expect(event.after).toEqual({
            ...householdSnapshot(makeHouseholdRow()),
            secrets: { token: STORED_AT.toISOString() },
          });
        });

        it('that clears a secret that is not set changes nothing: no act, no event, no delete (#903, #581)', async () => {
          rows = [householdSecret('token')];

          const result = await service.switchOn({ ...householdSwitchOn, secrets: { signingKey: null } });

          expect(result).toEqual(expect.objectContaining({ act: null, changed: false }));
          expect(db.pluginConsentAct.create).not.toHaveBeenCalled();
          expect(db.pluginSecret.deleteMany).not.toHaveBeenCalled();
          expect(emitter.emit).not.toHaveBeenCalled();
        });
      });

      it('reads the secret status in the act transaction, so a read that fails rolls the act back and announces nothing (#581)', async () => {
        // Only an optional secret is declared, so the claim reads no names and
        // the status read is the act's one secrets query.
        db.plugin.findUnique.mockResolvedValue(
          makePlugin({
            manifestJson: householdManifest({
              household: {
                schema: WEBHOOK_SCHEMA,
                required: false,
                secrets: [{ name: 'signingKey', label: 'Signing key', required: false }],
              },
            }) as unknown as Prisma.JsonValue,
          }),
        );
        db.$transaction.mockImplementation(async (cb) => {
          const result = await cb(db);
          order.push('commit');

          return result;
        });
        db.pluginSecret.findMany.mockRejectedValue(new Error('connection lost'));
        householdRow = makeHouseholdRow({ enabled: false });

        await expect(service.switchOn(householdSwitchOn)).rejects.toThrow('connection lost');

        expect(db.pluginSecret.findMany).toHaveBeenCalledTimes(1);
        expect(order).not.toContain('commit');
        expect(emitter.emit).not.toHaveBeenCalled();
      });
    });

    it('a first household switch-on with config writes it with the unit enablement and records it on the one switch-on event (#1150, #1153)', async () => {
      await service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://example.com' } });

      expect(db.householdPlugin.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: {
            householdId: 'hh-1',
            pluginId: 'plugin-1',
            enabled: true,
            config: { webhookUrl: 'https://example.com' },
          },
        }),
      );
      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginUnitSwitchedOnEvent]);

      const [{ event }] = emitted();
      expect(event.unit).toEqual(HOUSEHOLD_REF);
      expect(event.before).toBeNull();
      expect(event.after).toEqual({
        ...householdSnapshot(makeHouseholdRow()),
        config: { webhookUrl: 'https://example.com' },
      });
      expect(event.act).toEqual(
        expect.objectContaining({ granted: [decided(REQUIRED), decided(OPTIONAL)], configWritten: true }),
      );
    });
  });

  describe('toggle', () => {
    it('a toggle on a switched-off unit is refused (#1150)', async () => {
      householdRow = makeHouseholdRow({ enabled: false });

      await expect(service.toggle(householdToggle)).rejects.toEqual(
        expect.objectContaining({ constructor: PluginConsentActUnitOffError, scopeType: 'Household' }),
      );
      expectNothingWritten();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('a toggle on a unit with no unit enablement is refused (#1150)', async () => {
      await expect(service.toggle(householdToggle)).rejects.toBeInstanceOf(PluginConsentActUnitOffError);
      expectNothingWritten();
    });

    it('a toggle reads the switch inside its transaction, so a switch-off committed first refuses it before anything is written (#1150)', async () => {
      householdRow = makeHouseholdRow({ enabled: false });

      await expect(service.toggle(householdToggle)).rejects.toBeInstanceOf(PluginConsentActUnitOffError);
      expect(order).toEqual(['household lock', 'plugin claim', 'unit read', 'standing read']);
      expectNothingWritten();
    });

    it('lets a toggle through for a switched-on unit whose configuration no longer conforms (#1150, #1151)', async () => {
      // A toggle needs the unit's switch on, not a unit that serves: the
      // household can settle its consent decisions before it fixes the
      // configuration.
      db.plugin.findUnique.mockResolvedValue(
        makePlugin({
          manifestJson: householdManifest({
            household: { schema: { ...WEBHOOK_SCHEMA, required: ['webhookUrl'] }, required: false },
          }) as unknown as Prisma.JsonValue,
        }),
      );
      householdRow = makeHouseholdRow({ config: { webhookUrl: 42 } });

      const result = await service.toggle(householdToggle);

      expect(order).toEqual([
        'household lock',
        'plugin claim',
        'unit read',
        'standing read',
        'act',
        `grant:${OPTIONAL}`,
      ]);
      expect(db.householdPlugin.update).not.toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ changed: true, switchedOff: false, unit: householdRow }));
      expect(emitted().map(({ name }) => name)).toEqual([PluginConsentGivenEvent.eventName]);
    });

    it('a toggle granting an optional permission on a unit already on is one consent-given event whose before and after are the same snapshot (#1153)', async () => {
      // Nothing about the switch moved: the act gave consent, it did not
      // switch the unit on.
      householdRow = makeHouseholdRow();

      await service.toggle(householdToggle);

      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginConsentGivenEvent]);

      const [{ event }] = emitted();
      expect(event.unit).toEqual(HOUSEHOLD_REF);
      expect(event.before).toEqual(householdSnapshot(householdRow));
      expect(event.after).toEqual(event.before);
      expect(event.act).toEqual({
        actId: 'act-1',
        actKind: 'Toggle',
        manifestVersion: '1.2.0',
        granted: [decided(OPTIONAL)],
        refused: [],
        requiredSetRefused: false,
        switchedOff: false,
        configWritten: false,
      });
    });

    it('a toggle refusing an optional permission is one consent-refused event that refused no required permission (#1153)', async () => {
      householdRow = makeHouseholdRow();

      await service.toggle({ ...householdToggle, answers: [denied(OPTIONAL)] });

      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginConsentRefusedEvent]);

      const [{ event }] = emitted();
      expect(event.after).toEqual(event.before);
      expect(event.act).toEqual(
        expect.objectContaining({
          actKind: 'Toggle',
          granted: [],
          refused: [decided(OPTIONAL)],
          requiredSetRefused: false,
          switchedOff: false,
        }),
      );
    });
  });

  describe('review', () => {
    it('a review that refuses a required permission writes the denial and switches the unit off in one transaction, and says so (#1150)', async () => {
      householdRow = makeHouseholdRow();

      const result = await service.review(requiredRefusingReview);

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(order).toEqual([
        'household lock',
        'plugin claim',
        'unit read',
        'standing read',
        'act',
        `grant:${REQUIRED}`,
        'unit',
      ]);
      expect(db.pluginGrant.upsert).toHaveBeenCalledTimes(1);
      expect(db.pluginGrant.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ status: PluginGrantStatus.Denied }) }),
      );
      expect(db.householdPlugin.update).toHaveBeenCalledWith({ where: { id: 'hp-1' }, data: { enabled: false } });
      expect(result).toEqual(expect.objectContaining({ changed: true, switchedOff: true }));
      expect(result.unit.enabled).toBe(false);
      // One consent-refused event records both the refusal and the switch-off;
      // no separate switch-off event follows (#1153).
      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginConsentRefusedEvent]);

      const [{ event }] = emitted();
      expect(event.before).toEqual(householdSnapshot(makeHouseholdRow()));
      expect(event.after).toEqual(householdSnapshot(makeHouseholdRow({ enabled: false })));
      expect(event.after.enabled).toBe(false);
      expect(event.act).toEqual(
        expect.objectContaining({
          actId: 'act-1',
          actKind: 'Review',
          granted: [],
          refused: [decided(REQUIRED)],
          requiredSetRefused: true,
          switchedOff: true,
        }),
      );
    });

    it('a review sent again after it switched the unit off changes nothing, and still says the unit is switched off (#1150)', async () => {
      // The retry answers as its first attempt did, so a client that lost
      // the first response tells the household the same thing.
      householdRow = makeHouseholdRow({ enabled: false });
      standing = [standingGrant(REQUIRED, PluginGrantStatus.Denied)];

      const result = await service.review(requiredRefusingReview);

      expect(result).toEqual({ act: null, changed: false, unit: householdRow, switchedOff: true, secrets: [] });
      expectNothingWritten();
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('a review that refuses a required permission whose denial already stands still switches the unit off and records the act (#1150)', async () => {
      // Refused while optional, since promoted to required by an update: the
      // row already holds the denial, but the unit is still switched on.
      householdRow = makeHouseholdRow();
      standing = [standingGrant(REQUIRED, PluginGrantStatus.Denied)];

      const result = await service.review(requiredRefusingReview);

      expect(db.pluginConsentAct.create).toHaveBeenCalledTimes(1);
      expect(db.pluginGrant.upsert).toHaveBeenCalledTimes(1);
      expect(db.pluginGrant.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: expect.objectContaining({ actId: 'act-1' }) }),
      );
      expect(db.householdPlugin.update).toHaveBeenCalledWith({ where: { id: 'hp-1' }, data: { enabled: false } });
      expect(result).toEqual(expect.objectContaining({ changed: true, switchedOff: true }));
      // The row's status and risk did not change, but the act wrote it, so
      // its one event lists the refusal (#1153).
      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginConsentRefusedEvent]);
      expect(emitted()[0].event.act).toEqual(
        expect.objectContaining({ refused: [decided(REQUIRED)], requiredSetRefused: true, switchedOff: true }),
      );
    });

    it('a review that switches the unit off is refused when the unit is off and the denial does not stand yet (#1150)', async () => {
      householdRow = makeHouseholdRow({ enabled: false });

      await expect(service.review(requiredRefusingReview)).rejects.toBeInstanceOf(PluginConsentActUnitOffError);
      expectNothingWritten();
    });

    it('a staged review reads the staged manifest and records the staged version, sha and staging on the act (#1150, #1152)', async () => {
      db.plugin.findUnique.mockResolvedValue(stagedPlugin());
      claim = claimRow({ pending_sha256: STAGED_SHA, pending_staging_id: 'staging-a' });
      householdRow = makeHouseholdRow();

      const result = await service.review({
        ...householdToggle,
        manifestSha256: STAGED_SHA,
        answers: [granted(STAGED_NEW)],
      });

      expect(classifier.classify).toHaveBeenCalledWith(
        'plugin-1',
        HOUSEHOLD_UNIT,
        expect.arrayContaining([expect.objectContaining({ canonicalSlug: STAGED_NEW })]),
        { source: 'staged', client: db },
      );
      expect(db.pluginConsentAct.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          kind: 'Review',
          manifestVersion: '1.3.0',
          manifestSha256: STAGED_SHA,
          // The staging the claim read under the share lock: the one a
          // rejection deletes this act's decisions by.
          stagingId: 'staging-a',
          presentation: expect.objectContaining({ source: 'staged' }),
        }),
      });
      expect(result.changed).toBe(true);

      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginConsentGivenEvent]);
      expect(emitted()[0].event.act).toEqual(
        expect.objectContaining({ actId: 'act-1', manifestVersion: '1.3.0', granted: [decided(STAGED_NEW)] }),
      );
    });

    it('a staged review writes only the decisions it changes, so a decision that already stands keeps the act that gave it (#1152)', async () => {
      // The staged update requests two household permissions the active
      // manifest does not: one the unit decided under an earlier manifest,
      // whose decision activation kept, and one it never decided. Rejecting
      // the staging deletes the decisions whose act names it, so re-stamping
      // the kept one would take a decision the unit gave before the staging.
      const KEPT = 'read:game:public';
      const stagedWithKept = buildPluginManifest({
        version: '1.3.0',
        scope: 'household',
        permissions: {
          declares: ['manage:digest'],
          checks: [
            ...activeChecks,
            { slug: KEPT, required: false, reason: { en: 'Lists public games.' }, consentScope: 'household' },
            {
              slug: STAGED_NEW,
              required: false,
              reason: { en: 'Reads submitted feedback for the digest.' },
              consentScope: 'household',
            },
          ],
        },
      });
      db.plugin.findUnique.mockResolvedValue(
        stagedPlugin({ pendingManifestJson: stagedWithKept as unknown as Prisma.JsonValue }),
      );
      claim = claimRow({ pending_sha256: STAGED_SHA, pending_staging_id: 'staging-a' });
      householdRow = makeHouseholdRow();
      standing = [standingGrant(KEPT, PluginGrantStatus.Granted, { actId: 'act-earlier' })];

      const result = await service.review({
        ...householdToggle,
        manifestSha256: STAGED_SHA,
        answers: [granted(KEPT), granted(STAGED_NEW)],
      });

      expect(result.changed).toBe(true);
      expect(order.filter((step) => step.startsWith('grant:'))).toEqual([`grant:${STAGED_NEW}`]);
      expect(db.pluginGrant.upsert).not.toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ permissionSlug: KEPT }) }),
      );
      // The act wrote one decision, so its event lists only that one: a kept
      // answer is not written, hence not listed (#1153).
      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginConsentGivenEvent]);
      expect(emitted()[0].event.act).toEqual(
        expect.objectContaining({ actKind: 'Review', granted: [decided(STAGED_NEW)], refused: [] }),
      );
      // The act still records everything the review was shown and answered.
      expect(db.pluginConsentAct.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          stagingId: 'staging-a',
          presentation: expect.objectContaining({
            checks: expect.arrayContaining([
              expect.objectContaining({ slug: KEPT, outcome: 'granted' }),
              expect.objectContaining({ slug: STAGED_NEW, outcome: 'granted' }),
            ]),
          }),
        }),
      });
    });

    it('a staged review that changes a kept decision writes it under the staged act, so it goes with the staging if that is rejected (#1152)', async () => {
      // The staged update requests again a permission the unit refused under
      // an earlier manifest, and activation kept that refusal. Granting it
      // changes the decision, so it is written, and its row names this act,
      // which names the staging: nothing records the earlier refusal to put
      // back, so a rejection of the staging deletes it as a pre-consent.
      const KEPT = 'read:game:public';
      const stagedWithKept = buildPluginManifest({
        version: '1.3.0',
        scope: 'household',
        permissions: {
          declares: ['manage:digest'],
          checks: [
            ...activeChecks,
            { slug: KEPT, required: false, reason: { en: 'Lists public games.' }, consentScope: 'household' },
          ],
        },
      });
      db.plugin.findUnique.mockResolvedValue(
        stagedPlugin({ pendingManifestJson: stagedWithKept as unknown as Prisma.JsonValue }),
      );
      claim = claimRow({ pending_sha256: STAGED_SHA, pending_staging_id: 'staging-a' });
      householdRow = makeHouseholdRow();
      standing = [standingGrant(KEPT, PluginGrantStatus.Denied, { actId: 'act-earlier' })];

      const result = await service.review({
        ...householdToggle,
        manifestSha256: STAGED_SHA,
        answers: [granted(KEPT)],
      });

      expect(result.changed).toBe(true);
      expect(db.pluginGrant.upsert).toHaveBeenCalledTimes(1);
      expect(db.pluginGrant.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({ permissionSlug: KEPT, status: PluginGrantStatus.Granted, actId: 'act-1' }),
          update: expect.objectContaining({ status: PluginGrantStatus.Granted, actId: 'act-1' }),
        }),
      );
      expect(db.pluginConsentAct.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ kind: 'Review', manifestSha256: STAGED_SHA, stagingId: 'staging-a' }),
      });
    });

    it('a review naming a staged sha that is no longer staged is refused as stale (#1150)', async () => {
      householdRow = makeHouseholdRow();
      const stagedReview = { ...householdToggle, manifestSha256: STAGED_SHA, answers: [granted(STAGED_NEW)] };

      // Nothing staged any more: the update was approved or discarded.
      db.plugin.findUnique.mockResolvedValue(stagedPlugin({ pendingSha256: null }));
      await expect(service.review(stagedReview)).rejects.toEqual(
        expect.objectContaining({ constructor: PluginConsentActStaleError, kind: 'manifest' }),
      );

      // A different update is staged now.
      db.plugin.findUnique.mockResolvedValue(stagedPlugin({ pendingSha256: 'sha-another' }));
      await expect(service.review(stagedReview)).rejects.toEqual(
        expect.objectContaining({ constructor: PluginConsentActStaleError, kind: 'manifest' }),
      );
      expect(db.$transaction).not.toHaveBeenCalled();

      // Staged when read, replaced before the claim.
      db.plugin.findUnique.mockResolvedValue(stagedPlugin());
      claim = claimRow({ pending_sha256: 'sha-another' });
      await expect(service.review(stagedReview)).rejects.toEqual(
        expect.objectContaining({ constructor: PluginConsentActStaleError, kind: 'manifest' }),
      );
      expectNothingWritten();
    });

    it('a staged review is refused as stale when the active manifest moved under it (#1150)', async () => {
      // The staged-not-new rule judged the answers against the active manifest
      // read before the transaction, so the claim must still find that one.
      db.plugin.findUnique.mockResolvedValue(stagedPlugin());
      claim = claimRow({ installed_sha256: 'sha-reinstalled', pending_sha256: STAGED_SHA });
      householdRow = makeHouseholdRow();

      await expect(
        service.review({ ...householdToggle, manifestSha256: STAGED_SHA, answers: [granted(STAGED_NEW)] }),
      ).rejects.toEqual(expect.objectContaining({ constructor: PluginConsentActStaleError, kind: 'manifest' }));
      expectNothingWritten();
    });

    it('a staged review is refused as stale when the claim reads a staged sha with no staging id, rather than record an act that names no staging (#1152)', async () => {
      // The database keeps the staged columns all set or all null, so this
      // row cannot be reached. Recorded, the review would name no staging,
      // and rejecting the update could never find its pre-consents.
      db.plugin.findUnique.mockResolvedValue(stagedPlugin());
      claim = claimRow({ pending_sha256: STAGED_SHA, pending_staging_id: null });
      householdRow = makeHouseholdRow();

      await expect(
        service.review({ ...householdToggle, manifestSha256: STAGED_SHA, answers: [granted(STAGED_NEW)] }),
      ).rejects.toEqual(expect.objectContaining({ constructor: PluginConsentActStaleError, kind: 'manifest' }));
      expectNothingWritten();
    });
  });

  describe('events', () => {
    it('a first household switch-on is one switch-on event carrying the act, emitted only after the transaction resolves (#1150, #1153)', async () => {
      db.$transaction.mockImplementation(async (cb) => {
        const result = await cb(db);
        order.push('commit');
        return result;
      });
      emitter.emit.mockImplementation((name: string) => {
        order.push(`emit:${name}`);
        return true;
      });

      await service.switchOn(householdSwitchOn);

      // No consent decision, switch or configuration event of its own: the
      // act's outcome rides the one event (#1153).
      expect(order.slice(order.indexOf('commit'))).toEqual(['commit', `emit:${PluginUnitSwitchedOnEvent.eventName}`]);

      const [{ event }] = emitted();
      expect(event).toBeInstanceOf(PluginUnitSwitchedOnEvent);
      expect(event.unit).toEqual(HOUSEHOLD_REF);
      expect(event.before).toBeNull();
      expect(event.after).toEqual(householdSnapshot(makeHouseholdRow()));
      expect(event.act).toEqual({
        actId: 'act-1',
        actKind: 'SwitchOn',
        manifestVersion: '1.2.0',
        granted: [decided(REQUIRED), decided(OPTIONAL)],
        refused: [],
        requiredSetRefused: false,
        switchedOff: false,
        configWritten: false,
      });
    });

    it('a household switch-on with config records the write on its one event, with no configuration event (#1150, #1153)', async () => {
      await service.switchOn({ ...householdSwitchOn, config: { webhookUrl: 'https://example.com' } });

      expect(emitted().map(({ event }) => event.constructor)).toEqual([PluginUnitSwitchedOnEvent]);
      expect(emitted()[0].event.act).toEqual(expect.objectContaining({ actId: 'act-1', configWritten: true }));
    });

    it('a refused act emits nothing (#1150)', async () => {
      await expect(service.switchOn({ ...householdSwitchOn, answers: [granted(OPTIONAL)] })).rejects.toBeInstanceOf(
        PluginConsentActRequiredSetError,
      );
      expectNothingWritten();
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('deadlock', () => {
    it('does not replay the transaction when Postgres picks it as a deadlock victim (#1152)', async () => {
      // The API answers the deadlock as a retryable 409, and the client sends
      // the act again: an aborted act reaches the caller as it is.
      const victim = deadlock();
      db.$transaction.mockImplementationOnce(() => Promise.reject(victim));

      await expect(service.switchOn(householdSwitchOn)).rejects.toBe(victim);
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });
});
