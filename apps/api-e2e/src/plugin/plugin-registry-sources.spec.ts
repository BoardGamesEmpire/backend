import { OFFICIAL_REGISTRY_SOURCE, PluginReleaseChannel, ResourceType } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { pollUntil } from '@bge/testing-e2e/poll';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey, mintApiKeyWithArrangedScopes } from '../support/api-key';
import { resetDatabase } from '../support/database-reset';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { FakePluginRegistry } from '../support/fake-plugin-registry';
import { FAKE_REGISTRY_INDEX_PATH, startFakePluginRegistry } from '../support/fake-plugin-registry';
import type { LoopbackAllowance } from '../support/loopback-allowance';
import { readLoopbackAllowance } from '../support/loopback-allowance';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeInventoryPlugin } from './inventory-fixtures';
import type { BuiltArtifact } from './plugin-artifact-fixtures';
import { ARTIFACTS_PATH, artifactRoutes, buildArtifact } from './plugin-artifact-fixtures';

/**
 * A server admin adding, switching off and removing plugin registry sources,
 * and reading them all at once, end to end (#1101), against two registries the
 * spec runs in its own process.
 *
 * The official source is switched off for the run, so a read of every registry
 * never leaves this machine for the real one. `afterEach` removes the sources a
 * test added, since `plugin_registry_sources` is a preserved table, and
 * `afterAll` puts the official row and the outbound HTTP policy back.
 */
