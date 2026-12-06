import { PluginGrantScope } from '../client';
import type { PluginActiveManifest, PluginSettingsPart } from './plugin-active-manifest-reader';
import type { PluginUnitCoordinates } from './plugin-grant.constants';
import { loadJudgedSecretNames, loadSetSecretNames } from './plugin-secret-names';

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

describe('loadJudgedSecretNames (#581)', () => {
  const findMany = jest.fn();
  const db = { pluginSecret: { findMany } } as unknown as Parameters<typeof loadJudgedSecretNames>[0];

  const SERVER: PluginUnitCoordinates = { scopeType: 'Server' };
  const HOUSEHOLD: PluginUnitCoordinates = { scopeType: 'Household', householdId: 'household-1' };
  const USER: PluginUnitCoordinates = { scopeType: 'User', userId: 'user-1' };

  /** An active manifest whose parts require a secret where `requires` says so; nothing else is read here. */
  const manifestRequiring = (requires: Partial<Record<PluginSettingsPart, boolean>> = {}): PluginActiveManifest => ({
    householdSurface: true,
    judgeSettings: () => 'conforms',
    parts: { household: true, server: true, user: true },
    requested: [],
    requiresSecrets: { household: false, server: false, user: false, ...requires },
  });

  beforeEach(() => {
    findMany.mockReset();
  });

  // Conformance depends only on required secrets, so a plugin whose judged
  // parts require none is never asked about, and its sets are empty without
  // a read; the lookup must not ask the loaded names about it, or a whole
  // list fails on one such plugin.
  it('reads only the plugins whose judged parts require a secret, in one query, and answers the rest empty (#581)', async () => {
    findMany.mockResolvedValue([
      { pluginId: 'server-secret', scopeType: PluginGrantScope.Server, scopeId: '', name: 'token' },
      { pluginId: 'household-secret', scopeType: PluginGrantScope.Household, scopeId: 'household-1', name: 'apiKey' },
    ]);

    const names = await loadJudgedSecretNames(db, {
      plugins: [
        { id: 'server-secret', manifest: manifestRequiring({ server: true }) },
        { id: 'household-secret', manifest: manifestRequiring({ household: true }) },
        { id: 'no-secret', manifest: manifestRequiring() },
        { id: 'unreadable', manifest: null },
      ],
      units: [HOUSEHOLD],
    });

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          pluginId: { in: ['server-secret', 'household-secret'] },
          OR: [
            { scopeType: PluginGrantScope.Server, scopeId: '' },
            { scopeType: PluginGrantScope.Household, scopeId: 'household-1' },
          ],
        },
      }),
    );
    expect(names.of(HOUSEHOLD, 'server-secret')).toEqual({
      serverSecrets: new Set(['token']),
      householdSecrets: new Set(),
    });
    expect(names.of(HOUSEHOLD, 'household-secret')).toEqual({
      serverSecrets: new Set(),
      householdSecrets: new Set(['apiKey']),
    });
    expect(names.of(HOUSEHOLD, 'no-secret')).toEqual({ serverSecrets: new Set(), householdSecrets: new Set() });
    expect(names.of(HOUSEHOLD, 'unreadable')).toEqual({ serverSecrets: new Set(), householdSecrets: new Set() });
  });

  it('runs no query when no plugin listed requires a secret in a part it judges (#581)', async () => {
    const names = await loadJudgedSecretNames(db, {
      // A user unit judges only the server's part until #228, so a required
      // household secret is not read for it.
      plugins: [{ id: 'household-secret', manifest: manifestRequiring({ household: true }) }],
      units: [USER, SERVER],
    });

    expect(findMany).not.toHaveBeenCalled();
    expect(names.of(USER, 'household-secret')).toEqual({ serverSecrets: new Set(), householdSecrets: new Set() });
    expect(names.of(SERVER, 'household-secret')).toEqual({ serverSecrets: new Set(), householdSecrets: new Set() });
  });

  it('refuses a plugin it was not given, or a household it did not read for (#581)', async () => {
    findMany.mockResolvedValue([]);

    const names = await loadJudgedSecretNames(db, {
      plugins: [{ id: 'household-secret', manifest: manifestRequiring({ household: true }) }],
      units: [HOUSEHOLD],
    });

    expect(() => names.of(HOUSEHOLD, 'other')).toThrow(RangeError);
    expect(() => names.of({ scopeType: 'Household', householdId: 'household-2' }, 'household-secret')).toThrow(
      RangeError,
    );
  });
});
