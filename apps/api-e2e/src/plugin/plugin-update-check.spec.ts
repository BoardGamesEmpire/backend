import { NotificationType, PluginLifecycleEventType, PluginReleaseChannel } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { pollUntil } from '@bge/testing-e2e/poll';
import type { PluginManifestOverrides } from '@boardgamesempire/plugin-manifest';
import request from 'supertest';
import { unreadNotifications } from '../notification/notification-wire';
import { resetDatabase } from '../support/database-reset';
import { requireBaseUrl } from '../support/e2e-env';
import type { FakePluginRegistry } from '../support/fake-plugin-registry';
import { FAKE_REGISTRY_INDEX_PATH, startFakePluginRegistry } from '../support/fake-plugin-registry';
import type { LoopbackAllowance } from '../support/loopback-allowance';
import { readLoopbackAllowance } from '../support/loopback-allowance';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { BuiltArtifact } from './plugin-artifact-fixtures';
import { ARTIFACTS_PATH, artifactRoutes, buildArtifact, freshPluginSlug } from './plugin-artifact-fixtures';

/**
 * A server admin checking an installed plugin for a newer release (#1099),
 * against a registry the spec runs in its own process. An author's update
 * address must be https, and the e2e servers speak http, so only the registry
 * is a source here.
 *
 * `afterEach` removes the source the test added, since
 * `plugin_registry_sources` is a preserved table, and `afterAll` puts the
 * outbound HTTP policy back.
 */
