import { PARITY_FRANCHISE_EXTERNAL_ID } from '@bge/gateway-driver-igdb/testing';
import { runDataGatewayDriverContract } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { status } from '@grpc/grpc-js';
import { setTimeout as delay } from 'node:timers/promises';
import type { RunningCoordinator } from '../support/coordinator';
import { useCoordinator } from '../support/coordinator';
import type { PlacedPlugin, SeededPlugin } from '../support/plugin-on-disk';
import { clearPluginRows, placeBuiltPlugin, seedPluginRows, usePluginsRoot } from '../support/plugin-on-disk';
import { useRelaySource } from '../support/relay-source';
import { writeServerSecrets } from '../support/server-secrets';
import { describeOnSupportedNode } from '../support/supported-node';
import { useTestDatabase } from '../support/test-db';

/** Distinctive, so a leak into the coordinator's output can't hide among other text. */
const SECRETS = { clientId: 'igdb-e2e-client-4b8d21', clientSecret: 'igdb-e2e-secret-9e1f53' };

const HOLLOW_KNIGHT = { externalId: '14593', title: 'Hollow Knight' };

/**
 * The query the plugin's test entry answers 401 for, with a token it didn't
 * hand out, and whose first token request after it is held until its call
 * ends (`expiringTokenFetch` in `plugins/igdb/src/testing`).
 */
const EXPIRE_THE_TOKEN = 'expire the token';

/** What the driver logs on a 401, before it refreshes the token. */
const UNAUTHORIZED_LINE = 'Unauthorized error received, refreshing access token';

/** What the driver logs when a refresh it waited on failed, and it starts one of its own. */
const RETRY_LINE = 'IGDB access token refresh failed, retrying';

const OUTPUT_WAIT_MS = 10_000;
const OUTPUT_POLL_MS = 25;

/** Every coordinator output line from `from` on, once one of them holds `text`. */
async function untilOutputHolds(
  output: () => readonly string[],
  from: number,
  text: string,
  why: string,
): Promise<readonly string[]> {
  const giveUpAt = Date.now() + OUTPUT_WAIT_MS;

  for (;;) {
    const lines = output().slice(from);
    if (lines.some((line) => line.includes(text))) {
      return lines;
    }

    if (Date.now() >= giveUpAt) {
      throw new Error(
        `No line holding '${text}' reached the coordinator output within ${OUTPUT_WAIT_MS} ms: ${why}. ` +
          `Its last lines:\n${lines.slice(-20).join('\n')}`,
      );
    }

    await delay(OUTPUT_POLL_MS);
  }
}

/** Places the IGDB plugin's test entry, seeds its rows and writes its secrets, for a describe of its own. */
function useIgdbPlugin(): {
  readonly coordinator: ReturnType<typeof useCoordinator>;
  readonly db: ReturnType<typeof useTestDatabase>;
  readonly placed: () => PlacedPlugin;
  readonly plugin: () => SeededPlugin;
} {
  const db = useTestDatabase();
  const pluginsRoot = usePluginsRoot();

  let placed: PlacedPlugin | undefined;
  let plugin: SeededPlugin | undefined;

  // Before the coordinator launches: what it loads is decided when it boots.
  beforeAll(async () => {
    await clearPluginRows(db());
    placed = await placeBuiltPlugin(pluginsRoot(), { plugin: 'igdb', entry: 'recorded-upstream' });
    plugin = await seedPluginRows(db(), placed);
    await writeServerSecrets(db(), plugin.pluginId, SECRETS);
  });

  const coordinator = useCoordinator({ pluginsRoot });

  const placedNow = (): PlacedPlugin => {
    if (placed === undefined) {
      throw new Error('The IGDB plugin is not placed: useIgdbPlugin() places it in beforeAll');
    }

    return placed;
  };

  const pluginNow = (): SeededPlugin => {
    if (plugin === undefined) {
      throw new Error("The IGDB plugin's rows are not seeded: useIgdbPlugin() seeds them in beforeAll");
    }

    return plugin;
  };

  return { db, coordinator, placed: placedNow, plugin: pluginNow };
}

/**
 * Stops the coordinator, then fails naming a secret value its output holds,
 * and fails if the plugin's slug isn't there at all. Stopped first, so every
 * line it wrote has been read: a reply can arrive before the last lines logged
 * on its way. Nothing after this in the same describe can call it.
 */
async function expectNoSecretInOutput(coordinator: RunningCoordinator, slug: string): Promise<void> {
  await coordinator.stop();

  const text = coordinator.output().join('\n');
  expect(text).toContain(slug);

  for (const value of Object.values(SECRETS)) {
    expect(text).not.toContain(value);
  }
}

/**
 * The IGDB plugin as an operator installs it (#1084): the bundle its
 * `bundle` target built, loaded by the built coordinator from a plugins root,
 * in a separate process, and reached over the coordinator's protocols and
 * through the gateway worker's relay. Its test entry answers from the
 * driver's recorded IGDB answers, so nothing leaves the machine; the rest is
 * the plugin as it ships.
 */
