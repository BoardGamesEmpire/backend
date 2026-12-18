import { PLUGIN_UNIT_DORMANCY_CODES } from '@bge/database';
import type { ConsentOutstandingCheck } from '../consent/plugin-consent-standing.types';
import type { PluginUnitStateCode } from './plugin-unit-state';
import { derivePluginUnitState, PLUGIN_UNIT_STATE_CODES } from './plugin-unit-state';

describe('derivePluginUnitState (#1149)', () => {
  type Input = Parameters<typeof derivePluginUnitState>[0];

  const check = (overrides: Partial<ConsentOutstandingCheck> = {}): ConsentOutstandingCheck => ({
    feature: null,
    kind: 'never_asked',
    reason: 'The plugin asks for this',
    required: true,
    riskLevel: 'Low',
    slug: 'update:calendar',
    ...overrides,
  });

  // `n` required permissions the unit owes.
  const owing = (n: number): Input['standing'] => ({
    outstanding: Array.from({ length: n }, (_, index) => check({ slug: `update:calendar-${index}` })),
    optionalOff: [],
  });

  const base: Input = {
    anchored: true,
    enabled: true,
    serverEnabled: true,
    dormancy: null,
    standing: owing(0),
  };

  // Precedence, strongest first (#1149): off, unavailable,
  // needs_configuration, review_pending, on.
  it.each<[string, Input, PluginUnitStateCode]>([
    ['no unit enablement reads off even when enabled', { ...base, anchored: false, enabled: true }, 'off'],
    ['a disabled unit reads off', { ...base, enabled: false }, 'off'],
    [
      'off outranks the server switch, dormancy and outstanding consent',
      {
        anchored: true,
        enabled: false,
        serverEnabled: false,
        dormancy: 'unavailable',
        standing: owing(3),
      },
      'off',
    ],
    [
      'a stored manifest the server cannot read arrives as dormancy unavailable: the ability refuses it, so nothing runs (#1151)',
      { ...base, dormancy: 'unavailable' },
      'unavailable',
    ],
    [
      'dormancy unavailable outranks outstanding consent (#1151)',
      { ...base, dormancy: 'unavailable', standing: owing(1) },
      'unavailable',
    ],
    [
      'the server switch off reads unavailable for a switched-on, fully consented unit: nothing runs while it is off',
      { ...base, serverEnabled: false },
      'unavailable',
    ],
    [
      'the server switch off outranks a non-conforming configuration, which curing would not make run',
      { ...base, serverEnabled: false, dormancy: 'needs_configuration' },
      'unavailable',
    ],
    [
      'a non-conforming configuration reads needs_configuration even with consent outstanding',
      { ...base, dormancy: 'needs_configuration', standing: owing(1) },
      'needs_configuration',
    ],
    ['an outstanding required permission reads review_pending', { ...base, standing: owing(1) }, 'review_pending'],
    ['an enabled, conforming, fully consented unit reads on', base, 'on'],
    [
      'stale consent on an optional permission reads review_pending: the unit is asked to re-consent to it (#1661)',
      {
        ...base,
        standing: { outstanding: [], optionalOff: [check({ kind: 'risk_raised', required: false })] },
      },
      'review_pending',
    ],
    [
      'an optional permission refused or never chosen reads on: nothing is owed, only its feature is off (#1661)',
      {
        ...base,
        standing: {
          outstanding: [],
          optionalOff: [
            check({ kind: 'refused', required: false }),
            check({ kind: 'never_asked', required: false, slug: 'create:notification' }),
          ],
        },
      },
      'on',
    ],
    [
      'stale consent on an optional permission the server owns, seen from a household, reads on: only the server can answer it (#1661)',
      {
        ...base,
        standing: { outstanding: [], optionalOff: [check({ kind: 'outstanding_elsewhere', required: false })] },
      },
      'on',
    ],
    [
      'a required permission nobody can grant here reads review_pending, as any outstanding required one does (#1827)',
      { ...base, standing: { outstanding: [check({ kind: 'ungrantable' })], optionalOff: [] } },
      'review_pending',
    ],
    [
      'an optional permission nobody can grant here reads on: only its feature is off (#1827)',
      { ...base, standing: { outstanding: [], optionalOff: [check({ kind: 'ungrantable', required: false })] } },
      'on',
    ],
  ])('%s', (_label, input, expected) => {
    expect(derivePluginUnitState(input)).toBe(expected);
  });

  it.each(PLUGIN_UNIT_DORMANCY_CODES)(
    'reads off for a switched-off unit whatever its dormancy (#1151): %s',
    (dormancy) => {
      expect(derivePluginUnitState({ ...base, enabled: false, dormancy })).toBe('off');
      expect(derivePluginUnitState({ ...base, anchored: false, enabled: false, dormancy })).toBe('off');
    },
  );

  it('lists the five state codes a client can receive', () => {
    expect(PLUGIN_UNIT_STATE_CODES).toEqual(['off', 'on', 'review_pending', 'needs_configuration', 'unavailable']);
  });

  it('every dormancy code is one of the state codes (#1151)', () => {
    expect(PLUGIN_UNIT_STATE_CODES).toEqual(expect.arrayContaining([...PLUGIN_UNIT_DORMANCY_CODES]));
  });
});
