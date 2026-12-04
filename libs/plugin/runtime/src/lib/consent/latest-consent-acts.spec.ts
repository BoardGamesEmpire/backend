import type { DatabaseService } from '@bge/database';
import { PluginGrantScope } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { mockConsentActGroups } from '../testing/consent-act-groups.fixture';
import { latestConsentActs } from './latest-consent-acts';

describe('latestConsentActs (#1153)', () => {
  const INSTALLED = new Date('2026-11-01T10:00:00.000Z');
  const FIRST = new Date('2026-11-20T10:00:00.000Z');
  const SECOND = new Date('2026-11-21T10:00:00.000Z');

  /** Plugins installed before every act these cases record. */
  const installed = (...ids: string[]) => ids.map((id) => ({ id, installedAt: INSTALLED }));

  let db: MockDatabaseService;

  const read = (unit: Parameters<typeof latestConsentActs>[1], plugins: Parameters<typeof latestConsentActs>[2]) =>
    latestConsentActs(db as unknown as DatabaseService, unit, plugins);

  beforeEach(() => {
    db = createMockDatabaseService();
    mockConsentActGroups(db);
  });

  afterEach(() => jest.clearAllMocks());

  it('reads three plugins with ONE groupBy on the unit coordinates', async () => {
    await read({ scopeType: 'Household', householdId: 'household-1' }, installed('plugin-1', 'plugin-2', 'plugin-3'));

    expect(db.pluginConsentAct.groupBy).toHaveBeenCalledTimes(1);
    expect(db.pluginConsentAct.groupBy).toHaveBeenCalledWith({
      by: ['pluginId'],
      where: {
        pluginId: { in: ['plugin-1', 'plugin-2', 'plugin-3'] },
        scopeType: PluginGrantScope.Household,
        scopeId: 'household-1',
      },
      _max: { decidedAt: true },
    });
  });

  it('keys a User unit by its user id', async () => {
    await read({ scopeType: 'User', userId: 'user-1' }, installed('plugin-1'));

    expect(db.pluginConsentAct.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { pluginId: { in: ['plugin-1'] }, scopeType: PluginGrantScope.User, scopeId: 'user-1' },
      }),
    );
  });

  it('keys the Server unit by the empty-string sentinel', async () => {
    await read({ scopeType: 'Server' }, installed('plugin-1'));

    expect(db.pluginConsentAct.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { pluginId: { in: ['plugin-1'] }, scopeType: PluginGrantScope.Server, scopeId: '' },
      }),
    );
  });

  it('maps each plugin to its latest decidedAt, and leaves a plugin with no act out', async () => {
    mockConsentActGroups(db, [
      { pluginId: 'plugin-1', decidedAt: FIRST },
      { pluginId: 'plugin-2', decidedAt: SECOND },
    ]);

    const latest = await read({ scopeType: 'Server' }, installed('plugin-1', 'plugin-2', 'plugin-3'));

    expect(latest.get('plugin-1')).toEqual(FIRST);
    expect(latest.get('plugin-2')).toEqual(SECOND);
    expect(latest.has('plugin-3')).toBe(false);
  });

  /**
   * Acts are append-only and outlive an uninstall, but the uninstall deletes
   * the consent decisions they made, and a reinstall reuses the plugin row
   * with a new install time. An act from an earlier install stands behind
   * nothing, and since it is the latest act, nothing in the current install
   * is newer (#1153).
   */
  it('leaves out a plugin whose latest act is older than its current install, and keeps one decided at the install itself', async () => {
    mockConsentActGroups(db, [
      { pluginId: 'plugin-1', decidedAt: FIRST },
      { pluginId: 'plugin-2', decidedAt: SECOND },
    ]);

    const latest = await read({ scopeType: 'Server' }, [
      // Reinstalled after its last act.
      { id: 'plugin-1', installedAt: SECOND },
      // The install's own act carries the install time.
      { id: 'plugin-2', installedAt: SECOND },
    ]);

    expect(latest.has('plugin-1')).toBe(false);
    expect(latest.get('plugin-2')).toEqual(SECOND);
    // Still the one groupBy, on the plugin ids alone.
    expect(db.pluginConsentAct.groupBy).toHaveBeenCalledTimes(1);
    expect(db.pluginConsentAct.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { pluginId: { in: ['plugin-1', 'plugin-2'] }, scopeType: PluginGrantScope.Server, scopeId: '' },
      }),
    );
  });

  it('makes no query for an empty list of plugins', async () => {
    const latest = await read({ scopeType: 'Server' }, []);

    expect(latest.size).toBe(0);
    expect(db.pluginConsentAct.groupBy).not.toHaveBeenCalled();
  });
});
