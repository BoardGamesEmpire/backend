import { PluginGrantScope } from '../client';
import type { PluginUnitCoordinates } from './plugin-grant.constants';
import { loadSetSecretNames } from './plugin-secret-names';

describe('loadSetSecretNames (#581)', () => {
  const findMany = jest.fn();
  const db = { pluginSecret: { findMany } } as unknown as Parameters<typeof loadSetSecretNames>[0];

  const SERVER: PluginUnitCoordinates = { scopeType: 'Server' };
  const HOUSEHOLD: PluginUnitCoordinates = { scopeType: 'Household', householdId: 'household-1' };
  const OTHER_HOUSEHOLD: PluginUnitCoordinates = { scopeType: 'Household', householdId: 'household-2' };
  const USER: PluginUnitCoordinates = { scopeType: 'User', userId: 'user-1' };

  beforeEach(() => {
    findMany.mockReset();
  });

  it('reads several units and plugins in one query that selects no ciphertext (#581)', async () => {
    findMany.mockResolvedValue([]);

    await loadSetSecretNames(db, { pluginIds: ['plugin-1', 'plugin-2'], units: [SERVER, HOUSEHOLD, USER] });

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith({
      where: {
        pluginId: { in: ['plugin-1', 'plugin-2'] },
        OR: [
          { scopeType: PluginGrantScope.Server, scopeId: '' },
          { scopeType: PluginGrantScope.Household, scopeId: 'household-1' },
          { scopeType: PluginGrantScope.User, scopeId: 'user-1' },
        ],
      },
      select: { pluginId: true, scopeType: true, scopeId: true, name: true },
    });
  });

  it('answers each (unit, plugin) pair its own names, and an empty set where nothing is set (#581)', async () => {
    findMany.mockResolvedValue([
      { pluginId: 'plugin-1', scopeType: PluginGrantScope.Server, scopeId: '', name: 'token' },
      { pluginId: 'plugin-1', scopeType: PluginGrantScope.Household, scopeId: 'household-1', name: 'apiKey' },
      { pluginId: 'plugin-1', scopeType: PluginGrantScope.Household, scopeId: 'household-1', name: 'webhookUrl' },
      { pluginId: 'plugin-2', scopeType: PluginGrantScope.Household, scopeId: 'household-2', name: 'apiKey' },
    ]);

    const names = await loadSetSecretNames(db, {
      pluginIds: ['plugin-1', 'plugin-2'],
      units: [SERVER, HOUSEHOLD, OTHER_HOUSEHOLD],
    });

    expect(names.of(SERVER, 'plugin-1')).toEqual(new Set(['token']));
    expect(names.of(HOUSEHOLD, 'plugin-1')).toEqual(new Set(['apiKey', 'webhookUrl']));
    expect(names.of(OTHER_HOUSEHOLD, 'plugin-2')).toEqual(new Set(['apiKey']));
    // Asked about, nothing set: an empty set, never another unit's names.
    expect(names.of(SERVER, 'plugin-2')).toEqual(new Set());
    expect(names.of(OTHER_HOUSEHOLD, 'plugin-1')).toEqual(new Set());
  });

  // An empty answer for a pair never read would judge a unit's settings on
  // names nobody loaded, so the lookup refuses instead.
  it('refuses a unit or plugin it was not asked about (#581)', async () => {
    findMany.mockResolvedValue([]);

    const names = await loadSetSecretNames(db, { pluginIds: ['plugin-1'], units: [HOUSEHOLD] });

    expect(() => names.of(SERVER, 'plugin-1')).toThrow(RangeError);
    expect(() => names.of(HOUSEHOLD, 'plugin-2')).toThrow(RangeError);
  });

  it('asks once for a unit or plugin named twice (#581)', async () => {
    findMany.mockResolvedValue([]);

    await loadSetSecretNames(db, { pluginIds: ['plugin-1', 'plugin-1'], units: [HOUSEHOLD, { ...HOUSEHOLD }] });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          pluginId: { in: ['plugin-1'] },
          OR: [{ scopeType: PluginGrantScope.Household, scopeId: 'household-1' }],
        },
      }),
    );
  });

  it.each([
    ['no plugins', { pluginIds: [], units: [USER] }],
    ['no units', { pluginIds: ['plugin-1'], units: [] }],
  ])('asks nothing of the database for %s (#581)', async (_case, input) => {
    await loadSetSecretNames(db, input);

    expect(findMany).not.toHaveBeenCalled();
  });
});
