import { PluginGrantScope } from '../client';
import type { PluginUnitCoordinates } from './plugin-grant.constants';
import { grantScopeCoordinatesForUnit, scopeCoordinatesOfUnit, SERVER_SCOPE_SENTINEL } from './plugin-grant.constants';

describe('scopeCoordinatesOfUnit (#67)', () => {
  it.each([
    [{ scopeType: 'Server' }, { scopeType: PluginGrantScope.Server, scopeId: SERVER_SCOPE_SENTINEL }],
    [
      { scopeType: 'Household', householdId: 'h1' },
      { scopeType: PluginGrantScope.Household, scopeId: 'h1' },
    ],
    [
      { scopeType: 'User', userId: 'u1' },
      { scopeType: PluginGrantScope.User, scopeId: 'u1' },
    ],
  ] as const)('names the %o unit by its own coordinates (#67)', (unit, coordinates) => {
    expect(scopeCoordinatesOfUnit(unit)).toEqual(coordinates);
  });

  it('writes the Server unit as the empty-string sentinel (#67)', () => {
    expect(scopeCoordinatesOfUnit({ scopeType: 'Server' }).scopeId).toBe('');
  });

  it('refuses a consent scope it does not know (#67)', () => {
    expect(() => scopeCoordinatesOfUnit({ scopeType: 'Galaxy' } as unknown as PluginUnitCoordinates)).toThrow(
      RangeError,
    );
  });
});

describe('grantScopeCoordinatesForUnit (#60)', () => {
  it.each([
    [{ scopeType: 'Server' }, [{ scopeType: PluginGrantScope.Server, scopeId: SERVER_SCOPE_SENTINEL }]],
    [
      { scopeType: 'Household', householdId: 'h1' },
      [
        { scopeType: PluginGrantScope.Server, scopeId: SERVER_SCOPE_SENTINEL },
        { scopeType: PluginGrantScope.Household, scopeId: 'h1' },
      ],
    ],
    [
      { scopeType: 'User', userId: 'u1' },
      [
        { scopeType: PluginGrantScope.Server, scopeId: SERVER_SCOPE_SENTINEL },
        { scopeType: PluginGrantScope.User, scopeId: 'u1' },
      ],
    ],
  ] as const)("reads the Server grants and the %o unit's own (#60)", (unit, coordinates) => {
    expect(grantScopeCoordinatesForUnit(unit)).toEqual(coordinates);
  });
});
