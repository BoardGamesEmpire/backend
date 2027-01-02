import type { Actor, AuditContextService } from '@bge/actor-context';
import {
  Action,
  PluginActivityCounter,
  PluginActivityResolution,
  PluginGrantStatus,
  ResourceType,
  RiskLevel,
} from '@bge/database';
import type { SupportedLocalesService } from '@bge/i18n';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard, ScopeComposer } from '@bge/permissions';
import type {
  PluginActivityReader,
  PluginActivityReport,
  PluginConsentActService,
  PluginConsentPresentation,
  PluginConsentPresentationService,
  PluginFeatureStateService,
  PluginFeatureUnitState,
  PluginInventoryService,
  PluginUnitLifecycleService,
} from '@bge/plugin';
import { PluginConsentActLocaleError } from '@bge/plugin';
import { ListScopeNotComposedError } from '@bge/shared';
import type { MockAbilityService } from '@bge/testing';
import { createMockAbilityService } from '@bge/testing';
import { ForbiddenException, RequestMethod } from '@nestjs/common';
import { ClsServiceManager } from 'nestjs-cls';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { pluginActivityQueryOf } from './dto';
import { UserPluginsController } from './user-plugins.controller';

const USER_ID = 'user-e2e-1';

const PRESENTATION = {
  plugin: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: true },
  manifestVersion: '1.2.0',
  source: 'active',
  checks: [],
} as unknown as PluginConsentPresentation;
const STAGED_PRESENTATION = {
  plugin: { id: 'plugin-1', slug: 'acme.demo-sink', enabled: true },
  manifestVersion: '1.3.0',
  source: 'staged',
  checks: [],
} as unknown as PluginConsentPresentation;
const UNIT_ROW = { id: 'up-1', userId: USER_ID, pluginId: 'plugin-1', enabled: true } as never;
// The user's secrets' status as the consent act service answers it (#581): names and times, no value.
const USER_SECRETS = [{ name: 'personalToken', set: false, updatedAt: null }];
const SHA = 'b'.repeat(64);
// A user's settings as the unit lifecycle reads them (#228): never a value.
const USER_SETTINGS = {
  schema: { type: 'object', properties: { digestDay: { type: 'string' } } },
  required: false,
  config: { digestDay: 'monday' },
  secrets: [
    { name: 'personalToken', label: 'Personal token', description: null, required: true, set: true, updatedAt: null },
  ],
};
const ANSWER = { permissionSlug: 'read:public_content', status: PluginGrantStatus.Granted, riskLevel: RiskLevel.Low };
const DECIDED_AT = new Date('2026-11-14T00:00:00Z');
const ACT = { id: 'act-1', kind: 'Toggle', decidedAt: DECIDED_AT, presentation: {} } as never;
const INVENTORY_PAGE = {
  rows: [
    {
      id: 'plugin-1',
      slug: 'acme.demo-sink',
      serverEnabled: true,
      unit: {
        anchored: false,
        enabled: false,
        state: 'off',
        dormancy: null,
        consent: { outstanding: [], optionalOff: [] },
      },
    },
  ],
  total: 1,
};
const FEATURE_STATE = {
  plugin: { id: 'plugin-1', slug: 'acme.demo-sink' },
  unit: { scopeType: 'User', userId: USER_ID },
  served: true,
  serverEnabled: true,
  state: 'on',
  dormancy: null,
  consent: { outstanding: [], optionalOff: [] },
  features: [],
} as unknown as PluginFeatureUnitState;
const ACTIVITY_REPORT: PluginActivityReport = {
  plugin: { id: 'plugin-1', slug: 'acme.demo-sink' },
  from: new Date('2026-11-30T00:00:00Z'),
  to: new Date('2026-12-01T00:00:00Z'),
  resolution: PluginActivityResolution.Minute,
  series: [
    {
      counter: PluginActivityCounter.Emit,
      label: 'plugin.acme.demo-sink.digest-sent',
      points: [{ at: new Date('2026-11-30T12:00:00Z'), count: 2, errors: 0, durationMsSum: 0 }],
    },
  ],
};

