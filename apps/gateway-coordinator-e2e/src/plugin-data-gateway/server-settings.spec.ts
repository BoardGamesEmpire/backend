import type { PrismaClient } from '@bge/database';
import { PLUGIN_CONFIG_UPDATE_CHANNEL, PluginSecretService } from '@bge/plugin';
import { EncryptionService } from '@bge/services';
import { status } from '@grpc/grpc-js';
import Redis from 'iovalkey';
import { setTimeout as delay } from 'node:timers/promises';
import { useCoordinator } from '../support/coordinator';
import { COORDINATOR_DATA_ENCRYPTION_KEY } from '../support/e2e-env';
import { FIRST_BUILD } from '../support/fixture-build';
import type { SeededPlugin } from '../support/plugin-on-disk';
import { clearPluginRows, placeFixturePlugin, seedPluginRows, usePluginsRoot } from '../support/plugin-on-disk';
import { readRoutedPlugin, useRelaySource } from '../support/relay-source';
import { describeOnSupportedNode } from '../support/supported-node';
import { useTestDatabase } from '../support/test-db';

const SLUG = 'unsettled-gateway';

const SECRET_SLUG = 'secret-gateway';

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
describeOnSupportedNode('a plugin whose server settings fail (#697)', () => {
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
        manifestFields: { config: { server: { schema: SETTINGS_SCHEMA } } },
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

/**
 * Writes the Server unit's secrets as a server admin's settings write does,
 * through the plugin secret store, encrypted under the key the coordinator
 * runs with. A value sets a secret and `null` clears it (#581).
 */
async function writeServerSecrets(
  db: PrismaClient,
  pluginId: string,
  changes: Readonly<Record<string, string | null>>,
): Promise<void> {
  const encryption = new EncryptionService({
    get: () => COORDINATOR_DATA_ENCRYPTION_KEY,
  } as unknown as ConstructorParameters<typeof EncryptionService>[0]);

  await db.$transaction((tx) =>
    new PluginSecretService(encryption).write(tx, { changes, pluginId, unit: { scopeType: 'Server' } }),
  );
}

/**
 * Publishes the reload a settings write publishes once it commits, on the
 * cache Redis database both processes share. No api runs in this suite, so
 * the spec publishes it as the api's lifecycle listener would (#581).
 */
async function publishSettingsReload(slug: string): Promise<void> {
  const redis = new Redis({
    host: process.env['REDIS_HOST'],
    port: Number(process.env['REDIS_PORT']),
    db: Number(process.env['REDIS_DATABASE']),
    maxRetriesPerRequest: 1,
  });

  try {
    await redis.publish(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug }));
  } finally {
    await redis.quit();
  }
}

/**
 * A plugin's server secrets reach its code through `context.secrets`,
 * decrypted in the process that loads it, and apart from its settings
 * (#581). The fixture plugin reports only whether its `token` secret is set,
 * so no value crosses the wire even here.
 */
describeOnSupportedNode("a loaded plugin's server secrets (#581)", () => {
  const db = useTestDatabase();
  const pluginsRoot = usePluginsRoot();

  let plugin: SeededPlugin;

  // Before the coordinator launches: it reads the secrets as it loads the plugin.
  beforeAll(async () => {
    await clearPluginRows(db());
    plugin = await seedPluginRows(
      db(),
      await placeFixturePlugin(pluginsRoot(), {
        entry: 'index',
        slug: SECRET_SLUG,
        manifestFields: {
          config: {
            server: { schema: { type: 'object' }, secrets: [{ name: 'token', label: 'Token', required: false }] },
          },
        },
      }),
    );
    await writeServerSecrets(db(), plugin.pluginId, { token: 'tok-e2e-0123456789' });
  });

  const coordinator = useCoordinator({ pluginsRoot });

  /** What the plugin's code reports of its `token` secret, asked through the coordinator. */
  const tokenSeen = async (): Promise<unknown> => {
    const answer = await coordinator().service.fetchGame(plugin.gatewayId, FIRST_BUILD.secretProbeExternalId);

    return JSON.parse(answer.message ?? 'null');
  };

  /** The plugin's report once it matches `expected`, or the last one after a few seconds. */
  const tokenSeenSettlesOn = async (expected: unknown): Promise<unknown> => {
    let seen = await tokenSeen();

    for (let attempt = 0; attempt < 50 && JSON.stringify(seen) !== JSON.stringify(expected); attempt++) {
      await delay(100);
      seen = await tokenSeen();
    }

    return seen;
  };

  it('the plugin receives its server secret through its context (#581)', async () => {
    // Read as the plugin loaded: the coordinator decrypted what was stored.
    await expect(tokenSeen()).resolves.toEqual({ tokenSet: true });

    // A clear reaches the running plugin through the reload channel, with no restart.
    await writeServerSecrets(db(), plugin.pluginId, { token: null });
    await publishSettingsReload(SECRET_SLUG);
    await expect(tokenSeenSettlesOn({ tokenSet: false })).resolves.toEqual({ tokenSet: false });

    // And so does setting it again.
    await writeServerSecrets(db(), plugin.pluginId, { token: 'tok-e2e-rotated' });
    await publishSettingsReload(SECRET_SLUG);
    await expect(tokenSeenSettlesOn({ tokenSet: true })).resolves.toEqual({ tokenSet: true });
  });
});
