import { PluginExecutionMode } from '@bge/database';
import { status } from '@grpc/grpc-js';
import { setTimeout as delay } from 'node:timers/promises';
import type { PluginGatewayClient } from './support/coordinator';
import { useCoordinator } from './support/coordinator';
import { FIRST_BUILD } from './support/fixture-build';
import type { FixtureEntry, SeededPlugin } from './support/plugin-on-disk';
import { clearPluginRows, placeFixturePlugin, seedPluginRows, usePluginsRoot } from './support/plugin-on-disk';
import { describeOnSupportedNode } from './support/supported-node';
import { useTestDatabase } from './support/test-db';

/** The fixture's one game, as a search's frames carry it: a result, then the end of the DataGateway's results. */
const THE_GAME_THEN_DONE = [
  expect.objectContaining({ status: 'RESULT_STATUS_RESULT', game: expect.objectContaining(FIRST_BUILD.game) }),
  expect.objectContaining({ status: 'RESULT_STATUS_SOURCE_DONE' }),
];

/**
 * The heap cap, in MiB, the coordinator starts each plugin's process with
 * here: the least the setting takes, so the plugin that exhausts its heap
 * reaches the cap in moments.
 */
const PLUGIN_HEAP_CAP_MB = '64';

/**
 * How long a spec waits for a crashed plugin's process to run it again: the
 * longest wait between crashes, 5 s, then the load, with room to spare.
 */
const RESTART_WAIT_MS = 30_000;

const POLL_MS = 250;

/**
 * Longer than the server lets a process go unanswered before it kills it
 * (15 s, then the next ping), so the kill, not the client, ends the call.
 */
const HANG_CALL_DEADLINE_MS = 45_000;

/**
 * How soon a plugin that exhausts its heap must have died: well short of the
 * 15 s the server lets a process leave its pings unanswered, so the heap cap,
 * not that kill, is what ended it.
 */
const HEAP_CAP_DEATH_MS = 10_000;

/** The process a plugin's code ran in, as the fixture's process probe reports it. */
interface WhereItRuns {
  readonly networkAllowed: boolean;
  readonly parentPid: number;
  readonly pid: number;
}

/** Each plugin the coordinator runs here: its slug, and the fixture entry it is built from. */
const PLUGINS = {
  apart: { slug: 'e2e.apart-gateway', entry: 'index' },
  crashOnce: { slug: 'e2e.crash-once-gateway', entry: 'crash-on-search' },
  crashBeside: { slug: 'e2e.crash-beside-gateway', entry: 'crash-on-search' },
  crashThrice: { slug: 'e2e.crash-thrice-gateway', entry: 'crash-on-search' },
  hanging: { slug: 'e2e.hanging-gateway', entry: 'hang-on-fetch' },
  hoarding: { slug: 'e2e.hoarding-gateway', entry: 'exhaust-memory' },
} as const satisfies Record<string, { readonly entry: FixtureEntry; readonly slug: string }>;

type PluginKey = keyof typeof PLUGINS;

/** What `call` resolves with once it does, tried again until `timeoutMs` passes; the last failure otherwise. */
async function untilItAnswers<T>(call: () => Promise<T>, timeoutMs = RESTART_WAIT_MS): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      return await call();
    } catch (error) {
      if (Date.now() >= deadline) {
        throw error;
      }

      await delay(POLL_MS);
    }
  }
}