describe('the plugin update check (#1099)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const { install } = artifactRoutes(baseUrl);
  const REGISTRY = 'e2e-updates';
  const PLUGINS_PATH = '/api/plugins';
  const UNREAD_PATH = '/api/notifications/unread';
  const ADVISORY = 'Fixes a token leak.';
  const LIFECYCLE_ROW_LANDS_MS = 5_000;

  let db: TestDatabase;
  let actors: Actors;
  let registry: FakePluginRegistry;
  let loopback: LoopbackAllowance;

  /** A release of `artifact`, served from the fake registry at its own path. */
  const releaseOf = (artifact: BuiltArtifact, extra: Record<string, string> = {}) => {
    const path = `/artifacts/${artifact.sha256}.tgz`;
    registry.serveArtifact(path, artifact.bytes);

    return { version: artifact.version, tarballUrl: `${registry.url}${path}`, sha256: artifact.sha256, ...extra };
  };

  /** Lists `plugin` in the registry with these releases, by channel. */
  const list = (plugin: BuiltArtifact, releases: Record<string, ReturnType<typeof releaseOf>>) =>
    registry.serve({
      registrySchemaVersion: 1,
      slug: REGISTRY,
      name: 'Update registry',
      plugins: [
        {
          slug: plugin.slug,
          displayName: { en: plugin.displayName },
          description: { en: 'Sends a digest.' },
          author: { name: 'Someone', githubHandle: 'someone' },
          category: plugin.manifest.category,
          official: true,
          releases,
        },
      ],
    });

  const versionOf = (slug: string, version: string, manifest: PluginManifestOverrides = {}) =>
    buildArtifact({ slug, manifest: { displayName: { en: `Checked ${slug}` }, ...manifest, version } });

  const postEntry = (actor: SessionActor, slug: string, version: string) =>
    request(baseUrl)
      .post(ARTIFACTS_PATH)
      .set(actor.headers)
      .send({ registry: { registrySlug: REGISTRY, slug, version } });

  /** Adds the registry and installs version 1.2.0 of a fresh plugin from it, so the plugin follows it. */
  const installFromRegistry = async (admin: SessionActor): Promise<BuiltArtifact> => {
    const first = await versionOf(freshPluginSlug('checked'), '1.2.0');
    list(first, { stable: releaseOf(first) });
    await request(baseUrl)
      .post('/api/plugin-registries')
      .set(admin.headers)
      .send({ indexUrl: `${registry.url}${FAKE_REGISTRY_INDEX_PATH}` })
      .expect(201);
    await postEntry(admin, first.slug, first.version).expect(200);
    await install(admin, { sha256: first.sha256 }).expect(201);

    return first;
  };

  /** Lists 1.3.0 beside the installed 1.2.0, and answers it. */
  const releaseNext = async (
    first: BuiltArtifact,
    extra: Record<string, string> = {},
    manifest: PluginManifestOverrides = {},
  ): Promise<BuiltArtifact> => {
    const next = await versionOf(first.slug, '1.3.0', manifest);
    list(first, { stable: releaseOf(next, extra) });

    return next;
  };

  const checkNow = (actor: SessionActor, slug: string) =>
    request(baseUrl).post(`${PLUGINS_PATH}/${slug}/update-check`).set(actor.headers);

  const setCheck = (actor: SessionActor, slug: string, enabled: boolean) =>
    request(baseUrl).patch(`${PLUGINS_PATH}/${slug}/update-check`).set(actor.headers).send({ enabled });

  const readUpdateCheck = async (actor: SessionActor, slug: string) => {
    const { body } = await request(baseUrl).get(`${PLUGINS_PATH}/${slug}`).set(actor.headers).expect(200);

    return body.plugin.updateCheck;
  };

  const stage = (actor: SessionActor, slug: string, sha256: string) =>
    request(baseUrl).post(`${PLUGINS_PATH}/${slug}/update/stage`).set(actor.headers).send({ sha256 });

  const pluginRow = (slug: string) => db.client.plugin.findUniqueOrThrow({ where: { slug } });

  const lifecycleRows = (pluginId: string, event: PluginLifecycleEventType) =>
    pollUntil(
      async () => {
        const rows = await db.client.pluginLifecycleEvent.findMany({ where: { pluginId, event } });

        return rows.length > 0 ? rows : undefined;
      },
      { description: `the ${event} lifecycle row of ${pluginId}`, timeoutMs: LIFECYCLE_ROW_LANDS_MS },
    );

  beforeAll(async () => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
    registry = await startFakePluginRegistry();

    // What `afterAll` puts back, read before anything changes.
    loopback = await readLoopbackAllowance({ actors, baseUrl, db, probeOrigin: registry.url });

    // The sweep between tests has not run yet at this point, so the users of
    // whichever file ran before this one are still here, and one of them holds
    // the Owner seat this hook needs (#1097).
    await resetDatabase(db.client, db.schema);

    await loopback.allow();
  });

  afterEach(async () => {
    await db.client.pluginRegistrySource.deleteMany({ where: { slug: REGISTRY } });
  });

  afterAll(async () => {
    // Each restore is tried whatever the others do, then the first failure is thrown.
    const failures: unknown[] = [];
    const attempt = async (restore: () => Promise<unknown>) => {
      try {
        await restore();
      } catch (error) {
        failures.push(error);
      }
    };

    await attempt(() => loopback.restore());
    await attempt(() => registry.close());
    await attempt(() => db.close());

    if (failures.length > 0) {
      throw failures[0];
    }
  });

  it('finds a newer release on request, with the scheduled check still off, and stages nothing', async () => {
    const admin = await actors.admin();
    const first = await installFromRegistry(admin);

    const nothing = await checkNow(admin, first.slug).expect(200);

    expect(nothing.body).toMatchObject({
      message: `No newer version of '${first.slug}' was found.`,
      updateCheck: { enabled: false, available: null, problems: [] },
    });

    const next = await releaseNext(first, { releaseNotes: 'Faster digests.' });
    const requests = registry.requestCount;

    const found = await checkNow(admin, first.slug).expect(200);

    const available = {
      version: '1.3.0',
      channel: PluginReleaseChannel.Stable,
      registrySlug: REGISTRY,
      sha256: next.sha256,
      releaseNotes: 'Faster digests.',
      securityAdvisory: null,
    };
    expect(found.body).toMatchObject({
      message: `Version 1.3.0 of '${first.slug}' is available.`,
      updateCheck: { enabled: false, available, problems: [] },
    });
    expect(await readUpdateCheck(admin, first.slug)).toMatchObject({
      enabled: false,
      lastCheckedAt: expect.any(String),
      available,
    });
    expect(await pluginRow(first.slug)).toMatchObject({ version: '1.2.0', pendingVersion: null });
    // The index alone: the release it lists is never downloaded.
    expect(registry.requestCount).toBe(requests + 1);
  });

  it('finds a Beta release only once the plugin has the Beta release channel', async () => {
    const admin = await actors.admin();
    const first = await installFromRegistry(admin);
    const beta = await versionOf(first.slug, '1.3.0-beta.1');
    list(first, { stable: releaseOf(first), beta: releaseOf(beta) });

    const before = await checkNow(admin, first.slug).expect(200);
    expect(before.body.updateCheck.available).toBeNull();

    await request(baseUrl)
      .patch(`${PLUGINS_PATH}/${first.slug}/release-channels`)
      .set(admin.headers)
      .send({ extraReleaseChannels: [PluginReleaseChannel.Beta] })
      .expect(200);
    const after = await checkNow(admin, first.slug).expect(200);

    expect(after.body.updateCheck).toMatchObject({
      extraReleaseChannels: [PluginReleaseChannel.Beta],
      available: { version: '1.3.0-beta.1', channel: PluginReleaseChannel.Beta },
    });
  });

  it('tells each server admin once of an advisory over two checks, one added between them too, and records one check', async () => {
    const owner = await actors.owner();
    const admin = await actors.admin();
    const other = await actors.admin();
    const user = await actors.user();
    const first = await installFromRegistry(admin);
    await releaseNext(first, { securityAdvisory: ADVISORY });

    await checkNow(admin, first.slug).expect(200);
    const later = await actors.admin();
    await checkNow(admin, first.slug).expect(200);

    const told = await db.client.notification.findMany({
      where: { type: NotificationType.PluginSecurityAdvisory },
      select: { userId: true },
    });
    expect(told.map((row) => row.userId).sort()).toEqual(
      [owner.user.id, admin.user.id, other.user.id, later.user.id].sort(),
    );

    const unreadOf = async (actor: SessionActor) => {
      const response = await request(baseUrl).get(UNREAD_PATH).set(actor.headers).expect(200);

      return unreadNotifications(response, `GET ${UNREAD_PATH}`).filter(
        (row) => row.type === NotificationType.PluginSecurityAdvisory,
      );
    };

    expect(await unreadOf(other)).toEqual([
      expect.objectContaining({
        message: {
          title: `A security fix is available for Checked ${first.slug}`,
          body: `Version 1.3.0 is out. The release says: ${ADVISORY}`,
        },
        target: { kind: 'plugin', pluginSlug: first.slug },
      }),
    ]);
    expect(await unreadOf(user)).toEqual([]);

    // A marker: a row the second check raised would have been written before
    // the switch-on's, which is awaited.
    const { id: pluginId } = await pluginRow(first.slug);
    await request(baseUrl).post(`${PLUGINS_PATH}/${first.slug}/enable`).set(admin.headers).send({}).expect(200);
    await lifecycleRows(pluginId, PluginLifecycleEventType.UnitSwitchedOn);
    expect(await lifecycleRows(pluginId, PluginLifecycleEventType.UpdateCheckCompleted)).toHaveLength(1);
  });

  it('tells the server admins of a fix that a newer Beta release is offered over, and offers no withdrawn channel', async () => {
    const admin = await actors.admin();
    const first = await installFromRegistry(admin);
    const fix = await versionOf(first.slug, '1.2.1');
    const beta = await versionOf(first.slug, '1.3.0-beta.1');
    list(first, { stable: releaseOf(fix, { securityAdvisory: ADVISORY }), beta: releaseOf(beta) });
    const acceptChannels = (releaseChannels: PluginReleaseChannel[]) =>
      request(baseUrl)
        .patch(`/api/plugin-registries/${REGISTRY}`)
        .set(admin.headers)
        .send({ releaseChannels })
        .expect(200);
    await acceptChannels([PluginReleaseChannel.Stable, PluginReleaseChannel.Beta]);

    const { body } = await checkNow(admin, first.slug).expect(200);

    const advisories = [
      { version: '1.2.1', channel: PluginReleaseChannel.Stable, registrySlug: REGISTRY, securityAdvisory: ADVISORY },
    ];
    expect(body.updateCheck).toMatchObject({
      available: { version: '1.3.0-beta.1', securityAdvisory: null, url: null },
      advisories,
    });
    const told = await db.client.notification.findMany({
      where: { type: NotificationType.PluginSecurityAdvisory, userId: admin.user.id },
    });
    expect(told).toEqual([expect.objectContaining({ payload: expect.objectContaining({ version: '1.2.1' }) })]);

    // With no new check: the server would refuse to install the Beta release now.
    await acceptChannels([PluginReleaseChannel.Stable]);
    expect(await readUpdateCheck(admin, first.slug)).toMatchObject({
      available: null,
      lastCheckedAt: null,
      advisories,
    });
    await postEntry(admin, first.slug, beta.version).expect(409);
  });

  it('keeps a found release while its registry fails, and drops it when the registry is switched off', async () => {
    const admin = await actors.admin();
    const first = await installFromRegistry(admin);
    await releaseNext(first, { securityAdvisory: ADVISORY });
    await checkNow(admin, first.slug).expect(200);

    registry.failNext(503);
    const failed = await checkNow(admin, first.slug).expect(200);

    expect(failed.body.updateCheck).toMatchObject({
      available: { version: '1.3.0', securityAdvisory: ADVISORY },
      problems: [{ code: 'PLUGIN_REGISTRY_UNREACHABLE', message: expect.any(String) }],
    });

    await request(baseUrl)
      .patch(`/api/plugin-registries/${REGISTRY}`)
      .set(admin.headers)
      .send({ enabled: false })
      .expect(200);
    const switchedOff = await checkNow(admin, first.slug).expect(200);

    expect(switchedOff.body).toMatchObject({
      message: `The server couldn't finish checking '${first.slug}'. See the problems listed.`,
      updateCheck: { available: null, problems: [{ code: 'PLUGIN_REGISTRY_SWITCHED_OFF' }] },
    });
  });

  it('offers nothing once the found release is posted, staged and activated, with no new check', async () => {
    const admin = await actors.admin();
    const first = await installFromRegistry(admin);
    const next = await releaseNext(first);
    const checked = await checkNow(admin, first.slug).expect(200);
    expect(checked.body.updateCheck.available).toMatchObject({ version: '1.3.0' });

    await postEntry(admin, first.slug, next.version).expect(200);
    const staged = await stage(admin, first.slug, next.sha256).expect(200);

    expect(staged.body).toMatchObject({ activated: true });
    expect(await readUpdateCheck(admin, first.slug)).toMatchObject({
      available: null,
      lastCheckedAt: checked.body.updateCheck.lastCheckedAt,
    });
  });

  it('leaves a found release that asks for a new server permission waiting for approval once staged', async () => {
    const admin = await actors.admin();
    const first = await installFromRegistry(admin);
    const next = await releaseNext(
      first,
      {},
      {
        permissions: {
          declares: ['manage:digest'],
          // A seeded core permission the server consents to.
          checks: [
            ...first.manifest.permissions.checks,
            {
              slug: 'read:safe_http_policy',
              required: false,
              reason: { en: 'Inspects the outbound policy before scheduling digest delivery.' },
              consentScope: 'server',
            },
          ],
        },
      },
    );
    await checkNow(admin, first.slug).expect(200);

    await postEntry(admin, first.slug, next.version).expect(200);
    const staged = await stage(admin, first.slug, next.sha256).expect(200);

    expect(staged.body).toMatchObject({ activated: false });
    expect(await pluginRow(first.slug)).toMatchObject({ version: '1.2.0', pendingVersion: '1.3.0' });
    expect(await readUpdateCheck(admin, first.slug)).toMatchObject({ available: { version: '1.3.0' } });
  });

  it('refuses both routes to a member who is not a server admin, before any request', async () => {
    const admin = await actors.admin();
    const first = await installFromRegistry(admin);
    const user = await actors.user();
    const fetches = registry.requestCount;

    await setCheck(user, first.slug, true).expect(403);
    await checkNow(user, first.slug).expect(403);

    expect(registry.requestCount).toBe(fetches);
    expect(await pluginRow(first.slug)).toMatchObject({ updateCheckEnabled: false, lastUpdateCheckAt: null });

    // The control: a server admin turns the check on.
    const saved = await setCheck(admin, first.slug, true).expect(200);
    expect(saved.body.plugin).toMatchObject({ slug: first.slug, updateCheckEnabled: true });
  });
});
