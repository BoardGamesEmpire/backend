import { PluginGrantScope, PluginGrantStatus, RiskLevel } from '@bge/database';
import type { EscalationComparatorInput } from './escalation-comparator';
import { compareForEscalations } from './escalation-comparator';
import type { GrantComparisonView, ManifestComparisonView } from './update-escalation.types';

describe('compareForEscalations', () => {
  const check = (canonicalSlug: string, consentScope: 'server' | 'household' | 'user' = 'server', required = true) => ({
    canonicalSlug,
    consentScope,
    required,
  });

  const view = (overrides: Partial<ManifestComparisonView> = {}): ManifestComparisonView => ({
    outboundDomains: [],
    updateCheckHost: null,
    writesCore: [],
    checks: [],
    ...overrides,
  });

  const grant = (overrides: Partial<GrantComparisonView> = {}): GrantComparisonView => ({
    permissionSlug: 'feedback:read',
    scopeType: PluginGrantScope.Server,
    status: PluginGrantStatus.Granted,
    decidedRiskLevel: RiskLevel.Low,
    ...overrides,
  });

  const compare = (overrides: Partial<EscalationComparatorInput> = {}) =>
    compareForEscalations({
      active: view(),
      next: view(),
      grants: [],
      currentRiskBySlug: new Map(),
      updateCheckEnabled: false,
      ...overrides,
    });

  it('reports no escalations and no gating for identical manifests', () => {
    const shared = view({
      outboundDomains: ['api.example.com'],
      writesCore: ['GameNight'],
      checks: [check('feedback:read')],
    });

    const result = compare({ active: shared, next: shared });

    expect(result.escalations).toEqual([]);
    expect(result.serverGating).toBe(false);
    expect(result.deniedRequiredSlugs).toEqual([]);
    expect(result.householdReconsentSlugs).toEqual([]);
    expect(result.serverRiskEscalatedSlugs).toEqual([]);
    expect(result.userReconsentSlugs).toEqual([]);
  });

  describe('permission escalations', () => {
    it('flags a new server-consentable check and server-gates on it', () => {
      const result = compare({ next: view({ checks: [check('feedback:read', 'server', false)] }) });

      expect(result.escalations).toEqual([
        { kind: 'new-permission', slug: 'feedback:read', consentScope: 'server', required: false },
      ]);
      expect(result.serverGating).toBe(true);
    });

    it('flags a new household check WITHOUT server-gating — its consent belongs to the units', () => {
      const result = compare({ next: view({ checks: [check('calendar:read', 'household', true)] }) });

      expect(result.serverGating).toBe(false);
      expect(result.escalations).toEqual([
        { kind: 'new-permission', slug: 'calendar:read', consentScope: 'household', required: true },
      ]);
      expect(result.householdReconsentSlugs).toEqual(['calendar:read']);
    });

    it('excludes a new OPTIONAL household check from the re-consent set', () => {
      const result = compare({ next: view({ checks: [check('calendar:read', 'household', false)] }) });

      expect(result.householdReconsentSlugs).toEqual([]);
    });

    it('flags a required promotion at household scope into the re-consent set', () => {
      const result = compare({
        active: view({ checks: [check('calendar:read', 'household', false)] }),
        next: view({ checks: [check('calendar:read', 'household', true)] }),
      });

      expect(result.escalations).toEqual([
        { kind: 'permission-promoted-to-required', slug: 'calendar:read', consentScope: 'household' },
      ]);
      expect(result.serverGating).toBe(false);
      expect(result.householdReconsentSlugs).toEqual(['calendar:read']);
    });

    it('routes a new REQUIRED user check to the user re-consent set without server-gating (#225 parity)', () => {
      const result = compare({ next: view({ checks: [check('read:user_calendar', 'user', true)] }) });

      expect(result.serverGating).toBe(false);
      expect(result.householdReconsentSlugs).toEqual([]);
      expect(result.userReconsentSlugs).toEqual(['read:user_calendar']);
    });

    it('excludes a new OPTIONAL user check from the re-consent set', () => {
      const result = compare({ next: view({ checks: [check('read:user_calendar', 'user', false)] }) });

      expect(result.userReconsentSlugs).toEqual([]);
    });

    it('flags a required promotion at user scope into the re-consent set', () => {
      const result = compare({
        active: view({ checks: [check('read:user_calendar', 'user', false)] }),
        next: view({ checks: [check('read:user_calendar', 'user', true)] }),
      });

      expect(result.escalations).toEqual([
        { kind: 'permission-promoted-to-required', slug: 'read:user_calendar', consentScope: 'user' },
      ]);
      expect(result.userReconsentSlugs).toEqual(['read:user_calendar']);
    });

    it('treats a required demotion and a removed check as narrowings', () => {
      const result = compare({
        active: view({ checks: [check('feedback:read', 'server', true), check('calendar:read', 'household', true)] }),
        next: view({ checks: [check('feedback:read', 'server', false)] }),
      });

      expect(result.escalations).toEqual([]);
      expect(result.serverGating).toBe(false);
    });
  });

  describe('risk escalation', () => {
    it('flags a grant whose current catalog risk exceeds the decided risk, and server-gates', () => {
      const result = compare({
        active: view({ checks: [check('feedback:read')] }),
        next: view({ checks: [check('feedback:read')] }),
        grants: [grant({ decidedRiskLevel: RiskLevel.Low })],
        currentRiskBySlug: new Map([['feedback:read', RiskLevel.High]]),
      });

      expect(result.escalations).toEqual([
        {
          kind: 'risk-escalated',
          slug: 'feedback:read',
          scopeType: PluginGrantScope.Server,
          decidedRiskLevel: RiskLevel.Low,
          currentRiskLevel: RiskLevel.High,
        },
      ]);
      expect(result.serverGating).toBe(true);
    });

    it('ignores equal or LOWERED current risk', () => {
      const result = compare({
        active: view({ checks: [check('feedback:read')] }),
        next: view({ checks: [check('feedback:read')] }),
        grants: [grant({ decidedRiskLevel: RiskLevel.High })],
        currentRiskBySlug: new Map([['feedback:read', RiskLevel.Medium]]),
      });

      expect(result.escalations).toEqual([]);
    });

    it('routes a HOUSEHOLD-scope escalation to the unit, not the server admin', () => {
      const result = compare({
        active: view({ checks: [check('calendar:read', 'household')] }),
        next: view({ checks: [check('calendar:read', 'household')] }),
        grants: [
          grant({
            permissionSlug: 'calendar:read',
            scopeType: PluginGrantScope.Household,
            decidedRiskLevel: RiskLevel.Low,
          }),
        ],
        currentRiskBySlug: new Map([['calendar:read', RiskLevel.High]]),
      });

      // Gating the server admin here would ask the wrong principal to
      // re-consent AND leave the household never asked.
      expect(result.serverGating).toBe(false);
      expect(result.householdReconsentSlugs).toEqual(['calendar:read']);
      expect(result.serverRiskEscalatedSlugs).toEqual([]);
    });

    it('routes a SERVER-scope escalation to the approval path so it can be re-stamped', () => {
      const result = compare({
        active: view({ checks: [check('feedback:read')] }),
        next: view({ checks: [check('feedback:read')] }),
        grants: [grant({ decidedRiskLevel: RiskLevel.Low })],
        currentRiskBySlug: new Map([['feedback:read', RiskLevel.Critical]]),
      });

      expect(result.serverGating).toBe(true);
      expect(result.serverRiskEscalatedSlugs).toEqual(['feedback:read']);
      expect(result.householdReconsentSlugs).toEqual([]);
    });

    it('does not gate on a SERVER-scope escalation of an optional permission, which approval would leave as it stands (#1336)', () => {
      // Gating here would hold every later update for approval until a
      // review act answers the decision, and approving would not answer it.
      const result = compare({
        active: view({ checks: [check('feedback:read', 'server', false)] }),
        next: view({ checks: [check('feedback:read', 'server', false)] }),
        grants: [grant({ decidedRiskLevel: RiskLevel.Low })],
        currentRiskBySlug: new Map([['feedback:read', RiskLevel.Critical]]),
      });

      expect(result.serverGating).toBe(false);
      expect(result.serverRiskEscalatedSlugs).toEqual(['feedback:read']);
    });

    it('routes a USER-scope escalation to the user units, not the server admin (#225)', () => {
      const result = compare({
        active: view({ checks: [check('read:public_content', 'user')] }),
        next: view({ checks: [check('read:public_content', 'user')] }),
        grants: [
          grant({
            permissionSlug: 'read:public_content',
            scopeType: PluginGrantScope.User,
            decidedRiskLevel: RiskLevel.Low,
          }),
        ],
        currentRiskBySlug: new Map([['read:public_content', RiskLevel.High]]),
      });

      expect(result.serverGating).toBe(false);
      expect(result.householdReconsentSlugs).toEqual([]);
      expect(result.userReconsentSlugs).toEqual(['read:public_content']);
    });

    describe('one escalation per permission, consent scope and decided risk (#1370)', () => {
      // The list is shown to a person approving the update, and one line per
      // household that consented at the same risk says the same thing again.
      const household = (decidedRiskLevel: RiskLevel) =>
        grant({ permissionSlug: 'calendar:read', scopeType: PluginGrantScope.Household, decidedRiskLevel });
      const atHousehold = view({ checks: [check('calendar:read', 'household')] });
      const raised = new Map([['calendar:read', RiskLevel.High]]);

      it('lists households that consented at the same risk once', () => {
        const result = compare({
          active: atHousehold,
          next: atHousehold,
          grants: [household(RiskLevel.Low), household(RiskLevel.Low), household(RiskLevel.Low)],
          currentRiskBySlug: raised,
        });

        expect(result.escalations).toEqual([
          {
            kind: 'risk-escalated',
            slug: 'calendar:read',
            scopeType: PluginGrantScope.Household,
            decidedRiskLevel: RiskLevel.Low,
            currentRiskLevel: RiskLevel.High,
          },
        ]);
        expect(result.householdReconsentSlugs).toEqual(['calendar:read']);
      });

      it('lists each decided risk once, in the order first seen', () => {
        const result = compare({
          active: atHousehold,
          next: atHousehold,
          grants: [household(RiskLevel.Low), household(RiskLevel.Medium), household(RiskLevel.Low)],
          currentRiskBySlug: raised,
        });

        expect(
          result.escalations.map((escalation) => escalation.kind === 'risk-escalated' && escalation.decidedRiskLevel),
        ).toEqual([RiskLevel.Low, RiskLevel.Medium]);
      });
    });

    it('ignores a DENIED row whose risk rose — a refusal confers nothing to re-consent or re-stamp', () => {
      // Optional: a denial of a required permission gates for its own reason (#1336).
      const result = compare({
        active: view({ checks: [check('feedback:read', 'server', false)] }),
        next: view({ checks: [check('feedback:read', 'server', false)] }),
        grants: [grant({ status: PluginGrantStatus.Denied, decidedRiskLevel: RiskLevel.Low })],
        currentRiskBySlug: new Map([['feedback:read', RiskLevel.Critical]]),
      });

      expect(result.escalations).toEqual([]);
      expect(result.serverGating).toBe(false);
      expect(result.serverRiskEscalatedSlugs).toEqual([]);
    });

    it('ignores grants on checks the next manifest no longer requests', () => {
      const result = compare({
        grants: [grant({ decidedRiskLevel: RiskLevel.Low })],
        currentRiskBySlug: new Map([['feedback:read', RiskLevel.Critical]]),
      });

      expect(result.escalations).toEqual([]);
    });

    it('a retained decision at a scope the next manifest does not request the permission at escalates nothing, however stale its risk (#1152)', () => {
      // Activation keeps every consent decision, so a household's decision
      // can outlive the manifests that requested the permission at household
      // scope. It confers nothing while no manifest does, and no household
      // act can answer a permission requested at user scope, so routing it
      // would ask every household for a re-consent it cannot give.
      const atUserScope = view({ checks: [check('read:public_content', 'user')] });
      const result = compare({
        active: atUserScope,
        next: atUserScope,
        grants: [
          grant({
            permissionSlug: 'read:public_content',
            scopeType: PluginGrantScope.Household,
            decidedRiskLevel: RiskLevel.Low,
          }),
        ],
        currentRiskBySlug: new Map([['read:public_content', RiskLevel.High]]),
      });

      expect(result.escalations).not.toContainEqual(expect.objectContaining({ kind: 'risk-escalated' }));
      expect(result.householdReconsentSlugs).toEqual([]);
    });

    it('a retained server decision on a permission required at another scope does not gate approval (#1152)', () => {
      // Approval re-writes only server-scope requests, so gating on this
      // decision would stage every later update for approval with nothing an
      // approval could answer.
      const atHouseholdScope = view({ checks: [check('calendar:read', 'household', true)] });
      const result = compare({
        active: atHouseholdScope,
        next: atHouseholdScope,
        grants: [grant({ permissionSlug: 'calendar:read', decidedRiskLevel: RiskLevel.Low })],
        currentRiskBySlug: new Map([['calendar:read', RiskLevel.High]]),
      });

      expect(result.serverGating).toBe(false);
      expect(result.serverRiskEscalatedSlugs).toEqual([]);
    });
  });

  describe('re-consent slug lists', () => {
    it('name a permission once when a re-requested permission is both new and risk-escalated (#1152)', () => {
      // A decision kept from an earlier manifest that requested the
      // permission at this scope counts again when the next one requests it,
      // so its stale risk escalates alongside the new request.
      const result = compare({
        next: view({ checks: [check('calendar:read', 'household', true), check('read:public_content', 'user', true)] }),
        // Two households' decisions on one permission: each escalates, and the
        // list still names the permission once.
        grants: [
          grant({ permissionSlug: 'calendar:read', scopeType: PluginGrantScope.Household }),
          grant({ permissionSlug: 'calendar:read', scopeType: PluginGrantScope.Household }),
          grant({ permissionSlug: 'read:public_content', scopeType: PluginGrantScope.User }),
        ],
        currentRiskBySlug: new Map([
          ['calendar:read', RiskLevel.High],
          ['read:public_content', RiskLevel.High],
        ]),
      });

      expect(result.escalations).toContainEqual(
        expect.objectContaining({ kind: 'new-permission', slug: 'calendar:read' }),
      );
      expect(result.escalations).toContainEqual(
        expect.objectContaining({ kind: 'risk-escalated', slug: 'calendar:read' }),
      );
      expect(result.householdReconsentSlugs).toEqual(['calendar:read']);
      expect(result.userReconsentSlugs).toEqual(['read:public_content']);
    });
  });

  describe('consent-scope changes', () => {
    it('gates the server when a permission moves household → server', () => {
      const result = compare({
        active: view({ checks: [check('calendar:read', 'household', true)] }),
        next: view({ checks: [check('calendar:read', 'server', true)] }),
      });

      expect(result.escalations).toEqual([
        { kind: 'consent-scope-changed', slug: 'calendar:read', from: 'household', to: 'server', required: true },
      ]);
      // Without this the update activates immediately, seeds no server grant,
      // and leaves no approval path that ever would.
      expect(result.serverGating).toBe(true);
      expect(result.householdReconsentSlugs).toEqual([]);
    });

    it('sends a required permission moving server → household to the units', () => {
      const result = compare({
        active: view({ checks: [check('calendar:read', 'server', true)] }),
        next: view({ checks: [check('calendar:read', 'household', true)] }),
      });

      expect(result.serverGating).toBe(false);
      expect(result.householdReconsentSlugs).toEqual(['calendar:read']);
    });

    it('a stale decision at the scope a permission moves away from escalates nothing: the next manifest does not request it there (#1152)', () => {
      const result = compare({
        active: view({ checks: [check('calendar:read', 'household', true)] }),
        next: view({ checks: [check('calendar:read', 'user', true)] }),
        grants: [
          grant({
            permissionSlug: 'calendar:read',
            scopeType: PluginGrantScope.Household,
            decidedRiskLevel: RiskLevel.Low,
          }),
        ],
        currentRiskBySlug: new Map([['calendar:read', RiskLevel.High]]),
      });

      // Asking the household for re-consent would strand it: the permission
      // is no longer a household check, so the household's consent act
      // refuses an answer on it (#1150) and the unit could never answer.
      expect(result.householdReconsentSlugs).toEqual([]);
      expect(result.userReconsentSlugs).toEqual(['calendar:read']);
      expect(result.escalations).not.toContainEqual(expect.objectContaining({ kind: 'risk-escalated' }));
    });

    it('a kept decision at the new scope of a moved permission escalates when its risk no longer covers (#1152)', () => {
      // An optional move back to household asks nothing of the household by
      // itself, so the household's decision kept from an earlier manifest
      // that requested the permission there must escalate on its own, as a
      // re-requested permission's kept decision does.
      const result = compare({
        active: view({ checks: [check('calendar:read', 'user', false)] }),
        next: view({ checks: [check('calendar:read', 'household', false)] }),
        grants: [
          grant({
            permissionSlug: 'calendar:read',
            scopeType: PluginGrantScope.Household,
            decidedRiskLevel: RiskLevel.Low,
          }),
        ],
        currentRiskBySlug: new Map([['calendar:read', RiskLevel.High]]),
      });

      expect(result.escalations).toContainEqual({
        kind: 'risk-escalated',
        slug: 'calendar:read',
        scopeType: PluginGrantScope.Household,
        decidedRiskLevel: RiskLevel.Low,
        currentRiskLevel: RiskLevel.High,
      });
      expect(result.householdReconsentSlugs).toEqual(['calendar:read']);
    });

    it('a required move whose new scope holds a stale kept decision names the permission once (#1152)', () => {
      const result = compare({
        active: view({ checks: [check('calendar:read', 'user', true)] }),
        next: view({ checks: [check('calendar:read', 'household', true)] }),
        grants: [
          grant({
            permissionSlug: 'calendar:read',
            scopeType: PluginGrantScope.Household,
            decidedRiskLevel: RiskLevel.Low,
          }),
        ],
        currentRiskBySlug: new Map([['calendar:read', RiskLevel.High]]),
      });

      expect(result.escalations).toContainEqual(
        expect.objectContaining({ kind: 'consent-scope-changed', slug: 'calendar:read', to: 'household' }),
      );
      expect(result.escalations).toContainEqual(
        expect.objectContaining({ kind: 'risk-escalated', slug: 'calendar:read' }),
      );
      expect(result.householdReconsentSlugs).toEqual(['calendar:read']);
    });

    it('does not gate the server admin on a stale SERVER grant for a permission moving away from server scope', () => {
      const result = compare({
        active: view({ checks: [check('calendar:read', 'server', true)] }),
        next: view({ checks: [check('calendar:read', 'user', true)] }),
        grants: [
          grant({
            permissionSlug: 'calendar:read',
            scopeType: PluginGrantScope.Server,
            decidedRiskLevel: RiskLevel.Low,
          }),
        ],
        currentRiskBySlug: new Map([['calendar:read', RiskLevel.High]]),
      });

      // Activation keeps that decision, and it confers nothing while the
      // permission is requested at user scope (#1152); re-approving it would
      // ask the admin to re-consent to something they are about to stop owning.
      expect(result.serverGating).toBe(false);
      expect(result.serverRiskEscalatedSlugs).toEqual([]);
      expect(result.userReconsentSlugs).toEqual(['calendar:read']);
    });

    it('still routes a risk escalation normally when the consent scope did NOT change', () => {
      const result = compare({
        active: view({ checks: [check('calendar:read', 'household', true)] }),
        next: view({ checks: [check('calendar:read', 'household', true)] }),
        grants: [
          grant({
            permissionSlug: 'calendar:read',
            scopeType: PluginGrantScope.Household,
            decidedRiskLevel: RiskLevel.Low,
          }),
        ],
        currentRiskBySlug: new Map([['calendar:read', RiskLevel.High]]),
      });

      expect(result.householdReconsentSlugs).toEqual(['calendar:read']);
      expect(result.escalations).toContainEqual(expect.objectContaining({ kind: 'risk-escalated' }));
    });

    it('sends a required permission moving to USER consent to the user units (#225 parity)', () => {
      const result = compare({
        active: view({ checks: [check('read:user_calendar', 'household', true)] }),
        next: view({ checks: [check('read:user_calendar', 'user', true)] }),
      });

      expect(result.serverGating).toBe(false);
      expect(result.householdReconsentSlugs).toEqual([]);
      expect(result.userReconsentSlugs).toEqual(['read:user_calendar']);
    });

    it('reports the move ONCE when the scope change coincides with a required promotion', () => {
      const result = compare({
        active: view({ checks: [check('calendar:read', 'household', false)] }),
        next: view({ checks: [check('calendar:read', 'server', true)] }),
      });

      expect(result.escalations).toEqual([
        { kind: 'consent-scope-changed', slug: 'calendar:read', from: 'household', to: 'server', required: true },
      ]);
    });
  });

  describe('outbound domains (#1293, #1332)', () => {
    type Entries = ManifestComparisonView['outboundDomains'];

    const compareDomains = (active: Entries, next: Entries) =>
      compare({ active: view({ outboundDomains: active }), next: view({ outboundDomains: next }) });

    const domain = (name: string) => ({ kind: 'outbound-domain-added', domain: name });
    const setting = (name: string) => ({ kind: 'outbound-domain-setting-added', setting: name });

    it.each<[string, Entries, Entries, unknown[]]>([
      ['a new domain', ['a.example.com'], ['a.example.com', 'b.example.com'], [domain('b.example.com')]],
      ['a list becoming a setting', ['a.example.com'], [{ setting: 'host' }], [setting('host')]],
      // The admin chose the setting's host; the list's is the author's choice.
      ['a setting becoming a list', [{ setting: 'host' }], ['a.example.com'], [domain('a.example.com')]],
      ['another setting', [{ setting: 'host' }], [{ setting: 'mirror' }], [setting('mirror')]],
      ['a setting named as a domain was', ['host.example'], [{ setting: 'host.example' }], [setting('host.example')]],
      ['a new port', ['a.example.com'], ['a.example.com:8443'], [domain('a.example.com:8443')]],
      ['another port', ['a.example.com:8443'], ['a.example.com:9443'], [domain('a.example.com:9443')]],
      ['a port left out', ['a.example.com:443'], ['a.example.com'], [domain('a.example.com')]],
    ])('needs approval for %s', (_label, active, next, escalations) => {
      const result = compareDomains(active, next);

      expect(result.escalations).toEqual(escalations);
      expect(result.serverGating).toBe(true);
    });

    it.each<[string, Entries, Entries]>([
      ['the same setting', [{ setting: 'host' }], [{ setting: 'host' }]],
      ['a removed domain', ['a.example.com', 'b.example.com'], ['a.example.com']],
      ['a removed setting', ['a.example.com', { setting: 'host' }], ['a.example.com']],
      ['a domain narrowed to 443', ['a.example.com'], ['a.example.com:443']],
      ['a domain narrowed to 80', ['a.example.com'], ['a.example.com:80']],
      ['another order', ['a.example.com', { setting: 'host' }], [{ setting: 'host' }, 'a.example.com']],
    ])('needs none for %s', (_label, active, next) => {
      const result = compareDomains(active, next);

      expect(result.escalations).toEqual([]);
      expect(result.serverGating).toBe(false);
    });
  });

  describe('writesCore', () => {
    it('flags each added core model and server-gates', () => {
      const result = compare({
        active: view({ writesCore: ['GameNight'] }),
        next: view({ writesCore: ['GameNight', 'Event'] }),
      });

      expect(result.escalations).toEqual([{ kind: 'writes-core-added', model: 'Event' }]);
      expect(result.serverGating).toBe(true);
    });

    it('ignores removals', () => {
      const result = compare({ active: view({ writesCore: ['GameNight'] }), next: view({ writesCore: [] }) });

      expect(result.escalations).toEqual([]);
    });
  });

  /**
   * A server-scope denial on a permission the next manifest requires is
   * reported, and it gates: approving the update grants the permission, so the
   * server admin is the one to answer it (#1336).
   */
  describe('a denied required server-scope permission', () => {
    it('lists the slug in deniedRequiredSlugs and server-gates on it, with no other escalation (#1336)', () => {
      const shared = view({ checks: [check('feedback:read', 'server', true)] });
      const result = compare({ active: shared, next: shared, grants: [grant({ status: PluginGrantStatus.Denied })] });

      expect(result.escalations).toEqual([]);
      expect(result.deniedRequiredSlugs).toEqual(['feedback:read']);
      expect(result.serverGating).toBe(true);
    });

    it('lists a denial the update makes required, alongside its promotion (#1336)', () => {
      const result = compare({
        active: view({ checks: [check('feedback:read', 'server', false)] }),
        next: view({ checks: [check('feedback:read', 'server', true)] }),
        grants: [grant({ status: PluginGrantStatus.Denied })],
      });

      expect(result.deniedRequiredSlugs).toEqual(['feedback:read']);
      expect(result.serverGating).toBe(true);
    });

    it('neither lists nor gates on a denied optional server-scope permission (#1336)', () => {
      const shared = view({ checks: [check('feedback:read', 'server', false)] });
      const result = compare({ active: shared, next: shared, grants: [grant({ status: PluginGrantStatus.Denied })] });

      expect(result.deniedRequiredSlugs).toEqual([]);
      expect(result.serverGating).toBe(false);
    });

    it('neither lists nor gates on a household-scope denial of a required permission (#1336)', () => {
      const shared = view({ checks: [check('calendar:read', 'household', true)] });
      const result = compare({
        active: shared,
        next: shared,
        grants: [
          grant({
            permissionSlug: 'calendar:read',
            scopeType: PluginGrantScope.Household,
            status: PluginGrantStatus.Denied,
          }),
        ],
      });

      expect(result.deniedRequiredSlugs).toEqual([]);
      expect(result.serverGating).toBe(false);
    });
  });

  // Turning the check on agreed to the address it then contacted, so a new one
  // is the server admin's to agree to (#1099).
  describe('the update-check host', () => {
    const at = (updateCheckHost: string | null) => view({ updateCheckHost });
    const changed = (host: string) => [{ kind: 'update-check-host-changed', host }];

    it.each([
      ['another host', 'updates.example.com', 'elsewhere.example.com'],
      ['another port', 'updates.example.com', 'updates.example.com:8443'],
      ['an address where there was none', null, 'updates.example.com'],
    ])('escalates and server-gates %s while the check is on', (_name, from, to) => {
      const result = compare({ active: at(from), next: at(to), updateCheckEnabled: true });

      expect(result.escalations).toEqual(changed(to));
      expect(result.serverGating).toBe(true);
      expect(result.householdReconsentSlugs).toEqual([]);
      expect(result.serverRiskEscalatedSlugs).toEqual([]);
      expect(result.userReconsentSlugs).toEqual([]);
    });

    it.each([
      ['the same host', 'updates.example.com', 'updates.example.com'],
      ['a removed address', 'updates.example.com', null],
      ['no address at all', null, null],
    ])('says nothing of %s', (_name, from, to) => {
      const result = compare({ active: at(from), next: at(to), updateCheckEnabled: true });

      expect(result.escalations).toEqual([]);
      expect(result.serverGating).toBe(false);
    });

    it('says nothing while the check is off', () => {
      const result = compare({ active: at('updates.example.com'), next: at('elsewhere.example.com') });

      expect(result.escalations).toEqual([]);
      expect(result.serverGating).toBe(false);
    });
  });
});
