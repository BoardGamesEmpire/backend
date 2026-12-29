import type { Plugin } from '@bge/database';
import { PluginExecutionMode, PluginGrantStatus, PluginReleaseChannel, ResourceType, RiskLevel } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey, mintApiKeyWithArrangedScopes } from '../support/api-key';
import { deferredRequest } from '../support/deferred-request';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { readStagedShownRisks } from './consent-act-fixtures';
import { arrangeInventoryPlugin, INVENTORY_STAGING_ID } from './inventory-fixtures';
import { INSTALLED_SHA256 } from './plugin-row-fixtures';

/**
 * The server plugin writes gate on a type-level `can(manage, Plugin)`, which a
 * key's `manage:plugin` passes whatever plugin its scope names, and the service
 * seam checks only that the acting user is a server admin: it never sees the
 * key. So an Admin's key pinned to plugin A could uninstall plugin B (#978).
 *
 * Each write now resolves its slug under the actor's `manage` ceiling first,
 * as the reads do under `read` (#789), and answers a plugin outside the key's
 * scope exactly as it answers a slug never installed. The check runs before
 * the service, so nothing is written and no other state shows through.
 *
 * Every request carries a body its DTO accepts, since validation runs before
 * the handler and a 400 would hide the answer under test.
 */
describe('server plugin writes through a key scoped to one plugin (#978)', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  /**
   * The sha every inventory fixture plugin is installed with, so a review act
   * names its plugin manifest without reading the consent surface first.
   */
  const INSTALLED_SHA = 'a'.repeat(64);

  const WRITES = {
    // The Server unit's review act grants the fixture's required server-scope
    // permission, which no consent decision covers yet (#1336).
    'POST /plugins/:slug/consent/review': (actor, slug) =>
      request(baseUrl)
        .post(`/api/plugins/${slug}/consent/review`)
        .set(actor.headers)
        .send({
          manifestSha256: INSTALLED_SHA,
          answers: [
            {
              permissionSlug: `plugin|${slug}|manage:digest`,
              status: PluginGrantStatus.Granted,
              riskLevel: RiskLevel.Low,
            },
          ],
        }),
    'POST /plugins/:slug/enable': (actor, slug) =>
      request(baseUrl).post(`/api/plugins/${slug}/enable`).set(actor.headers).send({}),
    'POST /plugins/:slug/disable': (actor, slug) =>
      request(baseUrl).post(`/api/plugins/${slug}/disable`).set(actor.headers).send({}),
    'PATCH /plugins/:slug/settings': (actor, slug) =>
      request(baseUrl).patch(`/api/plugins/${slug}/settings`).set(actor.headers).send({ config: {} }),
    // In-process, which every category can honour, so a 409 can't hide the answer (#197).
    'PATCH /plugins/:slug/execution-mode': (actor, slug) =>
      request(baseUrl)
        .patch(`/api/plugins/${slug}/execution-mode`)
        .set(actor.headers)
        .send({ mode: PluginExecutionMode.InProcess }),
    'PATCH /plugins/:slug/release-channels': (actor, slug) =>
      request(baseUrl)
        .patch(`/api/plugins/${slug}/release-channels`)
        .set(actor.headers)
        .send({ extraReleaseChannels: [PluginReleaseChannel.Beta] }),
    'PATCH /plugins/:slug/update-check': (actor, slug) =>
      request(baseUrl).patch(`/api/plugins/${slug}/update-check`).set(actor.headers).send({ enabled: true }),
    'POST /plugins/:slug/update-check': (actor, slug) =>
      request(baseUrl).post(`/api/plugins/${slug}/update-check`).set(actor.headers).send({}),
    'POST /plugins/:slug/uninstall': (actor, slug) =>
      request(baseUrl).post(`/api/plugins/${slug}/uninstall`).set(actor.headers).send({}),
    'POST /plugins/:slug/update/approve': (actor, slug) =>
      deferredRequest(
        () => readStagedShownRisks(baseUrl, actor, slug),
        (shownRisks) =>
          request(baseUrl)
            .post(`/api/plugins/${slug}/update/approve`)
            .set(actor.headers)
            .send({ stagingId: INVENTORY_STAGING_ID, shownRisks }),
      ),
    'POST /plugins/:slug/update/reject': (actor, slug) =>
      request(baseUrl)
        .post(`/api/plugins/${slug}/update/reject`)
        .set(actor.headers)
        .send({ stagingId: INVENTORY_STAGING_ID }),
    'POST /plugins/:slug/update/stage': (actor, slug) =>
      request(baseUrl).post(`/api/plugins/${slug}/update/stage`).set(actor.headers).send({ sha256: INSTALLED_SHA256 }),
  } as const satisfies Record<string, (actor: Caller, slug: string) => PromiseLike<request.Response>>;

  type Write = keyof typeof WRITES;

  const answers = async (actor: Caller, slug: string): Promise<Record<string, [number, unknown]>> => {
    const answered: Record<string, [number, unknown]> = {};

    for (const [name, send] of Object.entries(WRITES)) {
      const response = await send(actor, slug);
      answered[name] = [response.status, response.body.code];
    }

    return answered;
  };

  /** Sends each write in order, to its own slug, and records each status. */
  const statusesOf = async (actor: Caller, sends: readonly (readonly [Write, string])[]) => {
    const statuses: [Write, number][] = [];

    for (const [name, slug] of sends) {
      statuses.push([name, (await WRITES[name](actor, slug)).status]);
    }

    return statuses;
  };

  /**
   * `manage:plugin`, pinned to `scoped` when it is given. The route refuses a
   * pinned `manage:plugin` (#1366), so only a pinned key's scopes are arranged
   * (#1418).
   */
  const manageKey = (owner: SessionActor, scoped?: Plugin) =>
    scoped === undefined
      ? mintApiKey(baseUrl, db.client, owner, { slugs: ['manage:plugin'], resourceType: ResourceType.Plugin })
      : mintApiKeyWithArrangedScopes(baseUrl, db.client, owner, {
          slugs: ['manage:plugin'],
          resourceType: ResourceType.Plugin,
          resourceId: scoped.id,
        });

  /** What a write could change: the plugin's row and its grants. */
  const stateOf = async (plugin: Plugin) => ({
    row: await db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } }),
    grants: await db.client.pluginGrant.count({ where: { pluginId: plugin.id } }),
  });

  it('answers 404 on all twelve for any other plugin, whatever its state, and leaves it unchanged', async () => {
    const admin = await actors.admin();
    const [scoped, live, gone, staged] = await Promise.all([
      arrangeInventoryPlugin(db.client),
      arrangeInventoryPlugin(db.client),
      arrangeInventoryPlugin(db.client, { row: { uninstalledAt: new Date() } }),
      arrangeInventoryPlugin(db.client, { stagedVersion: '9.9.9' }),
    ]);
    const key = await manageKey(admin, scoped);
    const missing = `missing-${randomUUID()}`;
    const statesOfOthers = async () => ({
      live: await stateOf(live),
      gone: await stateOf(gone),
      staged: await stateOf(staged),
    });
    const before = await statesOfOthers();

    // What each route answers a slug never installed: its own code, the one
    // its service draws for an unknown slug.
    const unknown = await answers(admin, missing);
    expect(unknown).toEqual({
      'POST /plugins/:slug/consent/review': [404, 'PLUGIN_UNIT_PLUGIN_NOT_FOUND'],
      'POST /plugins/:slug/enable': [404, 'PLUGIN_LIFECYCLE_NOT_FOUND'],
      'POST /plugins/:slug/disable': [404, 'PLUGIN_LIFECYCLE_NOT_FOUND'],
      'PATCH /plugins/:slug/settings': [404, 'PLUGIN_LIFECYCLE_NOT_FOUND'],
      'PATCH /plugins/:slug/execution-mode': [404, 'PLUGIN_LIFECYCLE_NOT_FOUND'],
      'PATCH /plugins/:slug/release-channels': [404, 'PLUGIN_LIFECYCLE_NOT_FOUND'],
      'PATCH /plugins/:slug/update-check': [404, 'PLUGIN_LIFECYCLE_NOT_FOUND'],
      'POST /plugins/:slug/update-check': [404, 'PLUGIN_LIFECYCLE_NOT_FOUND'],
      'POST /plugins/:slug/uninstall': [404, 'PLUGIN_LIFECYCLE_NOT_FOUND'],
      'POST /plugins/:slug/update/approve': [404, 'PLUGIN_UPDATE_PLUGIN_NOT_FOUND'],
      'POST /plugins/:slug/update/reject': [404, 'PLUGIN_UPDATE_PLUGIN_NOT_FOUND'],
      'POST /plugins/:slug/update/stage': [404, 'PLUGIN_UPDATE_PLUGIN_NOT_FOUND'],
    });

    const others = { missing, live: live.slug, gone: gone.slug, staged: staged.slug };
    const answered: Record<string, unknown> = {};
    for (const [state, slug] of Object.entries(others)) {
      answered[state] = await answers(key, slug);
    }

    expect(answered).toEqual(Object.fromEntries(Object.keys(others).map((state) => [state, unknown])));
    await expect(statesOfOthers()).resolves.toEqual(before);

    // The controls, once nothing else needs the plugins as they were: the key
    // writes its own plugin, and an unpinned key from the same owner reaches
    // the others on all twelve writes, so the 404s above are the pin's. Staging
    // the checksum the plugin already runs answers it as it is (#1096).
    expect(
      await statusesOf(key, [
        ['POST /plugins/:slug/enable', scoped.slug],
        ['POST /plugins/:slug/disable', scoped.slug],
        ['PATCH /plugins/:slug/settings', scoped.slug],
        ['PATCH /plugins/:slug/execution-mode', scoped.slug],
        ['PATCH /plugins/:slug/release-channels', scoped.slug],
        ['PATCH /plugins/:slug/update-check', scoped.slug],
        ['POST /plugins/:slug/update-check', scoped.slug],
        ['POST /plugins/:slug/update/stage', scoped.slug],
      ]),
    ).toEqual([
      ['POST /plugins/:slug/enable', 200],
      ['POST /plugins/:slug/disable', 200],
      ['PATCH /plugins/:slug/settings', 200],
      ['PATCH /plugins/:slug/execution-mode', 200],
      ['PATCH /plugins/:slug/release-channels', 200],
      ['PATCH /plugins/:slug/update-check', 200],
      ['POST /plugins/:slug/update-check', 200],
      ['POST /plugins/:slug/update/stage', 200],
    ]);

    // An approval consumes its staged update, so the approval gets a plugin
    // of its own and the rejection keeps `staged`. Uninstalling comes last.
    const approvable = await arrangeInventoryPlugin(db.client, { stagedVersion: '9.9.9' });
    const unpinned = await manageKey(admin);
    expect(
      await statusesOf(unpinned, [
        ['POST /plugins/:slug/consent/review', live.slug],
        ['POST /plugins/:slug/disable', live.slug],
        ['POST /plugins/:slug/enable', live.slug],
        ['PATCH /plugins/:slug/settings', live.slug],
        ['PATCH /plugins/:slug/execution-mode', live.slug],
        ['PATCH /plugins/:slug/release-channels', live.slug],
        ['PATCH /plugins/:slug/update-check', live.slug],
        ['POST /plugins/:slug/update-check', live.slug],
        ['POST /plugins/:slug/update/approve', approvable.slug],
        ['POST /plugins/:slug/update/reject', staged.slug],
        ['POST /plugins/:slug/update/stage', live.slug],
        ['POST /plugins/:slug/enable', gone.slug],
        ['POST /plugins/:slug/uninstall', live.slug],
      ]),
    ).toEqual([
      ['POST /plugins/:slug/consent/review', 200],
      ['POST /plugins/:slug/disable', 200],
      ['POST /plugins/:slug/enable', 200],
      ['PATCH /plugins/:slug/settings', 200],
      ['PATCH /plugins/:slug/execution-mode', 200],
      ['PATCH /plugins/:slug/release-channels', 200],
      ['PATCH /plugins/:slug/update-check', 200],
      ['POST /plugins/:slug/update-check', 200],
      ['POST /plugins/:slug/update/approve', 200],
      ['POST /plugins/:slug/update/reject', 200],
      ['POST /plugins/:slug/update/stage', 200],
      ['POST /plugins/:slug/enable', 410],
      ['POST /plugins/:slug/uninstall', 200],
    ]);
  });
});