describe('registry sources and the read of every registry (#1101)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const { install, readBack, upload } = artifactRoutes(baseUrl);
  const REGISTRIES_PATH = '/api/plugin-registries';
  const OFFICIAL: string = OFFICIAL_REGISTRY_SOURCE.slug;
  const FIRST = 'e2e-first';
  const SECOND = 'e2e-second';
  const AUDIT_ROW_LANDS_MS = 5_000;

  let db: TestDatabase;
  let actors: Actors;
  let first: FakePluginRegistry;
  let second: FakePluginRegistry;
  let loopback: LoopbackAllowance;
  let officialRow: { enabled: boolean; releaseChannels: PluginReleaseChannel[] };

  const indexUrlOf = (registry: FakePluginRegistry) => `${registry.url}${FAKE_REGISTRY_INDEX_PATH}`;

  const list = (actor: SessionActor) => request(baseUrl).get(REGISTRIES_PATH).set(actor.headers);

  const readAll = (actor: SessionActor) => request(baseUrl).get(`${REGISTRIES_PATH}/entries`).set(actor.headers);

  const readOne = (actor: SessionActor, registrySlug: string) =>
    request(baseUrl).get(`${REGISTRIES_PATH}/${registrySlug}/entries`).set(actor.headers);

  const add = (actor: Caller, indexUrl: string) =>
    request(baseUrl).post(REGISTRIES_PATH).set(actor.headers).send({ indexUrl });

  const change = (actor: Caller, registrySlug: string, body: Record<string, unknown>) =>
    request(baseUrl).patch(`${REGISTRIES_PATH}/${registrySlug}`).set(actor.headers).send(body);

  const remove = (actor: Caller, registrySlug: string) =>
    request(baseUrl).delete(`${REGISTRIES_PATH}/${registrySlug}`).set(actor.headers);

  const postEntry = (
    actor: SessionActor,
    registry: { channel?: PluginReleaseChannel; registrySlug: string; slug: string; version: string },
  ) => request(baseUrl).post(ARTIFACTS_PATH).set(actor.headers).send({ registry });

  /** The audit rows of `event` for `subjectId`, once the audit listener has written one. */
  const auditRowsOf = (event: string, subjectId: string) =>
    pollUntil(
      async () => {
        const rows = await db.client.auditLog.findMany({ where: { event, subjectId } });

        return rows.length > 0 ? rows : undefined;
      },
      { description: `the '${event}' audit row of ${subjectId}`, timeoutMs: AUDIT_ROW_LANDS_MS },
    );

  /**
   * Serves `artifact` from `registry` and answers the release that lists it.
   * Each file has its own path, so one entry can list two.
   */
  const releaseOf = (registry: FakePluginRegistry, artifact: BuiltArtifact, version = artifact.version) => {
    const path = `/artifacts/${artifact.sha256}.tgz`;
    registry.serveArtifact(path, artifact.bytes);

    return { version, tarballUrl: `${registry.url}${path}`, sha256: artifact.sha256 };
  };

  /** One entry of an index, with the releases given by channel. */
  const entryOf = (artifact: BuiltArtifact, releases: Record<string, ReturnType<typeof releaseOf>>) => ({
    slug: artifact.slug,
    displayName: { en: `${artifact.slug} plugin` },
    description: { en: 'Sends a digest.' },
    author: { name: 'Someone', githubHandle: 'someone' },
    category: artifact.manifest.category,
    official: true,
    releases,
  });

  const serveAs = (registry: FakePluginRegistry, slug: string, plugins: unknown[] = []) =>
    registry.serve({ registrySchemaVersion: 1, slug, name: `Registry ${slug}`, plugins });

  /** Adds both registries, each serving an index with no plugins. */
  const addBoth = async (admin: SessionActor) => {
    serveAs(first, FIRST);
    serveAs(second, SECOND);
    await add(admin, indexUrlOf(first)).expect(201);
    await add(admin, indexUrlOf(second)).expect(201);
  };

  const sourceSlugs = async () =>
    (await db.client.pluginRegistrySource.findMany({ select: { slug: true }, orderBy: { slug: 'asc' } })).map(
      (source) => source.slug,
    );

  beforeAll(async () => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
    first = await startFakePluginRegistry();
    second = await startFakePluginRegistry();

    // What `afterAll` puts back, read before anything changes.
    loopback = await readLoopbackAllowance({ actors, baseUrl, db, probeOrigin: first.url });
    officialRow = await db.client.pluginRegistrySource.findUniqueOrThrow({
      where: { slug: OFFICIAL },
      select: { enabled: true, releaseChannels: true },
    });

    // The sweep between tests has not run yet at this point, so the users of
    // whichever file ran before this one are still here, and one of them holds
    // the Owner seat this hook needs (#1097).
    await resetDatabase(db.client, db.schema);

    await loopback.allow();
    await db.client.pluginRegistrySource.update({ where: { slug: OFFICIAL }, data: { enabled: false } });
  });

  afterEach(async () => {
    await db.client.pluginRegistrySource.deleteMany({ where: { slug: { not: OFFICIAL } } });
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

    await attempt(() => db.client.pluginRegistrySource.update({ where: { slug: OFFICIAL }, data: officialRow }));
    await attempt(() => loopback.restore());
    await attempt(() => first.close());
    await attempt(() => second.close());
    await attempt(() => db.close());

    if (failures.length > 0) {
      throw failures[0];
    }
  });

  it("adds a registry by its address under its index's slug, and audits who did", async () => {
    const admin = await actors.admin();
    serveAs(first, FIRST);

    const added = await add(admin, `${indexUrlOf(first)}?token=secret`).expect(201);

    expect(added.body).toMatchObject({
      slug: FIRST,
      name: `Registry ${FIRST}`,
      official: false,
      enabled: true,
      releaseChannels: null,
      indexUrl: indexUrlOf(first),
      registrySchemaVersion: 1,
      lastFetchError: null,
    });
    const { body } = await list(admin).expect(200);
    expect(body.sources).toContainEqual(expect.objectContaining({ slug: FIRST, indexUrl: indexUrlOf(first) }));

    const row = await db.client.pluginRegistrySource.findUniqueOrThrow({ where: { slug: FIRST } });
    const audited = await auditRowsOf('plugin_registry_source.added', row.id);
    expect(audited).toEqual([
      expect.objectContaining({ actorUserId: admin.user.id, subject: 'PluginRegistrySource', action: 'create' }),
    ]);
    // A token in the address is stored for the fetch, and kept out of the log.
    expect(JSON.stringify(audited)).not.toContain('secret');
  });

  it("refuses bge-official's index, and a registry added twice, with 409", async () => {
    const admin = await actors.admin();
    serveAs(first, OFFICIAL);

    const official = await add(admin, indexUrlOf(first)).expect(409);

    expectErrorEnvelope(official, { status: 409, code: 'PLUGIN_REGISTRY_SOURCE_SLUG_TAKEN' });
    expect(official.body).toMatchObject({ registrySlug: OFFICIAL });

    serveAs(first, FIRST);
    await add(admin, indexUrlOf(first)).expect(201);
    const again = await add(admin, indexUrlOf(first)).expect(409);

    expectErrorEnvelope(again, { status: 409, code: 'PLUGIN_REGISTRY_SOURCE_SLUG_TAKEN' });
    expect(await sourceSlugs()).toEqual([OFFICIAL, FIRST]);
  });

  it('answers one of two adds of a registry at once with 201 and the other with 409', async () => {
    const admin = await actors.admin();
    serveAs(first, FIRST);

    const answers = await Promise.all([add(admin, indexUrlOf(first)), add(admin, indexUrlOf(first))]);

    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409]);
    expect(await sourceSlugs()).toEqual([OFFICIAL, FIRST]);
  });

  it('adds nothing for an address it cannot read, or one with a password in it', async () => {
    const admin = await actors.admin();
    first.failNext(503);

    const unread = await add(admin, indexUrlOf(first)).expect(502);

    expectErrorEnvelope(unread, { status: 502, code: 'PLUGIN_REGISTRY_UNREACHABLE' });
    expect(unread.body).toMatchObject({ registrySlug: null, reason: 'upstream-status', upstreamStatus: 503 });

    const fetches = first.requestCount;
    const withPassword = await add(admin, indexUrlOf(first).replace('://', '://user:hunter2@')).expect(422);

    expectErrorEnvelope(withPassword, { status: 422, code: 'PLUGIN_REGISTRY_SOURCE_ADDRESS' });
    expect(withPassword.body).toMatchObject({ reason: 'credentials' });
    expect(first.requestCount).toBe(fetches);
    expect(await sourceSlugs()).toEqual([OFFICIAL]);
  });

  it('lists one slug in two registries as two entries, each with its registry', async () => {
    const admin = await actors.admin();
    await addBoth(admin);
    const artifact = await buildArtifact();
    serveAs(first, FIRST, [entryOf(artifact, { stable: releaseOf(first, artifact) })]);
    serveAs(second, SECOND, [entryOf(artifact, { stable: releaseOf(second, artifact) })]);

    const { body } = await readAll(admin).expect(200);

    expect(body.registries).toEqual([
      expect.objectContaining({ source: expect.objectContaining({ slug: FIRST }), error: null }),
      expect.objectContaining({ source: expect.objectContaining({ slug: SECOND }), error: null }),
    ]);
    expect(body.entries).toEqual([
      expect.objectContaining({ registrySlug: FIRST, slug: artifact.slug }),
      expect.objectContaining({ registrySlug: SECOND, slug: artifact.slug }),
    ]);
  });

  it("answers 200 with a registry's failure beside the other's entries, and with every failure when all fail", async () => {
    const admin = await actors.admin();
    await addBoth(admin);
    const artifact = await buildArtifact();
    serveAs(first, FIRST, [entryOf(artifact, { stable: releaseOf(first, artifact) })]);
    second.failNext(503);

    const one = await readAll(admin).expect(200);

    expect(one.body.entries).toEqual([expect.objectContaining({ registrySlug: FIRST })]);
    expect(one.body.registries[1]).toMatchObject({
      source: { slug: SECOND, lastFetchError: 'PLUGIN_REGISTRY_UNREACHABLE:upstream-status' },
      error: { code: 'PLUGIN_REGISTRY_UNREACHABLE', reason: 'upstream-status', upstreamStatus: 503 },
    });
    // Translated on a 200 by the app's response interceptor.
    expect(one.body.registries[1].error.message).toMatch(/link or a file/);

    first.failNext(503);
    second.failNext(503);

    const all = await readAll(admin).expect(200);

    expect(all.body.entries).toEqual([]);
    expect(all.body.registries.map((registry: { error: { code: string } }) => registry.error.code)).toEqual([
      'PLUGIN_REGISTRY_UNREACHABLE',
      'PLUGIN_REGISTRY_UNREACHABLE',
    ]);
  });

  it("applies each source's own release channels, showing the rest only on its own route", async () => {
    const admin = await actors.admin();
    await addBoth(admin);
    await change(admin, FIRST, { releaseChannels: ['Stable'] }).expect(200);
    const changed = await change(admin, SECOND, { releaseChannels: ['Beta', 'Stable'] }).expect(200);
    expect(changed.body.releaseChannels).toEqual(['Stable', 'Beta']);

    const stable = await buildArtifact({ manifest: { version: '1.2.0' } });
    const beta = await buildArtifact({ slug: stable.slug, manifest: { version: '1.3.0-beta.1' } });
    for (const [registry, slug] of [
      [first, FIRST],
      [second, SECOND],
    ] as const) {
      serveAs(registry, slug, [
        entryOf(stable, { stable: releaseOf(registry, stable), beta: releaseOf(registry, beta) }),
      ]);
    }

    const { body } = await readAll(admin).expect(200);

    const channelsOf = (registrySlug: string) =>
      body.entries
        .find((entry: { registrySlug: string }) => entry.registrySlug === registrySlug)
        .releases.map((release: { channel: string }) => release.channel);
    expect(channelsOf(FIRST)).toEqual(['Stable']);
    expect(channelsOf(SECOND)).toEqual(['Stable', 'Beta']);

    const own = await readOne(admin, FIRST).expect(200);
    expect(own.body.enabledChannels).toEqual(['Stable']);
    expect(own.body.entries[0].releases).toContainEqual(
      expect.objectContaining({ channel: 'Beta', version: '1.3.0-beta.1', enabled: false }),
    );

    const refused = await postEntry(admin, { registrySlug: FIRST, slug: stable.slug, version: beta.version }).expect(
      409,
    );

    expectErrorEnvelope(refused, { status: 409, code: 'PLUGIN_REGISTRY_RELEASE_NOT_OFFERED' });
    expect(await db.client.pluginArtifact.count({ where: { slug: stable.slug } })).toBe(0);
  });

  // The registry's Beta is off, so only the plugin's own setting lets it in.
  it("installs a release on a plugin's extra release channel from its registry, and audits who set it (#1099)", async () => {
    const admin = await actors.admin();
    serveAs(first, FIRST);
    await add(admin, indexUrlOf(first)).expect(201);
    const stable = await buildArtifact({ manifest: { version: '1.2.0' } });
    const beta = await buildArtifact({ slug: stable.slug, manifest: { version: '1.3.0-beta.1' } });
    serveAs(first, FIRST, [entryOf(stable, { stable: releaseOf(first, stable), beta: releaseOf(first, beta) })]);
    // Installed from the registry, so the plugin follows it.
    await postEntry(admin, { registrySlug: FIRST, slug: stable.slug, version: stable.version }).expect(200);
    await install(admin, { sha256: stable.sha256 }).expect(201);
    const entry = { registrySlug: FIRST, slug: stable.slug, version: beta.version };
    const setChannels = (actor: SessionActor, extraReleaseChannels: PluginReleaseChannel[]) =>
      request(baseUrl)
        .patch(`/api/plugins/${stable.slug}/release-channels`)
        .set(actor.headers)
        .send({ extraReleaseChannels });

    const refused = await postEntry(admin, entry).expect(409);

    expectErrorEnvelope(refused, { status: 409, code: 'PLUGIN_REGISTRY_RELEASE_NOT_OFFERED' });
    await setChannels(await actors.user(), [PluginReleaseChannel.Beta]).expect(403);

    const saved = await setChannels(admin, [PluginReleaseChannel.Beta]).expect(200);
    expect(saved.body.plugin).toMatchObject({ slug: stable.slug, extraReleaseChannels: ['Beta'] });

    const posted = await postEntry(admin, entry).expect(200);
    expect(posted.body.artifact.sha256).toBe(beta.sha256);

    // Browsing marks it installable for this plugin; the registry's own channels are as they were.
    const own = await readOne(admin, FIRST).expect(200);
    expect(own.body.enabledChannels).toEqual(['Stable']);
    expect(own.body.entries[0].releases).toContainEqual(expect.objectContaining({ channel: 'Beta', enabled: true }));

    // The same set again writes nothing, so it is audited once.
    await setChannels(admin, [PluginReleaseChannel.Beta]).expect(200);
    const plugin = await db.client.plugin.findUniqueOrThrow({ where: { slug: stable.slug } });
    expect(await auditRowsOf('plugin_update_settings.changed', plugin.id)).toEqual([
      expect.objectContaining({ actorUserId: admin.user.id, subject: 'Plugin', action: 'update' }),
    ]);
  });

  it('takes a version that is on two channels from the channel named, and stable without one', async () => {
    const admin = await actors.admin();
    serveAs(first, FIRST);
    await add(admin, indexUrlOf(first)).expect(201);
    await change(admin, FIRST, { releaseChannels: ['Stable', 'Beta'] }).expect(200);

    const stable = await buildArtifact();
    const beta = await buildArtifact({ slug: stable.slug, indexJs: 'module.exports = { beta: true };' });
    serveAs(first, FIRST, [entryOf(stable, { stable: releaseOf(first, stable), beta: releaseOf(first, beta) })]);
    const entry = { registrySlug: FIRST, slug: stable.slug, version: stable.version };

    const chosen = await postEntry(admin, { ...entry, channel: PluginReleaseChannel.Beta }).expect(200);
    expect(chosen.body.artifact.sha256).toBe(beta.sha256);

    const unnamed = await postEntry(admin, entry).expect(200);
    expect(unnamed.body.artifact.sha256).toBe(stable.sha256);
  });

  it("says when an artifact comes from another registry than the installed version's, or from none (#1102)", async () => {
    const admin = await actors.admin();
    await addBoth(admin);
    const installed = await buildArtifact({ manifest: { version: '1.0.0' } });
    const newer = await buildArtifact({ slug: installed.slug, manifest: { version: '1.1.0' } });
    const byHand = await buildArtifact({ slug: installed.slug, manifest: { version: '1.2.0' } });
    serveAs(first, FIRST, [entryOf(installed, { stable: releaseOf(first, installed) })]);
    serveAs(second, SECOND, [entryOf(newer, { stable: releaseOf(second, newer) })]);
    const fromFirst = { registrySlug: FIRST, slug: installed.slug, version: installed.version };

    await postEntry(admin, fromFirst).expect(200);
    await install(admin, { sha256: installed.sha256 }).expect(201);

    const same = await postEntry(admin, fromFirst).expect(200);
    expect(same.body.installedPlugin).toMatchObject({ registrySlug: FIRST, registryChanged: false });

    const other = await postEntry(admin, { registrySlug: SECOND, slug: newer.slug, version: newer.version }).expect(
      200,
    );
    expect(other.body.artifact.registrySlug).toBe(SECOND);
    expect(other.body.installedPlugin).toMatchObject({
      state: 'installed',
      version: installed.version,
      registrySlug: FIRST,
      registryChanged: true,
    });

    const uploaded = await upload(admin, byHand).expect(200);
    expect(uploaded.body.artifact.registrySlug).toBeNull();
    expect(uploaded.body.installedPlugin).toMatchObject({ registrySlug: FIRST, registryChanged: true });

    // An uninstall keeps the settings, and a reinstall hands them to whatever
    // has the slug, so the notice outlives the uninstall.
    await request(baseUrl).post(`/api/plugins/${installed.slug}/uninstall`).set(admin.headers).send({}).expect(200);
    const afterUninstall = await readBack(admin, byHand.sha256).expect(200);
    expect(afterUninstall.body.installedPlugin).toMatchObject({
      state: 'uninstalled',
      version: installed.version,
      registrySlug: FIRST,
      registryChanged: true,
    });
  });

  it('leaves a switched-off source out of the read of every registry, and installs nothing from it', async () => {
    const admin = await actors.admin();
    serveAs(first, FIRST);
    await add(admin, indexUrlOf(first)).expect(201);
    const artifact = await buildArtifact();
    serveAs(first, FIRST, [entryOf(artifact, { stable: releaseOf(first, artifact) })]);

    const switchedOff = await change(admin, FIRST, { enabled: false }).expect(200);
    expect(switchedOff.body.enabled).toBe(false);

    const all = await readAll(admin).expect(200);
    expect(all.body).toEqual({ registries: [], entries: [] });

    const own = await readOne(admin, FIRST).expect(200);
    expect(own.body.source.enabled).toBe(false);
    expect(own.body.entries).toEqual([expect.objectContaining({ slug: artifact.slug })]);

    const fetches = first.requestCount;
    const refused = await postEntry(admin, {
      registrySlug: FIRST,
      slug: artifact.slug,
      version: artifact.version,
    }).expect(409);

    expectErrorEnvelope(refused, { status: 409, code: 'PLUGIN_REGISTRY_SOURCE_DISABLED' });
    expect(first.requestCount).toBe(fetches);

    const row = await db.client.pluginRegistrySource.findUniqueOrThrow({ where: { slug: FIRST } });
    // The same change again writes nothing, so it is audited once.
    await change(admin, FIRST, { enabled: false }).expect(200);
    expect(await auditRowsOf('plugin_registry_source.updated', row.id)).toEqual([
      expect.objectContaining({ actorUserId: admin.user.id, action: 'update' }),
    ]);
  });

  // Switching a source off stops new plugin artifacts, not one a server admin
  // already posted and reviewed (#1101).
  it('still installs an artifact that was already received when its source was switched off, with a warning', async () => {
    const admin = await actors.admin();
    serveAs(first, FIRST);
    await add(admin, indexUrlOf(first)).expect(201);
    const artifact = await buildArtifact();
    serveAs(first, FIRST, [entryOf(artifact, { stable: releaseOf(first, artifact) })]);
    await postEntry(admin, { registrySlug: FIRST, slug: artifact.slug, version: artifact.version }).expect(200);

    const inUse = await readBack(admin, artifact.sha256).expect(200);
    expect(inUse.body.registryWarning).toBeNull();

    await change(admin, FIRST, { enabled: false }).expect(200);

    const read = await readBack(admin, artifact.sha256).expect(200);
    expect(read.body.registryWarning).toMatchObject({ code: 'PLUGIN_REGISTRY_SWITCHED_OFF', registrySlug: FIRST });
    expect(read.body.registryWarning.message).toMatch(/switched off on this server/);

    // The registry goes for good between the read and the install.
    await remove(admin, FIRST).expect(200);

    const installed = await install(admin, { sha256: artifact.sha256 }).expect(201);
    expect(installed.body.registryWarning).toMatchObject({ code: 'PLUGIN_REGISTRY_REMOVED', registrySlug: FIRST });
    expect(installed.body.registryWarning.message).toMatch(/was removed from this server/);
  });

  it('removes a source, listing the plugins installed from it, which stay as they were', async () => {
    const admin = await actors.admin();
    serveAs(first, FIRST);
    await add(admin, indexUrlOf(first)).expect(201);
    const artifact = await buildArtifact();
    serveAs(first, FIRST, [entryOf(artifact, { stable: releaseOf(first, artifact) })]);
    await postEntry(admin, { registrySlug: FIRST, slug: artifact.slug, version: artifact.version }).expect(200);
    await install(admin, { sha256: artifact.sha256 }).expect(201);
    const source = await db.client.pluginRegistrySource.findUniqueOrThrow({ where: { slug: FIRST } });
    const plugin = await db.client.plugin.findUniqueOrThrow({ where: { slug: artifact.slug } });

    await change(admin, FIRST, { enabled: false }).expect(200);
    const removed = await remove(admin, FIRST).expect(200);

    expect(removed.body).toEqual({ plugins: [{ slug: artifact.slug, version: artifact.version }] });
    expect(await db.client.plugin.findUniqueOrThrow({ where: { slug: artifact.slug } })).toEqual(plugin);
    expect(plugin).toMatchObject({ registrySlug: FIRST, uninstalledAt: null });
    expect(await sourceSlugs()).toEqual([OFFICIAL]);
    await readOne(admin, FIRST).expect(404);
    expect(await auditRowsOf('plugin_registry_source.removed', source.id)).toEqual([
      expect.objectContaining({ actorUserId: admin.user.id, action: 'delete' }),
    ]);
  });

  it('cannot remove the official registry, and refuses a change that names nothing', async () => {
    const admin = await actors.admin();

    const official = await remove(admin, OFFICIAL).expect(409);

    expectErrorEnvelope(official, { status: 409, code: 'PLUGIN_REGISTRY_SOURCE_OFFICIAL' });

    const empty = await change(admin, OFFICIAL, {}).expect(400);
    expectErrorEnvelope(empty, { status: 400, code: 'NOTHING_TO_UPDATE' });

    // No body at all reaches the route the same way.
    const none = await request(baseUrl).patch(`${REGISTRIES_PATH}/${OFFICIAL}`).set(admin.headers).expect(400);
    expectErrorEnvelope(none, { status: 400, code: 'NOTHING_TO_UPDATE' });

    await change(admin, OFFICIAL, { enabled: 'false' }).expect(400);
    await change(admin, OFFICIAL, { releaseChannels: [] }).expect(400);
    expect(await sourceSlugs()).toEqual([OFFICIAL]);
  });

  it('refuses every route to a member who is not a server admin', async () => {
    const admin = await actors.admin();
    serveAs(first, FIRST);
    await add(admin, indexUrlOf(first)).expect(201);
    const user = await actors.user();
    const fetches = first.requestCount;

    await list(user).expect(403);
    await readAll(user).expect(403);
    await readOne(user, FIRST).expect(403);
    await add(user, indexUrlOf(second)).expect(403);
    await change(user, FIRST, { enabled: false }).expect(403);
    await remove(user, FIRST).expect(403);

    expect(first.requestCount).toBe(fetches);
    expect(await db.client.pluginRegistrySource.findUniqueOrThrow({ where: { slug: FIRST } })).toMatchObject({
      enabled: true,
    });
  });

  // The key route refuses to pin `manage:plugin` (#1418), so the pin's rows are
  // arranged. The unpinned key is the control: the refusals are the pin's.
  it("refuses a server admin's key limited to one plugin every change to a source", async () => {
    const admin = await actors.admin();
    serveAs(first, FIRST);
    serveAs(second, SECOND);
    await add(admin, indexUrlOf(first)).expect(201);
    const plugin = await arrangeInventoryPlugin(db.client);
    const scope = { slugs: ['manage:plugin'], resourceType: ResourceType.Plugin };
    const pinned = await mintApiKeyWithArrangedScopes(baseUrl, db.client, admin, { ...scope, resourceId: plugin.id });
    const unpinned = await mintApiKey(baseUrl, db.client, admin, scope);
    const before = await db.client.pluginRegistrySource.findMany({ orderBy: { slug: 'asc' } });

    await add(pinned, indexUrlOf(second)).expect(403);
    await change(pinned, FIRST, { enabled: false }).expect(403);
    await remove(pinned, FIRST).expect(403);

    expect(await db.client.pluginRegistrySource.findMany({ orderBy: { slug: 'asc' } })).toEqual(before);

    await add(unpinned, indexUrlOf(second)).expect(201);
    await change(unpinned, FIRST, { enabled: false }).expect(200);
    await remove(unpinned, FIRST).expect(200);
  });

  it('answers a slug no source can have with 404, and one with a NUL byte as an unreadable path', async () => {
    const admin = await actors.admin();
    const everyRoute = async (registrySlug: string) => [
      await readOne(admin, registrySlug),
      await change(admin, registrySlug, { enabled: false }),
      await remove(admin, registrySlug),
    ];

    for (const refused of await everyRoute('Not_A_Slug')) {
      expectErrorEnvelope(refused, { status: 404, code: 'PLUGIN_REGISTRY_SOURCE_NOT_FOUND' });
    }

    // Refused before routing, for every route of the api (#1261).
    for (const refused of await everyRoute('%00')) {
      expectErrorEnvelope(refused, { status: 400, code: 'REQUEST_PATH_UNREADABLE' });
    }
  });
});
