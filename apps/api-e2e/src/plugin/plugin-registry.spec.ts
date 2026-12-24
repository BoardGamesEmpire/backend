import { OFFICIAL_REGISTRY_SOURCE, PluginReleaseChannel } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { pollUntil } from '@bge/testing-e2e/poll';
import request from 'supertest';
import { resetDatabase } from '../support/database-reset';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { FakePluginRegistry } from '../support/fake-plugin-registry';
import { FAKE_REGISTRY_INDEX_PATH, startFakePluginRegistry } from '../support/fake-plugin-registry';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { BuiltArtifact } from './plugin-artifact-fixtures';
import { ARTIFACTS_PATH, artifactRoutes, buildArtifact } from './plugin-artifact-fixtures';

/**
 * Browsing a plugin registry and installing from one of its entries, end to
 * end (#1097), against a registry the spec runs in its own process.
 *
 * The outbound HTTP policy keeps loopback blocked for the whole suite, so
 * `plugin-artifacts.spec.ts` can prove a loopback link is refused. This spec
 * allows `127.0.0.1/32` through the policy route, as an owner would (which
 * also publishes the change to the api's running policy), for its own run
 * only: `afterAll` puts the policy, the official registry's address, the
 * release channels and the server back, whatever failed. The suite runs one
 * worker, so nothing else sees the allowance.
 */