describe('UserPluginsController (delegation + actor-kind floor)', () => {
  let controller: UserPluginsController;
  let consentActs: jest.Mocked<Pick<PluginConsentActService, 'switchOn' | 'toggle' | 'review'>>;
  let presentation: jest.Mocked<
    Pick<PluginConsentPresentationService, 'presentForUnitBySlug' | 'presentStagedForUnitBySlug'>
  >;
  let units: jest.Mocked<Pick<PluginUnitLifecycleService, 'disableUser' | 'readUserSettings' | 'updateUserConfig'>>;
  let featureState: jest.Mocked<Pick<PluginFeatureStateService, 'resolveForUnitBySlug'>>;
  let inventory: jest.Mocked<Pick<PluginInventoryService, 'listForUser'>>;
  let activity: jest.Mocked<Pick<PluginActivityReader, 'readBySlug'>>;
  let auditContext: jest.Mocked<Pick<AuditContextService, 'getLocale' | 'getActor'>>;
  let abilityService: MockAbilityService;
  let scopeComposer: ScopeComposer;

  beforeEach(() => {
    const result = { act: ACT, changed: true, secrets: USER_SECRETS, unit: UNIT_ROW, switchedOff: false };
    consentActs = {
      switchOn: jest.fn().mockResolvedValue(result),
      toggle: jest.fn().mockResolvedValue(result),
      review: jest.fn().mockResolvedValue(result),
    };
    presentation = {
      presentForUnitBySlug: jest.fn().mockResolvedValue(PRESENTATION),
      presentStagedForUnitBySlug: jest.fn().mockResolvedValue(STAGED_PRESENTATION),
    };
    units = {
      disableUser: jest.fn().mockResolvedValue({ unit: UNIT_ROW, secrets: USER_SECRETS }),
      readUserSettings: jest.fn().mockResolvedValue(USER_SETTINGS),
      updateUserConfig: jest.fn().mockResolvedValue({ unit: UNIT_ROW, secrets: USER_SECRETS }),
    };
    featureState = { resolveForUnitBySlug: jest.fn().mockResolvedValue(FEATURE_STATE) };
    inventory = { listForUser: jest.fn().mockResolvedValue(INVENTORY_PAGE as never) };
    activity = { readBySlug: jest.fn().mockResolvedValue(ACTIVITY_REPORT) };
    auditContext = {
      getLocale: jest.fn().mockReturnValue(null),
      getActor: jest.fn().mockReturnValue({ kind: 'user', userId: USER_ID } as Actor),
    };
    abilityService = createMockAbilityService();
    // The REAL composer over the mocked ability service, so the list's ceiling
    // is composed and recorded as it is in a request.
    scopeComposer = new ScopeComposer(abilityService as never);
    controller = new UserPluginsController(
      consentActs as never,
      presentation as never,
      units as never,
      featureState as never,
      inventory as never,
      auditContext as never,
      scopeComposer,
      { getSupportedTags: () => ['en', 'de'] } as unknown as SupportedLocalesService,
      activity as never,
    );
  });

  afterEach(() => jest.clearAllMocks());

  it('consentPresentation renders the session user as the unit, locale from CLS', async () => {
    auditContext.getLocale.mockReturnValue('de-AT');

    const result = await firstValueFrom(controller.consentPresentation('acme.demo-sink'));

    expect(presentation.presentForUnitBySlug).toHaveBeenCalledWith(
      'acme.demo-sink',
      { scopeType: 'User', userId: USER_ID },
      'de-AT',
    );
    expect(result).toEqual({ presentation: PRESENTATION });
  });

  it('serves the staged consent surface when asked (#1150)', async () => {
    auditContext.getLocale.mockReturnValue('de');

    const result = await firstValueFrom(controller.consentPresentation('acme.demo-sink', { manifest: 'staged' }));

    // The user pre-consents from the staged update's consent surface.
    expect(presentation.presentStagedForUnitBySlug).toHaveBeenCalledWith(
      'acme.demo-sink',
      { scopeType: 'User', userId: USER_ID },
      'de',
    );
    expect(presentation.presentForUnitBySlug).not.toHaveBeenCalled();
    expect(result).toEqual({ presentation: STAGED_PRESENTATION });
  });

  it('an unresolved CLS locale is passed as undefined — the presentation falls back to the default locale', async () => {
    auditContext.getLocale.mockReturnValue(null);

    await firstValueFrom(controller.consentPresentation('acme.demo-sink'));

    expect(presentation.presentForUnitBySlug).toHaveBeenCalledWith(
      'acme.demo-sink',
      { scopeType: 'User', userId: USER_ID },
      undefined,
    );
  });

  // The three consent act routes (#1150): the session user is both the unit
  // and the actor, so no other user's unit is addressable.
  describe('consent acts (#1150)', () => {
    const unit = { scopeType: 'User', userId: USER_ID };
    const actBody = { id: 'act-1', kind: 'Toggle', decidedAt: DECIDED_AT };

    it('enable switches the plugin on with the unit, the actor, the sha, the answers and the locale (#1150)', async () => {
      auditContext.getLocale.mockReturnValue('de');

      const result = await firstValueFrom(
        controller.enable('acme.demo-sink', { manifestSha256: SHA, answers: [ANSWER] }),
      );

      expect(consentActs.switchOn).toHaveBeenCalledWith({
        slug: 'acme.demo-sink',
        unit,
        actorId: USER_ID,
        manifestSha256: SHA,
        answers: [ANSWER],
        locale: 'de',
      });
      // The user's secrets' status sits inside the unit, beside its
      // document (#581).
      expect(result).toEqual({
        message: expect.objectContaining({ key: 'success.plugin.enabled', args: { slug: 'acme.demo-sink' } }),
        changed: true,
        switchedOff: false,
        act: actBody,
        unit: { ...(UNIT_ROW as object), secrets: USER_SECRETS },
      });
    });

    // A user's switch-on carries their own settings, as a household's does (#228).
    it("enable passes the user's settings document and secrets to the switch-on (#228)", async () => {
      await firstValueFrom(
        controller.enable('acme.demo-sink', {
          manifestSha256: SHA,
          answers: [ANSWER],
          config: { digestDay: 'monday' },
          secrets: { personalToken: 'the-users-token' },
        }),
      );

      expect(consentActs.switchOn).toHaveBeenCalledWith(
        expect.objectContaining({
          unit,
          actorId: USER_ID,
          config: { digestDay: 'monday' },
          secrets: { personalToken: 'the-users-token' },
        }),
      );
    });

    it('toggle records one answer with the unit, the actor, the sha and the locale (#1150)', async () => {
      auditContext.getLocale.mockReturnValue('de');

      const result = await firstValueFrom(
        controller.toggleConsent('acme.demo-sink', { manifestSha256: SHA, answer: ANSWER }),
      );

      expect(consentActs.toggle).toHaveBeenCalledWith({
        slug: 'acme.demo-sink',
        unit,
        actorId: USER_ID,
        manifestSha256: SHA,
        answers: [ANSWER],
        locale: 'de',
      });
      expect(result).toEqual(
        expect.objectContaining({
          message: expect.objectContaining({
            key: 'success.plugin.consent_recorded',
            args: { slug: 'acme.demo-sink' },
          }),
        }),
      );
    });

    it('review records the answers with the unit, the actor, the sha and the locale (#1150)', async () => {
      await firstValueFrom(controller.reviewConsent('acme.demo-sink', { manifestSha256: SHA, answers: [ANSWER] }));

      expect(consentActs.review).toHaveBeenCalledWith({
        slug: 'acme.demo-sink',
        unit,
        actorId: USER_ID,
        manifestSha256: SHA,
        answers: [ANSWER],
        locale: undefined,
      });
    });

    it('a review that switched the unit off answers with the switched-off message (#1150)', async () => {
      consentActs.review.mockResolvedValue({
        act: ACT,
        changed: true,
        secrets: USER_SECRETS,
        unit: UNIT_ROW,
        switchedOff: true,
      });

      const result = await firstValueFrom(
        controller.reviewConsent('acme.demo-sink', { manifestSha256: SHA, answers: [ANSWER] }),
      );

      expect(result).toEqual(
        expect.objectContaining({
          message: expect.objectContaining({ key: 'success.plugin.consent_refused_switched_off' }),
          switchedOff: true,
        }),
      );
    });

    // The act stores what the consent surface showed, so it renders in the
    // locale the body names rather than the one this request resolved (#1301).
    it('each act renders in the supported locale the body names, not the request locale (#1301)', async () => {
      auditContext.getLocale.mockReturnValue('en');

      await firstValueFrom(controller.enable('acme.demo-sink', { manifestSha256: SHA, answers: [], locale: 'de' }));
      await firstValueFrom(
        controller.toggleConsent('acme.demo-sink', { manifestSha256: SHA, answer: ANSWER, locale: 'de' }),
      );
      await firstValueFrom(
        controller.reviewConsent('acme.demo-sink', { manifestSha256: SHA, answers: [ANSWER], locale: 'de' }),
      );

      expect(consentActs.switchOn).toHaveBeenCalledWith(expect.objectContaining({ locale: 'de' }));
      expect(consentActs.toggle).toHaveBeenCalledWith(expect.objectContaining({ locale: 'de' }));
      expect(consentActs.review).toHaveBeenCalledWith(expect.objectContaining({ locale: 'de' }));
    });

    it('each act refuses a locale the server does not support before the service is called (#1301)', () => {
      expect(() => controller.enable('acme.demo-sink', { manifestSha256: SHA, answers: [], locale: 'xx' })).toThrow(
        PluginConsentActLocaleError,
      );
      expect(() =>
        controller.toggleConsent('acme.demo-sink', { manifestSha256: SHA, answer: ANSWER, locale: 'xx' }),
      ).toThrow(PluginConsentActLocaleError);
      expect(() =>
        controller.reviewConsent('acme.demo-sink', { manifestSha256: SHA, answers: [ANSWER], locale: 'xx' }),
      ).toThrow(PluginConsentActLocaleError);
      expect(consentActs.switchOn).not.toHaveBeenCalled();
      expect(consentActs.toggle).not.toHaveBeenCalled();
      expect(consentActs.review).not.toHaveBeenCalled();
    });
  });

  it('disable addresses the session user only, and renders the unit with the shared success key', async () => {
    const disabled = await firstValueFrom(controller.disable('acme.demo-sink'));

    expect(units.disableUser).toHaveBeenCalledWith({ slug: 'acme.demo-sink', userId: USER_ID });
    expect(disabled).toEqual({
      message: expect.objectContaining({ key: 'success.plugin.disabled', args: { slug: 'acme.demo-sink' } }),
      // Your own secrets' status, inside the unit beside its settings (#581).
      unit: { ...(UNIT_ROW as object), secrets: USER_SECRETS },
    });
  });

  it('a switch-off whose secret status could not be read after it committed answers the unit without secrets (#581)', async () => {
    units.disableUser.mockResolvedValueOnce({ unit: UNIT_ROW, secrets: null });

    const disabled = await firstValueFrom(controller.disable('acme.demo-sink'));

    expect(disabled.unit).toEqual(UNIT_ROW);
  });

  // A user's own settings (#228): the session user is the unit and the actor,
  // so no other user's settings are addressable.
  describe('your own plugin settings (#228)', () => {
    it("updateConfig writes the session user's settings and answers the unit with its secrets' status", async () => {
      const result = await firstValueFrom(
        controller.updateConfig('acme.demo-sink', {
          config: { digestDay: 'monday' },
          secrets: { personalToken: 'the-users-token' },
        }),
      );

      expect(units.updateUserConfig).toHaveBeenCalledWith({
        slug: 'acme.demo-sink',
        userId: USER_ID,
        actorId: USER_ID,
        config: { digestDay: 'monday' },
        secrets: { personalToken: 'the-users-token' },
      });
      expect(result).toEqual({
        message: expect.objectContaining({ key: 'success.plugin.config_updated', args: { slug: 'acme.demo-sink' } }),
        unit: { ...(UNIT_ROW as object), secrets: USER_SECRETS },
      });
      expect(JSON.stringify(result)).not.toContain('the-users-token');
    });

    it("readSettings reads the session user's settings in the request locale and lists no value", async () => {
      auditContext.getLocale.mockReturnValue('de');

      const result = await firstValueFrom(controller.readSettings('acme.demo-sink'));

      expect(units.readUserSettings).toHaveBeenCalledWith({
        slug: 'acme.demo-sink',
        userId: USER_ID,
        actorId: USER_ID,
        locale: 'de',
      });
      expect(result).toEqual(USER_SETTINGS);
    });
  });

  it('featureStates renders the session user as the unit, locale from CLS', async () => {
    auditContext.getLocale.mockReturnValue('de');

    const result = await firstValueFrom(controller.featureStates('acme.demo-sink'));

    expect(featureState.resolveForUnitBySlug).toHaveBeenCalledWith(
      'acme.demo-sink',
      { scopeType: 'User', userId: USER_ID },
      'de',
    );
    expect(result).toEqual({ featureState: FEATURE_STATE });
  });

  // A user reads their own unit's activity only (#67): the session user is
  // the unit, so no one else's counts are addressable.
  describe('your own plugin activity (#67)', () => {
    it('reads the session user as the unit with the mapped query, and wraps the report', async () => {
      const query = { to: '2026-12-01T00:00:00Z', counter: PluginActivityCounter.DriverCall };

      const result = await firstValueFrom(controller.activity('acme.demo-sink', query));

      expect(activity.readBySlug).toHaveBeenCalledWith(
        'acme.demo-sink',
        { kind: 'unit', unit: { scopeType: 'User', userId: USER_ID } },
        pluginActivityQueryOf(query),
      );
      expect(result).toEqual({ activity: ACTIVITY_REPORT });
    });
  });

  /**
   * The actor-kind floor: no permission seed exists for deciding on this axis
   * (#59's C4 seeded server + household pairs only), so there is no ability for
   * PoliciesGuard to AND an API key against — the kind check is the floor.
   * An API key resolves to its OWNER's id everywhere else; here that would
   * let a key of ANY scope consent to third-party code on the owner's
   * behalf and mint their enablement anchor.
   */
  describe('actor-kind floor', () => {
    it.each([
      ['apiKey', { kind: 'apiKey', userId: USER_ID, apiKeyId: 'key-1' }],
      ['system', { kind: 'system', reason: 'migration' }],
      ['plugin', { kind: 'plugin', pluginId: 'plugin-1', slug: 'acme.demo-sink', unit: { scopeType: 'Server' } }],
    ] as const)('refuses a %s actor on a consent act — before the service is even asked (#1150)', (_kind, actor) => {
      auditContext.getActor.mockReturnValue(actor as unknown as Actor);

      expect(() => controller.toggleConsent('acme.demo-sink', { manifestSha256: SHA, answer: ANSWER })).toThrow(
        ForbiddenException,
      );
      expect(consentActs.toggle).not.toHaveBeenCalled();
    });

    it('refuses a non-user actor on the consent read the same way', () => {
      auditContext.getActor.mockReturnValue({ kind: 'apiKey', userId: USER_ID, apiKeyId: 'key-1' } as unknown as Actor);

      expect(() => controller.consentPresentation('acme.demo-sink')).toThrow(ForbiddenException);
      expect(presentation.presentForUnitBySlug).not.toHaveBeenCalled();
    });

    it('refuses when no actor is in context at all', () => {
      auditContext.getActor.mockReturnValue(null);

      expect(() => controller.consentPresentation('acme.demo-sink')).toThrow(ForbiddenException);
    });

    it.each([
      ['enable', () => controller.enable('acme.demo-sink', { manifestSha256: SHA, answers: [] })],
      ['reviewConsent', () => controller.reviewConsent('acme.demo-sink', { manifestSha256: SHA, answers: [ANSWER] })],
      ['disable', () => controller.disable('acme.demo-sink')],
      ['updateConfig', () => controller.updateConfig('acme.demo-sink', { config: {} })],
      ['readSettings', () => controller.readSettings('acme.demo-sink')],
      ['featureStates', () => controller.featureStates('acme.demo-sink')],
      ['activity', () => controller.activity('acme.demo-sink', {})],
    ] as const)('the floor holds on the %s route too — before the service is asked', (_name, invoke) => {
      auditContext.getActor.mockReturnValue({ kind: 'apiKey', userId: USER_ID, apiKeyId: 'key-1' } as unknown as Actor);

      expect(invoke).toThrow(ForbiddenException);
      expect(consentActs.switchOn).not.toHaveBeenCalled();
      expect(consentActs.review).not.toHaveBeenCalled();
      expect(units.disableUser).not.toHaveBeenCalled();
      expect(units.updateUserConfig).not.toHaveBeenCalled();
      expect(units.readUserSettings).not.toHaveBeenCalled();
      expect(featureState.resolveForUnitBySlug).not.toHaveBeenCalled();
      expect(activity.readBySlug).not.toHaveBeenCalled();
    });
  });

  describe('installed-plugin inventory (#354)', () => {
    const query = (overrides: Record<string, unknown> = {}) =>
      ({ page: 1, limit: 25, skip: 0, pageSize: 25, ...overrides }) as never;

    it('resolves the user from CLS and wraps the rows in the #230 envelope', async () => {
      auditContext.getLocale.mockReturnValue('de');

      const result = await firstValueFrom(controller.list(query()));

      expect(inventory.listForUser).toHaveBeenCalledWith(
        USER_ID,
        expect.objectContaining({ skip: 0, pageSize: 25 }),
        expect.any(Function),
        { includeUninstalled: undefined, locale: 'de' },
      );
      expect(result).toEqual({
        plugins: INVENTORY_PAGE.rows,
        pagination: { page: 1, limit: 25, total: 1, totalPages: 1, hasMore: false },
      });
    });

    it("hands the runtime the caller's Plugin ceiling to compose the user scope with", async () => {
      const compose = jest.spyOn(scopeComposer, 'compose');
      abilityService.getCurrentResourceConditions.mockReturnValue([{ id: 'p-1' }]);

      await firstValueFrom(controller.list(query()));
      const ceiling = inventory.listForUser.mock.calls[0]?.[2];

      expect(ceiling?.({ uninstalledAt: null })).toEqual({ uninstalledAt: null, AND: [{ id: 'p-1' }] });
      expect(compose).toHaveBeenCalledWith(ResourceType.Plugin, Action.read, { uninstalledAt: null });
    });

    // The runtime calls the ceiling, and composing it is what the envelope's
    // guard checks for. Built inside a request where nothing calls it, the
    // envelope must fail, naming the type.
    it('builds its envelope under the Plugin scope guard', async () => {
      const envelope = ClsServiceManager.getClsService().runWith({}, () => firstValueFrom(controller.list(query())));

      await expect(envelope).rejects.toThrow(ListScopeNotComposedError);
      await expect(envelope).rejects.toThrow(`intrinsic scope for '${ResourceType.Plugin}'`);
    });

    // The actor-KIND floor holds on the list too. Its policy gate checks the
    // key's ceiling, but the list exists to decide consent, which a key acting
    // as its owner cannot give.
    it('refuses a non-user actor before touching the service', () => {
      auditContext.getActor.mockReturnValue({ kind: 'apiKey', apiKeyId: 'key-1' } as unknown as Actor);

      expect(() => controller.list(query())).toThrow(ForbiddenException);
      expect(inventory.listForUser).not.toHaveBeenCalled();
    });
  });

  // Deciding on this axis has no permission seed (#59's C4 seeded only the server
  // and household pairs), so the gate is the actor KIND. The list alone reads
  // through a seed, `read:plugin:installed`, and composes a `Plugin` ceiling,
  // so it alone carries a policy gate: an actor with no rule on `Plugin` is
  // refused rather than served an empty page. Pinned both ways: no other route
  // may quietly acquire a CASL gate that would have nothing to clamp, and none
  // may skip the kind check.
  describe('gate shape', () => {
    const routes = () =>
      Object.getOwnPropertyNames(UserPluginsController.prototype).filter(
        (name) =>
          name !== 'constructor' &&
          Reflect.getMetadata('path', UserPluginsController.prototype[name as never]) !== undefined,
      );

    it('gates the list alone, on read:Plugin, with a guard of its own and none on the class', () => {
      expect(Reflect.getMetadata('__guards__', UserPluginsController)).toBeUndefined();
      expect(Reflect.getMetadata('__guards__', UserPluginsController.prototype.list)).toEqual([PoliciesGuard]);

      const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, UserPluginsController.prototype.list) as
        Array<(ability: AppAbility) => boolean> | undefined;
      expect(handlers).toHaveLength(1);
      const can = jest.fn().mockReturnValue(true);
      handlers?.[0]({ can } as unknown as AppAbility);
      expect(can).toHaveBeenCalledWith(Action.read, ResourceType.Plugin);

      for (const name of routes().filter((route) => route !== 'list')) {
        expect(Reflect.getMetadata(CHECK_POLICIES_KEY, UserPluginsController.prototype[name as never])).toBeUndefined();
      }
    });

    it('every route refuses a non-user actor', () => {
      for (const name of routes()) {
        auditContext.getActor.mockReturnValue({ kind: 'apiKey', userId: USER_ID, apiKeyId: 'k' } as unknown as Actor);

        // Each handler takes (slug) or (slug, dto) or (query); the kind check
        // runs before any of them are used, so the arguments are immaterial.
        expect(() =>
          (controller[name as keyof UserPluginsController] as (...args: unknown[]) => unknown).call(
            controller,
            'acme.demo-sink',
            { manifestSha256: SHA, answers: [ANSWER], answer: ANSWER },
          ),
        ).toThrow(ForbiddenException);
      }
    });
  });

  describe('route registration', () => {
    // Same `:slug/<literal>` discipline as PluginsController. #323 extends
    // this class; its routes join this list.
    it.each([
      ['list', '/', RequestMethod.GET],
      ['consentPresentation', ':slug/consent', RequestMethod.GET],
      ['enable', ':slug/enable', RequestMethod.POST],
      ['toggleConsent', ':slug/consent/toggle', RequestMethod.POST],
      ['reviewConsent', ':slug/consent/review', RequestMethod.POST],
      ['disable', ':slug/disable', RequestMethod.POST],
      ['updateConfig', ':slug/settings', RequestMethod.PATCH],
      ['readSettings', ':slug/settings', RequestMethod.GET],
      ['featureStates', ':slug/features', RequestMethod.GET],
      ['activity', ':slug/activity', RequestMethod.GET],
    ] as const)('binds %s to %s', (handler, path, method) => {
      expect(Reflect.getMetadata('path', UserPluginsController.prototype[handler])).toBe(path);
      expect(Reflect.getMetadata('method', UserPluginsController.prototype[handler])).toBe(method);
    });

    it('registers exactly the consent, unit-enablement, settings and activity routes, with no per-permission grant route (#1150, #67, #228)', () => {
      const handlers = Object.getOwnPropertyNames(UserPluginsController.prototype).filter(
        (name) =>
          name !== 'constructor' &&
          Reflect.getMetadata('path', UserPluginsController.prototype[name as never]) !== undefined,
      );

      expect(handlers).toEqual([
        'list',
        'consentPresentation',
        'enable',
        'toggleConsent',
        'reviewConsent',
        'disable',
        'updateConfig',
        'readSettings',
        'featureStates',
        'activity',
      ]);
    });
  });
});