/** Resolves once `holds` does, or fails naming `what` when `timeoutMs` passes first. */
async function until(what: string, holds: () => Promise<boolean>, timeoutMs = RESTART_WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (!(await holds())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting until ${what}`);
    }

    await delay(POLL_MS);
  }
}

/**
 * A plugin DataGateway in its own process (#197): the built coordinator
 * starts each data-gateway plugin in a separate process, forked under Node's
 * permission model, and serves it through a driver that reaches that process.
 * The other spec files' actor and secret probes pass through such a process
 * too. Here the plugin's process fails in each way it can, and the
 * coordinator, and every other plugin, goes on serving.
 */
describeOnSupportedNode('a DataGateway plugin in a separate process', () => {
  const db = useTestDatabase();
  const pluginsRoot = usePluginsRoot();

  const seeded = new Map<PluginKey, SeededPlugin>();

  // Before the coordinator launches: what it loads is decided when it boots.
  beforeAll(async () => {
    await clearPluginRows(db());

    // Each under a name of its own: a DataGateway's name is unique.
    for (const [key, { slug, entry }] of Object.entries(PLUGINS)) {
      const placed = await placeFixturePlugin(pluginsRoot(), {
        entry,
        slug,
        manifestFields: { displayName: { en: `DataGateway ${slug}` } },
      });
      seeded.set(key as PluginKey, await seedPluginRows(db(), placed));
    }
  });

  const coordinator = useCoordinator({ pluginsRoot, env: { PLUGIN_PROCESS_MAX_OLD_SPACE_MB: PLUGIN_HEAP_CAP_MB } });

  const plugin = (key: PluginKey): SeededPlugin => {
    const found = seeded.get(key);
    if (found === undefined) {
      throw new Error(`No plugin '${key}' was seeded`);
    }

    return found;
  };

  const gatewayOf = (key: PluginKey, deadlineMs?: number): PluginGatewayClient =>
    coordinator().gateway({ gatewayId: plugin(key).gatewayId, deadlineMs });

  /** A query the coordinator has not answered before, so no cache stands between a search and the plugin. */
  let searches = 0;
  const freshQuery = (): string => `search ${++searches}`;
  const crashQuery = (): string => `${FIRST_BUILD.crashQuery} ${++searches}`;

  const whereItRuns = async (key: PluginKey): Promise<WhereItRuns> => {
    const answer = await gatewayOf(key).fetchGame(FIRST_BUILD.processProbeExternalId);

    return JSON.parse(answer.message ?? 'null') as WhereItRuns;
  };

  /** Crashes the plugin's process with a search, whose call fails as the process ends. */
  const crash = async (key: PluginKey): Promise<void> => {
    await expect(gatewayOf(key).searchGames(crashQuery())).rejects.toMatchObject({ code: status.UNAVAILABLE });
  };

  /** Resolves once a process runs the plugin again and its search answers. */
  const untilServedAgain = async (key: PluginKey): Promise<void> => {
    await expect(untilItAnswers(() => gatewayOf(key).searchGames(freshQuery()))).resolves.toEqual(THE_GAME_THEN_DONE);
  };

  const pluginRow = (key: PluginKey) => db().plugin.findUniqueOrThrow({ where: { id: plugin(key).pluginId } });

  /** The plugin and its DataGateway are switched on, and no load of it failed. */
  const expectStillOn = async (key: PluginKey): Promise<void> => {
    await expect(pluginRow(key)).resolves.toMatchObject({ enabled: true, loadFailed: false, loadError: null });
    await expect(db().dataGateway.findUniqueOrThrow({ where: { id: plugin(key).gatewayId } })).resolves.toMatchObject({
      enabled: true,
    });
  };

  it('a DataGateway plugin runs in its own process by default and answers search and fetch (#197)', async () => {
    const apart = plugin('apart');

    await expect(coordinator().service.searchGames(apart.gatewayId, freshQuery())).resolves.toEqual(THE_GAME_THEN_DONE);
    await expect(coordinator().service.fetchGame(apart.gatewayId, FIRST_BUILD.game.externalId)).resolves.toMatchObject({
      status: 'RESULT_STATUS_RESULT',
      game: FIRST_BUILD.game,
    });
    await expect(gatewayOf('apart').searchGames(freshQuery())).resolves.toEqual(THE_GAME_THEN_DONE);

    // A child of the coordinator, kept off the network by Node's permission model.
    const where = await whereItRuns('apart');
    expect(where).toEqual({ pid: expect.any(Number), parentPid: coordinator().pid, networkAllowed: false });
    expect(where.pid).not.toBe(coordinator().pid);

    // The server decides the mode when it reads the row, and stores nothing of it.
    await expect(pluginRow('apart')).resolves.toMatchObject({ executionModeOverride: null });
  });

  it("one crash doesn't switch the DataGateway off: the next search after the restart succeeds", async () => {
    const before = await whereItRuns('crashOnce');

    await crash('crashOnce');

    // Calls while no process runs it, through both protocols and the
    // coordinator's own interview, fail or are refused, and none of them
    // counts toward switching the DataGateway off.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await coordinator().service.searchGames(plugin('crashOnce').gatewayId, freshQuery());
      await gatewayOf('crashOnce')
        .searchGames(freshQuery())
        .catch(() => undefined);
      await coordinator().service.reinterviewGateway(plugin('crashOnce').gatewayId);
    }

    await untilServedAgain('crashOnce');

    const after = await whereItRuns('crashOnce');
    expect(after.pid).not.toBe(before.pid);
    expect(after.parentPid).toBe(coordinator().pid);

    await expectStillOn('crashOnce');
    await until('the restarted process is recorded as ready', async () => {
      const records = await db().pluginProcessLoad.findMany({ where: { slug: PLUGINS.crashOnce.slug } });

      return records.length > 0 && records.every(({ ready }) => ready);
    });
  });

  it("a crash in one plugin's process leaves the coordinator and another plugin serving", async () => {
    const apartBefore = await whereItRuns('apart');

    await crash('crashBeside');

    await expect(coordinator().service.check()).resolves.toEqual({ status: 'SERVING' });
    await expect(gatewayOf('apart').searchGames(freshQuery())).resolves.toEqual(THE_GAME_THEN_DONE);
    await expect(whereItRuns('apart')).resolves.toEqual(apartBefore);

    await untilServedAgain('crashBeside');
  });

  it('the third crash quarantines the plugin: loadFailed true, enabled false', async () => {
    await crash('crashThrice');
    await untilServedAgain('crashThrice');
    await crash('crashThrice');
    await untilServedAgain('crashThrice');
    await crash('crashThrice');

    await until('the plugin is quarantined', async () => (await pluginRow('crashThrice')).loadFailed);
    await expect(pluginRow('crashThrice')).resolves.toMatchObject({
      enabled: false,
      loadFailed: true,
      loadError: expect.stringContaining('crashed'),
    });

    // Its calls are refused as the coordinator's own, not failed by a process that is gone.
    const quarantined = plugin('crashThrice').gatewayId;
    const refusal = await coordinator().service.reinterviewGateway(quarantined);
    expect(refusal).toMatchObject({ success: false });
    expect(refusal.refusalReason).toBe('plugin_not_served');
    await expect(coordinator().service.searchGames(quarantined, freshQuery())).resolves.toEqual([
      expect.objectContaining({ status: 'RESULT_STATUS_UNAVAILABLE' }),
    ]);
    await expect(gatewayOf('crashThrice').searchGames(freshQuery())).rejects.toMatchObject({
      code: status.FAILED_PRECONDITION,
    });

    await expect(coordinator().service.check()).resolves.toEqual({ status: 'SERVING' });
    await expect(gatewayOf('apart').searchGames(freshQuery())).resolves.toEqual(THE_GAME_THEN_DONE);
  });

  it('a plugin that blocks its event loop is killed and its call fails', async () => {
    const before = await whereItRuns('hanging');

    await expect(
      gatewayOf('hanging', HANG_CALL_DEADLINE_MS).fetchGame(FIRST_BUILD.hangExternalId),
    ).rejects.toMatchObject({ code: status.UNAVAILABLE });

    await expect(coordinator().service.check()).resolves.toEqual({ status: 'SERVING' });
    await untilServedAgain('hanging');
    expect((await whereItRuns('hanging')).pid).not.toBe(before.pid);
    await expectStillOn('hanging');
  });

  it('a plugin that exhausts its heap dies alone', async () => {
    const apartBefore = await whereItRuns('apart');
    const before = await whereItRuns('hoarding');

    const asked = Date.now();
    await expect(gatewayOf('hoarding').fetchGame(FIRST_BUILD.hoardExternalId)).rejects.toMatchObject({
      code: status.UNAVAILABLE,
    });

    // Well inside the 15 s a process may leave pings unanswered: the heap cap
    // ended it, not the server's kill.
    expect(Date.now() - asked).toBeLessThan(HEAP_CAP_DEATH_MS);

    await expect(coordinator().service.check()).resolves.toEqual({ status: 'SERVING' });
    await expect(gatewayOf('apart').searchGames(freshQuery())).resolves.toEqual(THE_GAME_THEN_DONE);
    await expect(whereItRuns('apart')).resolves.toEqual(apartBefore);

    await untilServedAgain('hoarding');
    expect((await whereItRuns('hoarding')).pid).not.toBe(before.pid);
    await expectStillOn('hoarding');
  });

  it('a server admin override to InProcess runs it in the coordinator after a restart', async () => {
    await db().plugin.update({
      where: { id: plugin('apart').pluginId },
      data: { executionModeOverride: PluginExecutionMode.InProcess },
    });

    await coordinator().restart();

    await expect(gatewayOf('apart').searchGames(freshQuery())).resolves.toEqual(THE_GAME_THEN_DONE);
    await expect(whereItRuns('apart')).resolves.toEqual({
      pid: coordinator().pid,
      parentPid: expect.any(Number),
      networkAllowed: true,
    });

    // The others still run apart.
    expect((await whereItRuns('hanging')).parentPid).toBe(coordinator().pid);
  });
});
