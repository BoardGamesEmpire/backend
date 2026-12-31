import { runDataGatewayDriverContract } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { useCoordinator } from '../support/coordinator';
import type { PlacedPlugin, SeededPlugin } from '../support/plugin-on-disk';
import { clearPluginRows, placeBuiltPlugin, seedPluginRows, usePluginsRoot } from '../support/plugin-on-disk';
import { useRelaySource } from '../support/relay-source';
import { writeServerSecrets } from '../support/server-secrets';
import { describeOnSupportedNode } from '../support/supported-node';
import { useTestDatabase } from '../support/test-db';

/** Distinctive, so a leak into the coordinator's output can't hide among other text. */
const SECRETS = { apiKey: 'bgg-e2e-key-7f3a9c' };

const TZOLKIN = { externalId: 'thing:126163', title: "Tzolk'in: The Mayan Calendar" };

/**
 * The BoardGameGeek plugin as an operator installs it (#1084): the bundle
 * its `bundle` target built, loaded by the built coordinator from a plugins
 * root, in a separate process, and reached over the coordinator's protocols
 * and through the gateway worker's relay. Its test entry answers from the
 * driver's recorded BoardGameGeek answers, so nothing leaves the machine;
 * the rest is the plugin as it ships.
 */
describeOnSupportedNode('the BoardGameGeek plugin, loaded by the coordinator (#1084)', () => {
  const db = useTestDatabase();
  const pluginsRoot = usePluginsRoot();

  let placed: PlacedPlugin;
  let plugin: SeededPlugin;

  // Before the coordinator launches: what it loads is decided when it boots.
  beforeAll(async () => {
    await clearPluginRows(db());
    placed = await placeBuiltPlugin(pluginsRoot(), { plugin: 'boardgamegeek', entry: 'recorded-upstream' });
    plugin = await seedPluginRows(db(), placed);
    await writeServerSecrets(db(), plugin.pluginId, SECRETS);
  });

  const coordinator = useCoordinator({ pluginsRoot });
  const relay = useRelaySource(coordinator);

  it('searches and fetches against recorded BoardGameGeek answers, as loaded in its own process', async () => {
    // No execution mode override: a data-gateway plugin runs in a separate
    // process by default (#197), and its load record says it is ready.
    await expect(db().plugin.findUniqueOrThrow({ where: { id: plugin.pluginId } })).resolves.toMatchObject({
      executionModeOverride: null,
      loadFailed: false,
    });
    await expect(db().pluginProcessLoad.findMany({ where: { slug: placed.slug } })).resolves.toEqual([
      expect.objectContaining({ processRole: 'coordinator', sha256: placed.sha256, ready: true }),
    ]);

    const frames = await coordinator().service.searchGames(plugin.gatewayId, "Tzolk'in");
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'RESULT_STATUS_RESULT', game: expect.objectContaining(TZOLKIN) }),
      ]),
    );
    expect(frames.at(-1)).toMatchObject({ status: 'RESULT_STATUS_SOURCE_DONE' });

    await expect(coordinator().service.fetchGame(plugin.gatewayId, TZOLKIN.externalId)).resolves.toMatchObject({
      gatewayId: plugin.gatewayId,
      status: 'RESULT_STATUS_RESULT',
      game: TZOLKIN,
    });
  });

  it('Ping reports the plugin manifest version', async () => {
    await expect(coordinator().gateway({ gatewayId: plugin.gatewayId }).ping()).resolves.toMatchObject({
      gatewayVersion: placed.version,
    });
  });

  runDataGatewayDriverContract('the BoardGameGeek plugin through the relay', async () => ({
    driver: await relay().build(plugin.gatewayId),
    capabilities: [
      proto.Capability.CAPABILITY_SEARCH,
      proto.Capability.CAPABILITY_FETCH,
      proto.Capability.CAPABILITY_FETCH_GAMES,
      proto.Capability.CAPABILITY_FETCH_EXPANSIONS,
      proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
      proto.Capability.CAPABILITY_LIST_LANGUAGES,
      proto.Capability.CAPABILITY_LIST_PLATFORMS,
      proto.Capability.CAPABILITY_LIST_CATEGORIES,
      proto.Capability.CAPABILITY_LIST_MECHANICS,
      proto.Capability.CAPABILITY_FIND_UPSTREAM_ACCOUNT,
      proto.Capability.CAPABILITY_SEARCH_PRODUCTS,
      proto.Capability.CAPABILITY_FETCH_PRODUCTS_FOR_GAME,
      proto.Capability.CAPABILITY_FETCH_PRODUCT,
    ],
    filterableAxes: [
      proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE,
      proto.SearchFilterAxis.SEARCH_FILTER_AXIS_GAME_TYPE,
      proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR,
    ],
    upstream: proto.Upstream.UPSTREAM_BOARDGAMEGEEK,
    knownExternalId: TZOLKIN.externalId,
    // Tzolk'in's "Game:" family, which lists its base game and four expansions (#1450).
    knownFamilyExternalId: 'family:60542',
    unknownExternalId: 'thing:999999999',
    searchQuery: "Tzolk'in",
    knownUsername: 'bgfan',
    unknownUsername: 'nobody-by-this-name',
    // The Dungeon Crawler Carl RPG line and its books and accessories (#1576).
    productSearchQuery: 'Dungeon Crawler Carl',
    knownProductGameExternalId: 'family:118267',
    knownProductExternalId: 'thing:472442',
    knownProductVersionExternalId: 'version:804154',
    unknownProductExternalId: 'thing:999999999',
  }));

  // The API key reaches the plugin's process and every request it makes, so
  // each log line on the way, the coordinator's and the plugin's, is a place
  // it could leak. A fetch the recordings can't answer adds a failure's lines.
  it('no secret value appears in the coordinator output', async () => {
    await coordinator().service.fetchGame(plugin.gatewayId, 'thing:424242424');

    // Stopped first, so every line it wrote has been read: a reply can arrive
    // before the last lines logged on its way. This spec runs last for that.
    await coordinator().stop();

    const lines = coordinator().output();
    const output = lines.join('\n');
    expect(output).toContain(placed.slug);

    // A line the driver logged in the plugin's process during the search
    // above, so the plugin's output, not only the coordinator's, was read.
    expect(lines).toContainEqual(expect.stringMatching(/searchGames found \d+ results for correlationId=/));

    // The failure's own line. An id the driver refuses never reaches BGG, so
    // without it this fetch could stop testing a failure's lines (#1567).
    expect(lines).toContainEqual(expect.stringContaining("fetchGame failed for externalId 'thing:424242424'"));

    for (const value of Object.values(SECRETS)) {
      expect(output).not.toContain(value);
    }
  });
});