describeOnSupportedNode('the IGDB plugin, loaded by the coordinator (#1084)', () => {
  const { db, coordinator, ...loaded } = useIgdbPlugin();
  const relay = useRelaySource(coordinator);

  let placed: PlacedPlugin;
  let plugin: SeededPlugin;

  beforeAll(() => {
    placed = loaded.placed();
    plugin = loaded.plugin();
  });

  it('searches and fetches against recorded IGDB answers, as loaded in its own process', async () => {
    // No execution mode override: a data-gateway plugin runs in a separate
    // process by default (#197), and its load record says it is ready.
    await expect(db().plugin.findUniqueOrThrow({ where: { id: plugin.pluginId } })).resolves.toMatchObject({
      executionModeOverride: null,
      loadFailed: false,
    });
    await expect(db().pluginProcessLoad.findMany({ where: { slug: placed.slug } })).resolves.toEqual([
      expect.objectContaining({ processRole: 'coordinator', sha256: placed.sha256, ready: true }),
    ]);

    const frames = await coordinator().service.searchGames(plugin.gatewayId, 'Hollow Knight');
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'RESULT_STATUS_RESULT', game: expect.objectContaining(HOLLOW_KNIGHT) }),
      ]),
    );
    expect(frames.at(-1)).toMatchObject({ status: 'RESULT_STATUS_SOURCE_DONE' });

    await expect(coordinator().service.fetchGame(plugin.gatewayId, HOLLOW_KNIGHT.externalId)).resolves.toMatchObject({
      gatewayId: plugin.gatewayId,
      status: 'RESULT_STATUS_RESULT',
      game: HOLLOW_KNIGHT,
    });
  });

  it('Ping reports the plugin manifest version', async () => {
    await expect(coordinator().gateway({ gatewayId: plugin.gatewayId }).ping()).resolves.toMatchObject({
      gatewayVersion: placed.version,
    });
  });

  runDataGatewayDriverContract('the IGDB plugin through the relay', async () => ({
    driver: await relay().build(plugin.gatewayId),
    // IGDB has no mechanics (#718).
    capabilities: [
      proto.Capability.CAPABILITY_SEARCH,
      proto.Capability.CAPABILITY_FETCH,
      proto.Capability.CAPABILITY_FETCH_GAMES,
      proto.Capability.CAPABILITY_FETCH_EXPANSIONS,
      proto.Capability.CAPABILITY_FETCH_FAMILY_GAMES,
      proto.Capability.CAPABILITY_LIST_LANGUAGES,
      proto.Capability.CAPABILITY_LIST_PLATFORMS,
      proto.Capability.CAPABILITY_LIST_CATEGORIES,
    ],
    filterableAxes: [
      proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PLATFORM_TYPE,
      proto.SearchFilterAxis.SEARCH_FILTER_AXIS_CONTENT_TYPE,
      proto.SearchFilterAxis.SEARCH_FILTER_AXIS_PUBLISH_YEAR,
    ],
    upstream: proto.Upstream.UPSTREAM_IGDB,
    knownExternalId: HOLLOW_KNIGHT.externalId,
    // The franchise the parity spec records, which has more than 20 games (#1450).
    knownFamilyExternalId: PARITY_FRANCHISE_EXTERNAL_ID,
    unknownExternalId: '999999999',
    searchQuery: 'Hollow Knight',
  }));

  // The client ID and secret reach the plugin's process, where its driver
  // reads them on each request. The recorded answers stand in for IGDB and
  // Twitch inside that process, so no request leaves it: this covers the
  // plugin's own logging and the coordinator's relay of it, and the
  // coordinator's own lines. A fetch the recordings can't answer adds a
  // failure's lines.
  it('no secret value appears in the coordinator output', async () => {
    await coordinator().service.fetchGame(plugin.gatewayId, '424242424');

    await expectNoSecretInOutput(coordinator(), placed.slug);
  });
});

/**
 * A token refresh is shared by every call that gets a 401, and in a separate
 * process it belongs to the call that started it: once that call ends, the
 * server refuses its requests with PLUGIN_CALL_ENDED. A call still waiting on
 * that refresh joins the next one, which here it starts itself, and answers
 * (#1084).
 *
 * In a describe of its own, with its own placement and coordinator: once a
 * query asks to expire the token, the scenario stays on for that driver, and
 * no other spec should run against it.
 */
describeOnSupportedNode('the IGDB plugin when the call that started a token refresh ends first (#1084)', () => {
  const { coordinator, placed, plugin } = useIgdbPlugin();

  // Paced by events, not by the clock: A's token request is held until A has
  // ended, and B starts once A has had its 401, so B waits on A's refresh
  // however fast the machine is.
  it('a call waiting on a token refresh survives the call that started it ending first', async () => {
    const from = coordinator().output().length;
    const { gatewayId } = plugin();

    const a = coordinator()
      .gateway({ gatewayId, deadlineMs: 2_000 })
      .searchGames(EXPIRE_THE_TOKEN)
      .then(
        () => 'answered',
        (error: unknown) => error,
      );
    await untilOutputHolds(() => coordinator().output(), from, UNAUTHORIZED_LINE, "A's first query never got its 401");
    const b = coordinator().gateway({ gatewayId }).searchGames(EXPIRE_THE_TOKEN);

    await expect(a).resolves.toMatchObject({ code: status.DEADLINE_EXCEEDED });

    const frames = await b;
    expect(frames).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'RESULT_STATUS_RESULT', game: expect.objectContaining(HOLLOW_KNIGHT) }),
      ]),
    );
    expect(frames.at(-1)).toMatchObject({ status: 'RESULT_STATUS_SOURCE_DONE' });

    // The refusal happened: B saw A's refresh fail as the server refused it,
    // and retried once. Without it, B would have answered on A's refresh.
    const lines = await untilOutputHolds(
      () => coordinator().output(),
      from,
      RETRY_LINE,
      "B never saw A's refresh refused with PLUGIN_CALL_ENDED, so the path under test didn't run",
    );
    expect(lines.filter((line) => line.includes(RETRY_LINE))).toEqual([expect.stringContaining('PLUGIN_CALL_ENDED')]);

    await expectNoSecretInOutput(coordinator(), placed().slug);
  });
});
