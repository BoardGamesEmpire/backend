import { PluginConsentActKind, ResourceType, RiskLevel } from '@bge/database';
import { PluginEvent } from '@boardgamesempire/plugin-contract';
import type { ConsentActOutcome, ConsentUnitChange } from './consent-unit.events';
import {
  consentActEventKind,
  PluginConsentGivenEvent,
  PluginConsentRefusedEvent,
  PluginUnitSwitchedOffEvent,
  PluginUnitSwitchedOnEvent,
} from './consent-unit.events';

const initiatedAt = new Date('2026-12-02T10:00:00.000Z');

const outcome = (overrides: Partial<ConsentActOutcome> = {}): ConsentActOutcome => ({
  actId: 'act-1',
  actKind: PluginConsentActKind.Toggle,
  manifestVersion: '1.2.0',
  granted: [{ permissionSlug: 'calendar:read', decidedRiskLevel: RiskLevel.Low }],
  refused: [],
  requiredSetRefused: false,
  switchedOff: false,
  configWritten: false,
  ...overrides,
});

const householdOn = { id: 'hp-1', householdId: 'household-1', pluginId: 'plugin-1', enabled: true };
const householdOff = { ...householdOn, enabled: false };
const userOn = { id: 'up-1', userId: 'user-1', pluginId: 'plugin-1', enabled: true };
const userOff = { ...userOn, enabled: false };
const serverOn = { id: 'plugin-1', slug: 'acme.demo-sink', enabled: true };
const serverOff = { ...serverOn, enabled: false };

const householdSwitchOn: ConsentUnitChange = { scopeType: 'Household', before: householdOff, after: householdOn };
const userSwitchOn: ConsentUnitChange = { scopeType: 'User', before: userOff, after: userOn };
const serverSwitchOn: ConsentUnitChange = { scopeType: 'Server', before: serverOff, after: serverOn };

describe('consent-unit events (#1153)', () => {
  describe('consentActEventKind', () => {
    it('names an act that switched the unit on unit_switched_on, even when it refused a permission (#1153)', () => {
      const kind = consentActEventKind({
        switchedOn: true,
        outcome: outcome({ refused: [{ permissionSlug: 'contacts:read', decidedRiskLevel: RiskLevel.Medium }] }),
      });

      expect(kind).toBe('unit_switched_on');
    });

    it('names an act flagged requiredSetRefused consent_refused, even with nothing listed as refused (#1153)', () => {
      // No recorded act takes this shape: a review that refuses a required
      // permission lists it under refused too. The case pins the order of
      // kinds, so the flag alone is enough to make the act consent_refused.
      const kind = consentActEventKind({
        switchedOn: false,
        outcome: outcome({ refused: [], requiredSetRefused: true, switchedOff: true }),
      });

      expect(kind).toBe('consent_refused');
    });

    it('names an act that refused only an optional permission consent_refused (#1153)', () => {
      const kind = consentActEventKind({
        switchedOn: false,
        outcome: outcome({ refused: [{ permissionSlug: 'contacts:read', decidedRiskLevel: RiskLevel.Medium }] }),
      });

      expect(kind).toBe('consent_refused');
    });

    it('names an act that refused nothing consent_given (#1153)', () => {
      expect(consentActEventKind({ switchedOn: false, outcome: outcome() })).toBe('consent_given');
    });
  });

  describe('subject, subject id and unit', () => {
    it.each([
      {
        label: 'a household unit',
        switchOn: householdSwitchOn,
        switchOff: { scopeType: 'Household', before: householdOn, after: householdOff } satisfies ConsentUnitChange,
        subject: ResourceType.HouseholdPlugin,
        subjectId: 'hp-1',
        unit: { scopeType: 'Household', pluginId: 'plugin-1', householdId: 'household-1' },
      },
      {
        label: 'a user unit',
        switchOn: userSwitchOn,
        switchOff: { scopeType: 'User', before: userOn, after: userOff } satisfies ConsentUnitChange,
        subject: ResourceType.UserPlugin,
        subjectId: 'up-1',
        unit: { scopeType: 'User', pluginId: 'plugin-1', userId: 'user-1' },
      },
      {
        label: 'the server unit',
        switchOn: serverSwitchOn,
        switchOff: { scopeType: 'Server', before: serverOn, after: serverOff } satisfies ConsentUnitChange,
        subject: ResourceType.Plugin,
        subjectId: 'plugin-1',
        unit: { scopeType: 'Server', pluginId: 'plugin-1', pluginSlug: 'acme.demo-sink' },
      },
    ])(
      'takes the subject of $label from its scope, and the subject id and unit from its unit enablement (#1153)',
      ({ switchOn, switchOff, subject, subjectId, unit }) => {
        const events = [
          new PluginConsentGivenEvent(switchOn, outcome(), initiatedAt),
          new PluginConsentRefusedEvent(switchOn, outcome(), initiatedAt),
          new PluginUnitSwitchedOnEvent(switchOn, null, initiatedAt),
          new PluginUnitSwitchedOffEvent(switchOff, initiatedAt),
        ];

        for (const event of events) {
          expect(event.subject).toBe(subject);
          expect(event.subjectId).toBe(subjectId);
          expect(event.unit).toEqual(unit);
        }
      },
    );
  });

  it('records a first switch-on, with no unit enablement before it, as a create (#1153)', () => {
    const event = new PluginUnitSwitchedOnEvent(
      { scopeType: 'Household', before: null, after: householdOn },
      outcome(),
      initiatedAt,
    );

    expect(event.action).toBe('create');
    expect(event.before).toBeNull();
  });

  it('records an act that changed no switch as an update with the same snapshot either side (#1153)', () => {
    const event = new PluginConsentGivenEvent(
      { scopeType: 'User', before: userOn, after: userOn },
      outcome(),
      initiatedAt,
    );

    expect(event.action).toBe('update');
    expect(event.before).toEqual(event.after);
  });

  it('carries the act outcome on the event (#1153)', () => {
    const act = outcome({ configWritten: true });
    const event = new PluginConsentGivenEvent(householdSwitchOn, act, initiatedAt);

    expect(event.act).toBe(act);
  });

  it('routes each class on its own kind (#1153)', () => {
    expect(PluginConsentGivenEvent.eventName).toBe(PluginEvent.ConsentGiven);
    expect(PluginConsentRefusedEvent.eventName).toBe(PluginEvent.ConsentRefused);
    expect(PluginUnitSwitchedOnEvent.eventName).toBe(PluginEvent.UnitSwitchedOn);
    expect(PluginUnitSwitchedOffEvent.eventName).toBe(PluginEvent.UnitSwitchedOff);
  });
});
