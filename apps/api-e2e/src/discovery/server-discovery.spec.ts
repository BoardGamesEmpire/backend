import type { Plugin } from '@bge/database';
import { PluginCategory, PluginScope } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { arrangeInventoryPlugin, arrangePluginLoad } from '../plugin/inventory-fixtures';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * The version the api under test was stamped with, from the root package.json.
 * At 0.0.0, before the first release, the api has no server version to report
 * (#2018). Worked out here, so a release doesn't break this suite.
 */
const { version: STAMPED_VERSION } = JSON.parse(
  readFileSync(join(__dirname, '..', '..', '..', '..', 'package.json'), 'utf8'),
) as { version: string };
const EXPECTED_VERSION = STAMPED_VERSION === '0.0.0' ? {} : { serverVersion: STAMPED_VERSION };

/**
 * Signed-in server discovery on the wire (#78): who may read it, its shape,
 * which plugins it lists and in which language, that it is never served from
 * a cache, and that the bge-identity document points at it.
 *
 * Plugin rows and plugin load records are arranged directly, as the other
 * plugin suites do. The read lists every running server-scope plugin, so each
 * test asserts on its own slug, never on the whole list.
 */
describe('signed-in server discovery (#78)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const PATH = '/api/discovery/server';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  /** The processes the load records name, removed once the suite ends. */
  const processIds: string[] = [];

  afterAll(async () => {
    await db.client.pluginProcessLoad.deleteMany({ where: { processId: { in: processIds } } });
    await db.close();
  });

  /** A server-scope plugin switched on, which no process has loaded. */
  const arrangeSwitchedOn = (row: Record<string, unknown> = {}): Promise<Plugin> =>
    arrangeInventoryPlugin(db.client, { row: { scope: PluginScope.Server, enabled: true, ...row } });

  const arrangeLoad = async (plugin: Plugin, overrides?: Parameters<typeof arrangePluginLoad>[2]): Promise<void> => {
    const { processId } = await arrangePluginLoad(db.client, plugin, overrides);
    processIds.push(processId);
  };

  const arrangeRunning = async (row: Record<string, unknown> = {}): Promise<Plugin> => {
    const plugin = await arrangeSwitchedOn(row);
    await arrangeLoad(plugin);

    return plugin;
  };

  const readAs = async (headers: Record<string, string>) => request(baseUrl).get(PATH).set(headers).expect(200);

  type Listed = { category: string; displayName: string; slug: string };

  const entryFor = (body: { serverPlugins: Listed[] }, slug: string) =>
    body.serverPlugins.find((entry) => entry.slug === slug);

  it('refuses an unauthenticated request', async () => {
    await request(baseUrl).get(PATH).expect(401);
  });

  it('answers a registered user with the documented shape', async () => {
    const user = await actors.user();

    const { body } = await readAs(user.headers);

    expect(Object.keys(body).sort()).toEqual(
      ['coreAreas', 'discoverySchemaVersion', 'serverPlugins', ...Object.keys(EXPECTED_VERSION)].sort(),
    );
    expect(body).toMatchObject(EXPECTED_VERSION);
    expect(body.discoverySchemaVersion).toBe(1);
    expect(body.coreAreas).toEqual({ households: true, events: true, friendships: true });
    expect(Array.isArray(body.serverPlugins)).toBe(true);
  });

  it('answers an anonymous user the same way, server version (#2018) and plugins included', async () => {
    const anonymousUser = await actors.anonymous();
    // An anonymous user holds no plugin read, so this fails if the read is
    // ever composed under the actor's ceiling.
    const plugin = await arrangeRunning();

    const { body } = await readAs(anonymousUser.headers);

    expect(body).toMatchObject(EXPECTED_VERSION);
    expect(body.coreAreas).toEqual({ households: true, events: true, friendships: true });
    expect(entryFor(body, plugin.slug)).toEqual({
      slug: plugin.slug,
      category: 'FeedbackSink',
      displayName: 'Inventory Fixture',
    });
  });

  it('lists a running server-scope plugin by slug, plugin category and display name, and nothing more', async () => {
    const user = await actors.user();
    const plugin = await arrangeRunning();

    const { body } = await readAs(user.headers);

    expect(entryFor(body, plugin.slug)).toEqual({
      slug: plugin.slug,
      category: 'FeedbackSink',
      displayName: 'Inventory Fixture',
    });
  });

  // Only `en` is a supported locale (#135), so the api never hands this read a
  // `de` locale, although the fixture plugin manifest carries a German name.
  // That the request locale reaches the plugin manifest is proven in the unit
  // specs, where the locale is supplied directly. What e2e can pin is that a language the server
  // does not ship degrades to the default display name rather than erroring or emptying it.
  it('gives the display name in the default language for a language the server does not ship', async () => {
    const user = await actors.user();
    const plugin = await arrangeRunning();

    const { body } = await readAs({ ...user.headers, 'Accept-Language': 'de' });

    expect(entryFor(body, plugin.slug)?.displayName).toBe('Inventory Fixture');
  });

  it('drops a plugin on the next read once it is switched off', async () => {
    const user = await actors.user();
    const plugin = await arrangeRunning();

    expect(entryFor((await readAs(user.headers)).body, plugin.slug)).toBeDefined();

    await db.client.plugin.update({ where: { id: plugin.id }, data: { enabled: false } });

    expect(entryFor((await readAs(user.headers)).body, plugin.slug)).toBeUndefined();
  });

  it('leaves out uninstalled, household-scope and failed-to-load plugins', async () => {
    const user = await actors.user();
    // The running one is the control: the read lists it, so the absences
    // below come from the filter, not from an empty or failing read.
    const running = await arrangeRunning();
    const uninstalled = await arrangeRunning({ uninstalledAt: new Date() });
    const householdScope = await arrangeRunning({ scope: PluginScope.Household });
    // Switched back on after the loader quarantined it: the failure stays
    // marked until a restart loads it, so it is not running.
    const failedToLoad = await arrangeRunning({ loadFailed: true, loadError: 'entrypoint missing' });

    const { body } = await readAs(user.headers);

    expect(entryFor(body, running.slug)).toBeDefined();
    expect(entryFor(body, uninstalled.slug)).toBeUndefined();
    expect(entryFor(body, householdScope.slug)).toBeUndefined();
    expect(entryFor(body, failedToLoad.slug)).toBeUndefined();
  });

  it('leaves out a plugin switched on but not loaded yet (#1325)', async () => {
    const user = await actors.user();
    const running = await arrangeRunning();
    const waiting = await arrangeSwitchedOn({ restartRequired: true });

    const { body } = await readAs(user.headers);

    expect(entryFor(body, running.slug)).toBeDefined();
    expect(entryFor(body, waiting.slug)).toBeUndefined();
  });

  // An update keeps the install's `installedAt`, so the load record of the
  // version still running is a record of this install.
  it('keeps an updated plugin whose old version is still running (#1325)', async () => {
    const user = await actors.user();
    const updated = await arrangeRunning({ restartRequired: true });

    const { body } = await readAs(user.headers);

    expect(entryFor(body, updated.slug)).toBeDefined();
  });

  it('lists a data-gateway plugin the coordinator has loaded (#1325)', async () => {
    const user = await actors.user();
    const plugin = await arrangeSwitchedOn({ category: PluginCategory.DataGateway });
    await arrangeLoad(plugin, { processRole: 'coordinator' });

    const { body } = await readAs(user.headers);

    expect(entryFor(body, plugin.slug)).toMatchObject({ category: 'DataGateway' });
  });

  it('leaves out a plugin whose only load is for an earlier install (#1325)', async () => {
    const user = await actors.user();
    const running = await arrangeRunning();
    const reinstalled = await arrangeSwitchedOn();
    await arrangeLoad(reinstalled, { installedAt: new Date(reinstalled.installedAt.getTime() - 60_000) });

    const { body } = await readAs(user.headers);

    expect(entryFor(body, running.slug)).toBeDefined();
    expect(entryFor(body, reinstalled.slug)).toBeUndefined();
  });

  it('is private, never cached by the api, and revalidates to 304', async () => {
    const user = await actors.user();

    const first = await readAs(user.headers);

    expect(first.headers['cache-control']).toBe('private, no-cache');
    // A route the api caches reports its lookup in X-Cache; this one sends none.
    expect(first.headers['x-cache']).toBeUndefined();
    expect(first.headers['etag']).toEqual(expect.any(String));

    await request(baseUrl)
      .get(PATH)
      .set({ ...user.headers, 'If-None-Match': first.headers['etag'] })
      .expect(304);
  });

  // That document answers with no session at all, so a version there would reach a
  // scanner that never signs in. One that signs in anonymously reads the version from
  // signed-in discovery, which #2018 accepts.
  it('keeps the server version out of the public bge-identity document', async () => {
    const { body } = await request(baseUrl).get('/.well-known/bge-identity').expect(200);

    expect(
      Object.keys(body)
        .filter((key) => /version/i.test(key))
        .sort(),
    ).toEqual(['bge_max_client_version', 'bge_min_client_version', 'well_known_schema_version']);
  });

  it('is where the bge-identity document points', async () => {
    const user = await actors.user();

    const identity = await request(baseUrl).get('/.well-known/bge-identity').expect(200);
    const pointer = identity.body.bge_server_discovery_endpoint;

    expect(pointer).toBe(PATH);
    await request(baseUrl).get(pointer).set(user.headers).expect(200);
  });
});
