import type { PluginUnit } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import {
  CONSENT_UNIT_BINDING_REFUSAL,
  grantScopeCoordinatesForUnit,
  PERMISSION_CATALOG,
  PluginGrantScope,
  PluginGrantStatus,
  RiskLevel,
} from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, UNIT_BOUND_RULES, UNIT_ID_OFF_ID_COLUMN_RULES } from '@bge/testing';
import type { NormalizedPermissionRequest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { unitConsumesConsentScope, unitOwnsConsentScope } from './consent-classification.types';
import { PluginConsentCheckClassifier } from './plugin-consent-check-classifier.service';

describe('consent scope predicates', () => {
  const SERVER: PluginUnit = { scopeType: 'Server' };
  const HOUSEHOLD: PluginUnit = { scopeType: 'Household', householdId: 'hh-1' };
  const USER: PluginUnit = { scopeType: 'User', userId: 'u-1' };

  it('unitOwnsConsentScope is the exact axis match', () => {
    expect(unitOwnsConsentScope('server', SERVER)).toBe(true);
    expect(unitOwnsConsentScope('household', SERVER)).toBe(false);
    expect(unitOwnsConsentScope('household', HOUSEHOLD)).toBe(true);
    expect(unitOwnsConsentScope('user', HOUSEHOLD)).toBe(false);
    expect(unitOwnsConsentScope('user', USER)).toBe(true);
    expect(unitOwnsConsentScope('server', USER)).toBe(false);
  });

  it("unitConsumesConsentScope adds server checks to every unit, mirroring the read path's grant scoping", () => {
    expect(unitConsumesConsentScope('server', HOUSEHOLD)).toBe(true);
    expect(unitConsumesConsentScope('server', USER)).toBe(true);
    expect(unitConsumesConsentScope('household', HOUSEHOLD)).toBe(true);
    expect(unitConsumesConsentScope('household', USER)).toBe(false);
    expect(unitConsumesConsentScope('user', SERVER)).toBe(false);
  });
});

describe('PluginConsentCheckClassifier', () => {
  const HOUSEHOLD_UNIT: PluginUnit = { scopeType: 'Household', householdId: 'hh-1' };

  const check = (
    canonicalSlug: string,
    overrides: Partial<NormalizedPermissionRequest> = {},
  ): NormalizedPermissionRequest => ({
    slug: canonicalSlug,
    required: false,
    reason: { en: 'Because the spec says so.' },
    consentScope: 'household',
    origin: 'core',
    canonicalSlug,
    ...overrides,
  });

  const OWN_CANONICAL = 'plugin|acme.demo-sink|read:digest';

  let db: MockDatabaseService;
  let classifier: PluginConsentCheckClassifier;

  beforeEach(() => {
    db = createMockDatabaseService();
    db.pluginGrant.findMany.mockResolvedValue([] as never);
    db.permission.findMany.mockResolvedValue([] as never);
    db.pluginPermission.findMany.mockResolvedValue([] as never);

    classifier = new PluginConsentCheckClassifier(db as unknown as DatabaseService);
  });

  afterEach(() => jest.clearAllMocks());

  it('answers nothing for no checks — and runs no queries', async () => {
    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, []);

    expect(result.decisions.size).toBe(0);
    expect(result.currentRiskBySlug.size).toBe(0);
    expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
    expect(db.permission.findMany).not.toHaveBeenCalled();
  });

  it('classifies only unit-addressable checks, but reports catalog risk for every check', async () => {
    db.permission.findMany.mockResolvedValue([
      { slug: 'feedback:read', riskLevel: RiskLevel.Low, subject: 'Feedback' },
      { slug: 'create:notification', riskLevel: RiskLevel.Medium, subject: 'Notification' },
      { slug: 'read:public_content', riskLevel: RiskLevel.High, subject: 'Content' },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [
      check('feedback:read', { consentScope: 'server' }),
      check('create:notification'),
      check('read:public_content', { consentScope: 'user' }),
    ]);

    expect([...result.decisions.keys()].sort()).toEqual(['create:notification', 'feedback:read']);
    expect(result.currentRiskBySlug.get('read:public_content')).toBe(RiskLevel.High);
    expect(db.pluginGrant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: grantScopeCoordinatesForUnit(HOUSEHOLD_UNIT),
          permissionSlug: { in: ['feedback:read', 'create:notification'] },
        }),
      }),
    );
  });

  it('skips the grant query entirely when nothing is addressable, still loading the catalog', async () => {
    db.permission.findMany.mockResolvedValue([
      { slug: 'read:public_content', riskLevel: RiskLevel.Low, subject: 'Content' },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [
      check('read:public_content', { consentScope: 'user' }),
    ]);

    expect(result.decisions.size).toBe(0);
    expect(result.currentRiskBySlug.get('read:public_content')).toBe(RiskLevel.Low);
    expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
    expect(db.permission.findMany).toHaveBeenCalled();
  });

  it('a missing row is pending with no decided risk', async () => {
    db.permission.findMany.mockResolvedValue([
      { slug: 'create:notification', riskLevel: RiskLevel.Low, subject: 'Notification' },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('create:notification')]);

    expect(result.decisions.get('create:notification')).toEqual({
      decision: 'pending',
      decidedRiskLevel: null,
      staleRisk: false,
      ungrantable: 'unbound_unit_scope',
    });
  });

  it('a Denied row is durable refusal, carrying its decided risk', async () => {
    db.permission.findMany.mockResolvedValue([
      { slug: 'create:notification', riskLevel: RiskLevel.Low, subject: 'Notification' },
    ] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'create:notification',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Denied,
        decidedRiskLevel: RiskLevel.Low,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('create:notification')]);

    expect(result.decisions.get('create:notification')).toEqual({
      decision: 'denied',
      decidedRiskLevel: RiskLevel.Low,
      staleRisk: false,
      ungrantable: 'unbound_unit_scope',
    });
  });

  it('a covering Granted row confers', async () => {
    db.permission.findMany.mockResolvedValue([
      {
        slug: 'create:notification',
        riskLevel: RiskLevel.Low,
        ...UNIT_BOUND_RULES.Household,
      },
    ] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'create:notification',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Low,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('create:notification')]);

    expect(result.decisions.get('create:notification')).toEqual({
      decision: 'granted',
      decidedRiskLevel: RiskLevel.Low,
      staleRisk: false,
      ungrantable: null,
    });
  });

  it('a Granted row at stale risk is pending with staleRisk marked — consent must be re-made at the current classification', async () => {
    db.permission.findMany.mockResolvedValue([
      {
        slug: 'create:notification',
        riskLevel: RiskLevel.High,
        ...UNIT_BOUND_RULES.Household,
      },
    ] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'create:notification',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Low,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('create:notification')]);

    expect(result.decisions.get('create:notification')).toEqual({
      decision: 'pending',
      decidedRiskLevel: RiskLevel.Low,
      staleRisk: true,
      ungrantable: null,
    });
  });

  it('a Granted unit-scope row over a CONDITION-FREE permission reports pending — nothing bounds it to the unit', async () => {
    // Mirrors the ability read path (#60): the grant confers nothing, and
    // it is NOT marked stale — re-consent cannot fix a structural gap.
    db.permission.findMany.mockResolvedValue([
      { slug: 'create:notification', riskLevel: RiskLevel.Low, subject: 'Notification', conditions: null },
    ] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'create:notification',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Low,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('create:notification')]);

    expect(result.decisions.get('create:notification')).toEqual({
      decision: 'pending',
      decidedRiskLevel: RiskLevel.Low,
      staleRisk: false,
      ungrantable: 'unbound_unit_scope',
    });
  });

  describe('a Granted unit-scope row over a FIXED-CONDITION permission reports pending — fixed conditions bind no unit (#591)', () => {
    // A fixed filter reaches every matching row install-wide, so the read
    // path confers nothing, and re-consent cannot fix that: not stale.
    const USER_UNIT: PluginUnit = { scopeType: 'User', userId: 'u-1' };

    it.each([
      ['update:household:restore', 'household'],
      ['update:household:restore', 'user'],
      ['update:household:restore:administer', 'household'],
      ['update:household:restore:administer', 'user'],
      ['create:event', 'household'],
      ['create:event', 'user'],
    ] as const)('%s at %s scope', async (slug, consentScope) => {
      await expect(classifyGranted(slug, consentScope)).resolves.toEqual({
        decision: 'pending',
        decidedRiskLevel: RiskLevel.Low,
        staleRisk: false,
        ungrantable: 'unbound_unit_scope',
      });
    });

    it.each(['household', 'user'] as const)(
      'the same Granted row over an allowlisted public read confers at %s scope',
      async (consentScope) => {
        await expect(classifyGranted('read:game:public', consentScope)).resolves.toEqual({
          decision: 'granted',
          decidedRiskLevel: RiskLevel.Low,
          staleRisk: false,
          ungrantable: null,
        });
      },
    );

    // The unit's id on a field that holds no unit id binds nothing, directly
    // or through a relation filter, so its Granted row confers nothing (#994).
    describe('a Granted row with the unit id off its id columns', () => {
      let warn: jest.SpyInstance | undefined;

      afterEach(() => warn?.mockRestore());

      it.each(
        (['household', 'user'] as const).flatMap((consentScope) =>
          UNIT_ID_OFF_ID_COLUMN_RULES[consentScope === 'household' ? 'Household' : 'User'].map((rule) => ({
            consentScope,
            ...rule,
          })),
        ),
      )(
        "refuses the consent unit's id on $label at $consentScope scope (#994)",
        async ({ consentScope, subject, conditions }) => {
          warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
          const slug = 'read:household_member';
          db.permission.findMany.mockResolvedValue([{ slug, riskLevel: RiskLevel.Low, subject, conditions }] as never);
          db.pluginGrant.findMany.mockResolvedValue([
            {
              permissionSlug: slug,
              scopeType: consentScope === 'household' ? PluginGrantScope.Household : PluginGrantScope.User,
              status: PluginGrantStatus.Granted,
              decidedRiskLevel: RiskLevel.Low,
            },
          ] as never);

          const result = await classifier.classify('plg_1', consentScope === 'household' ? HOUSEHOLD_UNIT : USER_UNIT, [
            check(slug, { consentScope }),
          ]);

          expect(result.decisions.get(slug)).toEqual({
            decision: 'pending',
            decidedRiskLevel: RiskLevel.Low,
            staleRisk: false,
            ungrantable: 'unbound_unit_scope',
          });
          expect(warn).toHaveBeenCalledWith(expect.stringContaining(CONSENT_UNIT_BINDING_REFUSAL));
        },
      );
    });

    /** One Granted Low row at the unit's own scope over `slug`, carrying its real catalog rule. */
    async function classifyGranted(slug: string, consentScope: 'household' | 'user') {
      const entry = PERMISSION_CATALOG.find((permission) => permission.slug === slug);
      expect(entry).toBeDefined();
      db.permission.findMany.mockResolvedValue([
        {
          slug,
          riskLevel: RiskLevel.Low,
          action: entry?.action,
          subject: entry?.subject,
          fields: entry?.fields ?? [],
          conditions: entry?.conditions,
          inverted: false,
        },
      ] as never);
      db.pluginGrant.findMany.mockResolvedValue([
        {
          permissionSlug: slug,
          scopeType: consentScope === 'household' ? PluginGrantScope.Household : PluginGrantScope.User,
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Low,
        },
      ] as never);

      const result = await classifier.classify('plg_1', consentScope === 'household' ? HOUSEHOLD_UNIT : USER_UNIT, [
        check(slug, { consentScope }),
      ]);

      return result.decisions.get(slug);
    }
  });

  it('a subject drifted to the all wildcard demotes a Granted row to pending, NOT stale (the wildcard re-check)', async () => {
    db.permission.findMany.mockResolvedValue([
      { slug: 'create:notification', riskLevel: RiskLevel.Low, subject: 'all' },
    ] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'create:notification',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Low,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('create:notification')]);

    expect(result.decisions.get('create:notification')).toEqual({
      decision: 'pending',
      decidedRiskLevel: RiskLevel.Low,
      staleRisk: false,
      ungrantable: 'wildcard_subject',
    });
  });

  // A plugin's ability denies the attendance-only types after every allow, so
  // a Granted row there confers nothing, and no consent could change it.
  it('a Granted row on an attendance-only type is pending and categorically excluded (#1543)', async () => {
    db.permission.findMany.mockResolvedValue([
      { slug: 'read:event_chat_message', riskLevel: RiskLevel.Medium, subject: 'EventChatMessage' },
    ] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'read:event_chat_message',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Medium,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('read:event_chat_message')]);

    expect(result.decisions.get('read:event_chat_message')).toEqual({
      decision: 'pending',
      decidedRiskLevel: RiskLevel.Medium,
      staleRisk: false,
      ungrantable: 'categorical_exclusion',
    });
  });

  // A plugin reaches no play note, so a Granted row there confers nothing, and
  // an operator hears that the permission moved after consent.
  it('a Granted row on play notes is pending and categorically excluded, and warned (#2011)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    db.permission.findMany.mockResolvedValue([
      { slug: 'read:play_note:people', riskLevel: RiskLevel.Low, subject: 'PlayNote' },
    ] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'read:play_note:people',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Low,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('read:play_note:people')]);

    expect(result.decisions.get('read:play_note:people')).toEqual({
      decision: 'pending',
      decidedRiskLevel: RiskLevel.Low,
      staleRisk: false,
      ungrantable: 'categorical_exclusion',
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/'read:play_note:people'.*play notes/));
    warn.mockRestore();
  });

  // No consent confers plugin administration: a plugin holding it could
  // approve grants for itself. Install refuses the request, so a Granted row
  // here means the permission or the manifest changed after consent (#1206).
  it('a Granted row on plugin administration is pending and categorically excluded, and warned (#1206)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    db.permission.findMany.mockResolvedValue([
      { slug: 'manage:plugin', riskLevel: RiskLevel.Critical, action: 'manage', subject: 'Plugin', conditions: null },
    ] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'manage:plugin',
        scopeType: PluginGrantScope.Server,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Critical,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [
      check('manage:plugin', { consentScope: 'server' }),
    ]);

    expect(result.decisions.get('manage:plugin')).toEqual({
      decision: 'pending',
      decidedRiskLevel: RiskLevel.Critical,
      staleRisk: false,
      ungrantable: 'categorical_exclusion',
    });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("'manage:plugin'"));
    warn.mockRestore();
  });

  it('warns about a Granted row on an attendance-only type, as about every other drift (#1206)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    db.permission.findMany.mockResolvedValue([
      { slug: 'read:event_chat_message', riskLevel: RiskLevel.Medium, subject: 'EventChatMessage' },
    ] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'read:event_chat_message',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Medium,
      },
    ] as never);

    await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('read:event_chat_message')]);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("'read:event_chat_message'"));
    warn.mockRestore();
  });

  it('a Granted row whose catalog row vanished confers nothing (mirrors the ability read path)', async () => {
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'create:notification',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Low,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('create:notification')]);

    expect(result.decisions.get('create:notification')).toEqual({
      decision: 'pending',
      decidedRiskLevel: RiskLevel.Low,
      staleRisk: false,
      ungrantable: 'no_catalog_row',
    });
    expect(result.currentRiskBySlug.has('create:notification')).toBe(false);
  });

  it('own-namespace risk is read fresh from the PluginPermission catalog, not assumed Low', async () => {
    db.pluginPermission.findMany.mockResolvedValue([{ slug: OWN_CANONICAL, riskLevel: RiskLevel.High }] as never);
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: OWN_CANONICAL,
        scopeType: PluginGrantScope.Server,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Low,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [
      check(OWN_CANONICAL, { consentScope: 'server', origin: 'plugin', slug: 'read:digest' }),
    ]);

    expect(result.decisions.get(OWN_CANONICAL)).toEqual({
      decision: 'pending',
      decidedRiskLevel: RiskLevel.Low,
      staleRisk: true,
      ungrantable: null,
    });
    expect(db.pluginPermission.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ pluginId: 'plg_1' }) }),
    );
  });

  it('a row parked at the WRONG scope never answers for a check — decisions key on the deciding scope', async () => {
    db.permission.findMany.mockResolvedValue([
      { slug: 'feedback:read', riskLevel: RiskLevel.Low, subject: 'Feedback' },
    ] as never);
    // Server-consented check; the only row sits at Household scope.
    db.pluginGrant.findMany.mockResolvedValue([
      {
        permissionSlug: 'feedback:read',
        scopeType: PluginGrantScope.Household,
        status: PluginGrantStatus.Granted,
        decidedRiskLevel: RiskLevel.Low,
      },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [
      check('feedback:read', { consentScope: 'server' }),
    ]);

    expect(result.decisions.get('feedback:read')).toEqual({
      decision: 'pending',
      decidedRiskLevel: null,
      staleRisk: false,
      ungrantable: null,
    });
  });

  it('reports why a requested permission cannot be granted, whether or not a decision exists (#1150)', async () => {
    // No conditions: nothing binds the household, so no consent decision can
    // make this grantable, and none exists yet.
    db.permission.findMany.mockResolvedValue([
      { slug: 'create:notification', riskLevel: RiskLevel.Low, subject: 'Notification', conditions: null },
    ] as never);

    const result = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [check('create:notification')]);

    expect(result.decisions.get('create:notification')).toEqual({
      decision: 'pending',
      decidedRiskLevel: null,
      staleRisk: false,
      ungrantable: 'unbound_unit_scope',
    });
  });

  it('judges a declared permission without a catalog row against the manifest source it is handed (#1150)', async () => {
    const declared = check(OWN_CANONICAL, { origin: 'plugin' });

    const active = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [declared]);
    const staged = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [declared], { source: 'staged' });

    expect(active.decisions.get(OWN_CANONICAL)?.ungrantable).toBe('no_catalog_row');
    expect(staged.decisions.get(OWN_CANONICAL)?.ungrantable).toBeNull();
  });

  describe('a pre-consent on a declared permission the staged update adds, before activation creates its catalog row (#1150)', () => {
    const declared = check(OWN_CANONICAL, { origin: 'plugin' });

    beforeEach(() => {
      db.pluginGrant.findMany.mockResolvedValue([
        {
          permissionSlug: OWN_CANONICAL,
          scopeType: PluginGrantScope.Household,
          status: PluginGrantStatus.Granted,
          decidedRiskLevel: RiskLevel.Low,
        },
      ] as never);
    });

    it('reads granted under the staged source, judged against the Low a declared permission is locked to (#1150)', async () => {
      const staged = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [declared], { source: 'staged' });

      expect(staged.decisions.get(OWN_CANONICAL)).toEqual({
        decision: 'granted',
        decidedRiskLevel: RiskLevel.Low,
        staleRisk: false,
        ungrantable: null,
      });
    });

    it('still reads pending under the active source, where a missing declared row confers nothing (#1150)', async () => {
      const active = await classifier.classify('plg_1', HOUSEHOLD_UNIT, [declared]);

      expect(active.decisions.get(OWN_CANONICAL)).toEqual({
        decision: 'pending',
        decidedRiskLevel: RiskLevel.Low,
        staleRisk: false,
        ungrantable: 'no_catalog_row',
      });
    });
  });

  it('reads the catalog and the decisions through the client it is handed (#1150)', async () => {
    const other = createMockDatabaseService();
    other.pluginGrant.findMany.mockResolvedValue([] as never);
    other.permission.findMany.mockResolvedValue([] as never);
    other.pluginPermission.findMany.mockResolvedValue([] as never);

    await classifier.classify(
      'plg_1',
      HOUSEHOLD_UNIT,
      [check('create:notification'), check(OWN_CANONICAL, { origin: 'plugin' })],
      { client: other as unknown as DatabaseService },
    );

    expect(other.pluginGrant.findMany).toHaveBeenCalled();
    expect(other.permission.findMany).toHaveBeenCalled();
    expect(other.pluginPermission.findMany).toHaveBeenCalled();
    expect(db.pluginGrant.findMany).not.toHaveBeenCalled();
    expect(db.permission.findMany).not.toHaveBeenCalled();
    expect(db.pluginPermission.findMany).not.toHaveBeenCalled();
  });
});
