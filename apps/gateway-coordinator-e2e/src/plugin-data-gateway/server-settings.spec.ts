import { status } from '@grpc/grpc-js';
import { useCoordinator } from '../support/coordinator';
import { FIRST_BUILD } from '../support/fixture-build';
import type { SeededPlugin } from '../support/plugin-on-disk';
import { clearPluginRows, placeFixturePlugin, seedPluginRows, usePluginsRoot } from '../support/plugin-on-disk';
import { readRoutedPlugin, useRelaySource } from '../support/relay-source';
import { useTestDatabase } from '../support/test-db';

const SLUG = 'unsettled-gateway';

/** A settings schema the install's empty server settings fail: it requires a property. */
const SETTINGS_SCHEMA = {
  type: 'object',
  properties: { region: { type: 'string' } },
  required: ['region'],
};

/**
 * A plugin whose server settings (`Plugin.config`) its active settings
 * schema rejects is unserved to every reader (#697), so the coordinator must
 * not run it either. It skips the plugin at boot: no load record, no
 * quarantine, so the plugin stays switched on and a server admin's settings
 * write, then a restart, loads it. No api runs in this suite, so that write is
 * made on the row directly.
 */
describe('a plugin whose server settings fail (#697)', () => {
  const db = useTestDatabase();
  const pluginsRoot = usePluginsRoot();

  let plugin: SeededPlugin;

  // Before the coordinator launches: what it loads is decided when it boots.
  beforeAll(async () => {
    await clearPluginRows(db());
    plugin = await seedPluginRows(
      db(),
      await placeFixturePlugin(pluginsRoot(), {
        entry: 'index',
        slug: SLUG,
        manifestFields: { config: { schema: SETTINGS_SCHEMA, requiresHouseholdConfig: false } },
      }),
      { config: {} },
    );
  });

  const coordinator = useCoordinator({ pluginsRoot });
  const relay = useRelaySource(coordinator);

  const isLoadedForTheGatewayWorker = async (): Promise<boolean> =>
    relay().isLoaded(await readRoutedPlugin(db(), plugin.pluginId));

  it('is neither loaded nor quarantined, and its DataGateway is refused as plugin_not_loaded', async () => {
    await expect(coordinator().service.check()).resolves.toEqual({ status: 'SERVING' });

    // Not quarantined: still switched on, no load failure, and the restart
    // it waits for still owed.
    await expect(db().plugin.findUniqueOrThrow({ where: { id: plugin.pluginId } })).resolves.toMatchObject({
      enabled: true,
      loadFailed: false,
      loadError: null,
      restartRequired: true,
    });

    // Not loaded: no record says this process runs it, ready or not.
    await expect(db().pluginProcessLoad.findMany({ where: { slug: SLUG } })).resolves.toEqual([]);
    await expect(isLoadedForTheGatewayWorker()).resolves.toBe(false);

    await expect(coordinator().service.reinterviewGateway(plugin.gatewayId)).resolves.toMatchObject({
      success: false,
      refusalReason: 'plugin_not_loaded',
    });
    await expect(coordinator().service.searchGames(plugin.gatewayId, 'an unsettled plugin')).resolves.toEqual([
      expect.objectContaining({
        status: 'RESULT_STATUS_UNAVAILABLE',
        message: expect.stringContaining("plugin isn't loaded"),
      }),
    ]);
    await expect(
      coordinator().gateway({ gatewayId: plugin.gatewayId }).searchGames('an unsettled plugin'),
    ).rejects.toMatchObject({ code: status.FAILED_PRECONDITION });
  });

  it('loads after a conforming settings write and a restart', async () => {
    await db().plugin.update({ where: { id: plugin.pluginId }, data: { config: { region: 'eu' } } });

    await coordinator().restart();

    await expect(db().pluginProcessLoad.findMany({ where: { slug: SLUG } })).resolves.toEqual([
      expect.objectContaining({ processRole: 'coordinator', installedAt: plugin.installedAt, ready: true }),
    ]);
    await expect(isLoadedForTheGatewayWorker()).resolves.toBe(true);
    await expect(db().plugin.findUniqueOrThrow({ where: { id: plugin.pluginId } })).resolves.toMatchObject({
      enabled: true,
      loadFailed: false,
      restartRequired: false,
    });

    await expect(coordinator().service.searchGames(plugin.gatewayId, 'a settled plugin')).resolves.toEqual([
      expect.objectContaining({ status: 'RESULT_STATUS_RESULT', game: expect.objectContaining(FIRST_BUILD.game) }),
      expect.objectContaining({ status: 'RESULT_STATUS_SOURCE_DONE' }),
    ]);
  });
});