describe('browsing and installing from a plugin registry (#1097)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const { upload, install } = artifactRoutes(baseUrl);
  const REGISTRIES_PATH = '/api/plugin-registries';
  const POLICY_PATH = '/api/safe-http-policy';
  const SETTINGS_PATH = '/api/system-settings';
  const OFFICIAL: string = OFFICIAL_REGISTRY_SOURCE.slug;
  const SHA = 'a'.repeat(64);

  let db: TestDatabase;
  let actors: Actors;
  let registry: FakePluginRegistry;
  let policy: { allowedCidrs: string[]; id: string };
  let officialIndexUrl: string;
  let releaseChannels: PluginReleaseChannel[];
  let settingsId: string;

  const patchPolicy = (owner: SessionActor, allowedCidrs: string[]) =>
    request(baseUrl).patch(`${POLICY_PATH}/${policy.id}`).set(owner.headers).send({ allowedCidrs });

  const patchChannels = (admin: SessionActor, pluginReleaseChannels: PluginReleaseChannel[]) =>
    request(baseUrl).patch(`${SETTINGS_PATH}/${settingsId}`).set(admin.headers).send({ pluginReleaseChannels });

  const browse = (actor: SessionActor, registrySlug = OFFICIAL) =>
    request(baseUrl).get(`${REGISTRIES_PATH}/${registrySlug}/entries`).set(actor.headers);

  const listSources = (actor: SessionActor) => request(baseUrl).get(REGISTRIES_PATH).set(actor.headers);

  /**
   * Waits until the api's running policy treats loopback as `expected`. The
   * policy route answers once the change is published, and the api's snapshot
   * catches up when the publication reaches it, so neither the answer nor the
   * stored row proves what the next request meets (#1097). The probe is a link
   * to the fake registry: refused by the policy, or a download that fails
   * before placement. Neither writes anything, and a browse would record a
   * fetch that the first test expects not to find.
   */
  const awaitLoopback = (admin: SessionActor, expected: 'allowed' | 'refused') =>
    pollUntil(
      async () => {
        const probe = await request(baseUrl)
          .post(ARTIFACTS_PATH)
          .set(admin.headers)
          .send({ url: `${registry.url}/policy-probe.tgz`, sha256: SHA });
        const refused = probe.body.code === 'PLUGIN_ARTIFACT_LINK_REFUSED' && probe.body.reason === 'blocked-by-policy';

        return refused === (expected === 'refused') ? true : undefined;
      },
      { description: `the api's running policy to have loopback ${expected}` },
    );

  beforeAll(async () => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
    registry = await startFakePluginRegistry();

    // What `afterAll` puts back, read before anything changes.
    const row = await db.client.safeHttpPolicy.findFirstOrThrow({ select: { allowedCidrs: true, id: true } });
    policy = { id: row.id, allowedCidrs: row.allowedCidrs };
    officialIndexUrl = (await db.client.pluginRegistrySource.findUniqueOrThrow({ where: { slug: OFFICIAL } })).indexUrl;
    const settings = await db.client.systemSetting.findUniqueOrThrow({
      where: { singleton: true },
      select: { id: true, pluginReleaseChannels: true },
    });
    settingsId = settings.id;
    releaseChannels = settings.pluginReleaseChannels;

    // The sweep between tests has not run yet at this point, so the users of
    // whichever file ran before this one are still here, and one of them holds
    // the Owner seat this hook needs (#1097).
    await resetDatabase(db.client, db.schema);

    const owner = await actors.owner();
    await patchPolicy(owner, [...policy.allowedCidrs, '127.0.0.1/32']).expect(200);
    await awaitLoopback(await actors.admin(), 'allowed');
    await db.client.pluginRegistrySource.update({
      where: { slug: OFFICIAL },
      data: { indexUrl: `${registry.url}${FAKE_REGISTRY_INDEX_PATH}` },
    });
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

    // The bookkeeping goes back to null on purpose: the source spec's "every
    // server has the official registry" reads these columns on a fresh row and
    // relies on this spec leaving them clear (#1097).
    await attempt(() =>
      db.client.pluginRegistrySource.update({
        where: { slug: OFFICIAL },
        data: { indexUrl: officialIndexUrl, lastFetchError: null, lastFetchedAt: null, registrySchemaVersion: null },
      }),
    );
    await attempt(async () => {
      await patchPolicy(await actors.owner(), policy.allowedCidrs).expect(200);

      // Loopback must be refused again for every spec after this one: the
      // table says what was stored, and the probe that the api applies it.
      const restored = await db.client.safeHttpPolicy.findUniqueOrThrow({ where: { id: policy.id } });
      expect(restored.allowedCidrs).toEqual(policy.allowedCidrs);
      await awaitLoopback(await actors.admin(), 'refused');
    });
    await attempt(() =>
      db.client.systemSetting.update({ where: { id: settingsId }, data: { pluginReleaseChannels: releaseChannels } }),
    );
    await attempt(() => registry.close());
    await attempt(() => db.close());

    if (failures.length > 0) {
      throw failures[0];
    }
  });

  /** One entry of an index, listing `artifact` on the channels given. */
  const entryFor = (
    artifact: BuiltArtifact,
    releases: Record<string, { sha256?: string; version?: string } | undefined> = { stable: {} },
    overrides: Record<string, unknown> = {},
  ) => ({
    slug: artifact.slug,
    displayName: { en: `${artifact.slug} plugin` },
    description: { en: 'Sends a digest.' },
    author: { name: 'Someone', githubHandle: 'someone' },
    category: artifact.manifest.category,
    official: true,
    releases: Object.fromEntries(
      Object.entries(releases).map(([channel, release]) => [
        channel,
        {
          version: release?.version ?? artifact.version,
          tarballUrl: `${registry.url}/artifacts/${artifact.slug}.tgz`,
          sha256: release?.sha256 ?? artifact.sha256,
        },
      ]),
    ),
    ...overrides,
  });

  const indexOf = (plugins: unknown[]) => ({
    registrySchemaVersion: 1,
    slug: OFFICIAL,
    name: 'Fake official registry',
    plugins,
  });

  const sourceRow = (body: { sources: Array<{ slug: string }> }) =>
    body.sources.find((source) => source.slug === OFFICIAL);

  // The first test in the file, and the table starts seeded, so nothing has
  // been read yet.
  it('lists the official registry first, with nothing fetched yet to say about it', async () => {
    const admin = await actors.admin();

    const { body } = await listSources(admin).expect(200);

    expect(body.sources[0]).toMatchObject({
      slug: OFFICIAL,
      name: OFFICIAL_REGISTRY_SOURCE.name,
      official: true,
      lastFetchedAt: null,
      lastFetchError: null,
      registrySchemaVersion: null,
      enabled: true,
      releaseChannels: null,
      indexUrl: `${registry.url}${FAKE_REGISTRY_INDEX_PATH}`,
    });
  });

  it('an unknown registrySchemaVersion is reported as unsupported (#1097)', async () => {
    const admin = await actors.admin();
    registry.serve({ registrySchemaVersion: 2, plugins: [] });

    const refused = await browse(admin).expect(502);

    expectErrorEnvelope(refused, { status: 502, code: 'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED' });
    expect(refused.body).toMatchObject({ registrySlug: OFFICIAL, registrySchemaVersion: 2 });

    const { body } = await listSources(admin).expect(200);
    expect(sourceRow(body)).toMatchObject({
      lastFetchError: 'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED',
      registrySchemaVersion: 2,
    });
  });

  it('an index that names another registry is refused, and nothing of it is shown (#1097)', async () => {
    const admin = await actors.admin();
    registry.serve({ ...indexOf([]), slug: 'someone-else' });

    const refused = await browse(admin).expect(502);

    expectErrorEnvelope(refused, { status: 502, code: 'PLUGIN_REGISTRY_IDENTITY_MISMATCH' });
    expect(refused.body).toMatchObject({ registrySlug: OFFICIAL, indexSlug: 'someone-else' });

    const { body } = await listSources(admin).expect(200);
    expect(sourceRow(body)).toMatchObject({ lastFetchError: 'PLUGIN_REGISTRY_IDENTITY_MISMATCH' });
  });

  it('a body that is not an index, such as a captive portal page, is refused as malformed, never a 500 (#1097)', async () => {
    const admin = await actors.admin();

    for (const body of ['<html>sign in to the wifi</html>', [], null]) {
      registry.serve(body);

      const refused = await browse(admin).expect(502);

      expectErrorEnvelope(refused, { status: 502, code: 'PLUGIN_REGISTRY_INDEX_MALFORMED' });
    }

    const { body } = await listSources(admin).expect(200);
    expect(sourceRow(body)).toMatchObject({ lastFetchError: 'PLUGIN_REGISTRY_INDEX_MALFORMED' });
  });

  it('malformed entries are skipped, valid ones are shown, and official is carried', async () => {
    const admin = await actors.admin();
    const good = await buildArtifact();
    const broken = await buildArtifact();
    // JSON leaves out a key that is undefined, so the entry reaches the server with no category.
    const withoutCategory = { ...entryFor(broken), category: undefined };
    registry.serve(indexOf([entryFor(good), withoutCategory]));

    const { body } = await browse(admin).expect(200);

    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({
      slug: good.slug,
      displayName: `${good.slug} plugin`,
      official: true,
      deprecated: false,
      author: { name: 'Someone', githubHandle: 'someone' },
    });
    expect(body.source).toMatchObject({ slug: OFFICIAL, official: true, lastFetchError: null });
    expect(body.source.lastFetchedAt).not.toBeNull();
    expect(body.source.registrySchemaVersion).toBe(1);
  });

  it('an index with no plugins browses as an empty list (#1097)', async () => {
    registry.serve(indexOf([]));

    const { body } = await browse(await actors.admin()).expect(200);

    expect(body.entries).toEqual([]);
  });

  it('with only stable enabled a beta release is shown as not enabled; switching beta on makes it the newest (#1101)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact({ manifest: { version: '1.2.0' } });
    registry.serve(
      indexOf([
        entryFor(artifact, {
          stable: { version: '1.2.0' },
          beta: { version: '1.3.0-beta.2', sha256: 'b'.repeat(64) },
        }),
      ]),
    );

    try {
      await patchChannels(admin, [PluginReleaseChannel.Stable]).expect(200);

      const beta = { version: '1.3.0-beta.2', channel: 'Beta', sha256: 'b'.repeat(64) };
      const release = { version: '1.2.0', channel: 'Stable', sha256: artifact.sha256, enabled: true };

      const stable = await browse(admin).expect(200);
      expect(stable.body.enabledChannels).toEqual(['Stable']);
      expect(stable.body.entries[0]).toMatchObject({ registrySlug: OFFICIAL });
      expect(stable.body.entries[0].releases).toEqual([
        { ...release, newest: true },
        { ...beta, enabled: false, newest: false },
      ]);

      await patchChannels(admin, [PluginReleaseChannel.Stable, PluginReleaseChannel.Beta]).expect(200);

      const both = await browse(admin).expect(200);
      expect(both.body.enabledChannels).toEqual(['Stable', 'Beta']);
      expect(both.body.entries[0].releases).toEqual([
        { ...release, newest: false },
        { ...beta, enabled: true, newest: true },
      ]);
    } finally {
      await db.client.systemSetting.update({
        where: { id: settingsId },
        data: { pluginReleaseChannels: releaseChannels },
      });
    }
  });

  it('lists an entry with nothing on an enabled channel, with the releases it has (#1101)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();
    registry.serve(indexOf([entryFor(artifact, { beta: {} })]));

    const { body } = await browse(admin).expect(200);

    expect(body.entries[0]).toMatchObject({
      slug: artifact.slug,
      releases: [{ channel: 'Beta', enabled: false, newest: false }],
    });
  });

  it("installing from an entry records the registry and checks the entry's checksum (#1097)", async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();
    registry.serveArtifact(`/artifacts/${artifact.slug}.tgz`, artifact.bytes);
    registry.serve(indexOf([entryFor(artifact)]));

    const posted = await request(baseUrl)
      .post(ARTIFACTS_PATH)
      .set(admin.headers)
      .send({ registry: { registrySlug: OFFICIAL, slug: artifact.slug, version: artifact.version } })
      .expect(200);

    expect(posted.body.artifact).toMatchObject({
      sha256: artifact.sha256,
      slug: artifact.slug,
      registrySlug: OFFICIAL,
      url: `${registry.url}/artifacts/${artifact.slug}.tgz`,
    });
    expect(await db.client.pluginArtifact.findUniqueOrThrow({ where: { sha256: artifact.sha256 } })).toMatchObject({
      registrySlug: OFFICIAL,
    });

    await install(admin, { sha256: artifact.sha256 }).expect(201);

    const read = await request(baseUrl).get(`/api/plugins/${artifact.slug}`).set(admin.headers).expect(200);
    expect(read.body.plugin.provenance).toEqual({
      sha256: artifact.sha256,
      url: `${registry.url}/artifacts/${artifact.slug}.tgz`,
      registrySlug: OFFICIAL,
    });
  });

  it("an entry whose checksum is not the artifact's is refused, and no artifact is kept (#1097)", async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();
    registry.serveArtifact(`/artifacts/${artifact.slug}.tgz`, artifact.bytes);
    registry.serve(indexOf([entryFor(artifact, { stable: { sha256: 'c'.repeat(64) } })]));

    const refused = await request(baseUrl)
      .post(ARTIFACTS_PATH)
      .set(admin.headers)
      .send({ registry: { registrySlug: OFFICIAL, slug: artifact.slug, version: artifact.version } })
      .expect(422);

    expectErrorEnvelope(refused, { status: 422, code: 'PLUGIN_ARTIFACT_CHECKSUM_MISMATCH' });
    expect(refused.body).toMatchObject({ expectedSha256: 'c'.repeat(64), actualSha256: artifact.sha256 });
    expect(await db.client.pluginArtifact.count({ where: { slug: artifact.slug } })).toBe(0);
  });

  it("a sha256 sent beside an entry that differs from the entry's is refused before anything is downloaded (#1097)", async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();
    // Not served: a download would be a 404, which would read as upstream-status.
    registry.serve(indexOf([entryFor(artifact)]));

    const refused = await request(baseUrl)
      .post(ARTIFACTS_PATH)
      .set(admin.headers)
      .send({
        registry: { registrySlug: OFFICIAL, slug: artifact.slug, version: artifact.version },
        sha256: SHA,
      })
      .expect(422);

    expectErrorEnvelope(refused, { status: 422, code: 'PLUGIN_REGISTRY_ENTRY_CHECKSUM_MISMATCH' });
    expect(refused.body).toMatchObject({ sentSha256: SHA, listedSha256: artifact.sha256 });
    expect(refused.body).not.toHaveProperty('actualSha256');
    expect(await db.client.pluginArtifact.count({ where: { slug: artifact.slug } })).toBe(0);
  });

  it("an artifact whose manifest is not the entry's is refused, and no artifact is kept (#1097)", async () => {
    const admin = await actors.admin();
    const other = await buildArtifact();
    const listed = await buildArtifact();
    // The entry lists `listed.slug`, but its link serves `other`'s bytes, with their checksum.
    registry.serveArtifact(`/artifacts/${listed.slug}.tgz`, other.bytes);
    registry.serve(indexOf([entryFor(listed, { stable: { sha256: other.sha256 } })]));

    const refused = await request(baseUrl)
      .post(ARTIFACTS_PATH)
      .set(admin.headers)
      .send({ registry: { registrySlug: OFFICIAL, slug: listed.slug, version: listed.version } })
      .expect(422);

    expectErrorEnvelope(refused, { status: 422, code: 'PLUGIN_REGISTRY_RELEASE_MISMATCH' });
    expect(refused.body).toMatchObject({
      registrySlug: OFFICIAL,
      field: 'slug',
      listed: listed.slug,
      actual: other.slug,
    });
    expect(await db.client.pluginArtifact.count()).toBe(0);
  });

  it('a version not on an enabled channel is refused, naming the one that is offered (#1097)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();
    registry.serve(indexOf([entryFor(artifact, { stable: {}, beta: { version: '9.9.9-beta.1' } })]));

    const refused = await request(baseUrl)
      .post(ARTIFACTS_PATH)
      .set(admin.headers)
      .send({ registry: { registrySlug: OFFICIAL, slug: artifact.slug, version: '9.9.9-beta.1' } })
      .expect(409);

    expectErrorEnvelope(refused, { status: 409, code: 'PLUGIN_REGISTRY_RELEASE_NOT_OFFERED' });
    expect(refused.body).toMatchObject({ offeredVersion: artifact.version, version: '9.9.9-beta.1' });
  });

  it('a registry that answers 503 fails with a stable code, and installing by upload still works (#1097)', async () => {
    const admin = await actors.admin();
    const artifact = await buildArtifact();
    registry.failNext(503);

    const refused = await browse(admin).expect(502);

    expectErrorEnvelope(refused, { status: 502, code: 'PLUGIN_REGISTRY_UNREACHABLE' });
    expect(refused.body).toMatchObject({ registrySlug: OFFICIAL, reason: 'upstream-status', upstreamStatus: 503 });
    expect(refused.body.message).toMatch(/link or a file/);

    await upload(admin, artifact).expect(200);
    await install(admin, { sha256: artifact.sha256 }).expect(201);

    const { body } = await listSources(admin).expect(200);
    expect(sourceRow(body)).toMatchObject({ lastFetchError: 'PLUGIN_REGISTRY_UNREACHABLE:upstream-status' });
  });

  it('an unknown registry is not found, and nothing is fetched (#1097)', async () => {
    const before = registry.requestCount;

    const refused = await browse(await actors.admin(), 'nope').expect(404);

    expectErrorEnvelope(refused, { status: 404, code: 'PLUGIN_REGISTRY_SOURCE_NOT_FOUND' });
    expect(registry.requestCount).toBe(before);
  });

  it('a member who is not a server admin cannot browse or install from an entry (#1097)', async () => {
    const user = await actors.user();
    const artifact = await buildArtifact();
    registry.serveArtifact(`/artifacts/${artifact.slug}.tgz`, artifact.bytes);
    registry.serve(indexOf([entryFor(artifact)]));

    await browse(user).expect(403);
    await listSources(user).expect(403);
    await request(baseUrl)
      .post(ARTIFACTS_PATH)
      .set(user.headers)
      .send({ registry: { registrySlug: OFFICIAL, slug: artifact.slug, version: artifact.version } })
      .expect(403);
    expect(await db.client.pluginArtifact.count({ where: { slug: artifact.slug } })).toBe(0);
  });
});
