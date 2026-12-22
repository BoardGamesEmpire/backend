import { ResourceType } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import request from 'supertest';
import { restoreShippedCatalog } from '../permission-catalog/shipped-catalog';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * Home layouts on the wire (#1830): a user's own home layout, which only they
 * read and change, and the default home layout, which every signed-in user
 * reads and only a holder of `manage:default_home_layout` changes. Every write
 * names the version it was made from, and changes to the default are audited.
 *
 * The between-test sweep empties both tables, so each test starts with no
 * layout and no default. Versions come from one sequence the sweep doesn't
 * reset, so the tests compare versions with each other, never with a number.
 */
describe('home layouts (#1830)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const OWN = '/api/users/me/home-layout';
  const DEFAULT = '/api/home-layout/default';

  /** The audit listener writes after the response; generous for a loaded CI runner. */
  const AUDIT_ROW_LANDS_MS = 5_000;

  const STATS = [{ hidden: false, id: 'core.stats' }];
  const STATS_HIDDEN = [{ hidden: true, id: 'core.stats' }];

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const putOwn = (headers: Record<string, string>, body: object) => request(baseUrl).put(OWN).set(headers).send(body);

  /** The default's audit entries, once one for `event` has been written. */
  const auditEntriesOnceOneIs = (event: string) =>
    pollUntil(
      async () => {
        const entries = await db.client.auditLog.findMany({
          orderBy: { occurredAt: 'asc' },
          where: { subject: ResourceType.DefaultHomeLayout },
        });

        return entries.some((entry) => entry.event === event) ? entries : undefined;
      },
      { description: `the ${event} audit entry for the default home layout`, timeoutMs: AUDIT_ROW_LANDS_MS },
    );

  it('answers a user with no layout and no default with nulls (#1830)', async () => {
    const user = await actors.user();

    const response = await request(baseUrl).get(OWN).set(user.headers).expect(200);

    expect(response.body).toEqual({ default: null, layout: null });
  });

  it("saves a user's layout, answers a repeat with it unchanged, and shows it to them alone (#1830)", async () => {
    const [user, other] = await Promise.all([actors.user(), actors.user()]);

    const first = await putOwn(user.headers, { baseVersion: null, entries: STATS }).expect(200);

    expect(first.body).toEqual({
      layout: { entries: STATS, updatedAt: expect.stringMatching(/Z$/), version: expect.any(Number) },
    });

    // The same save again, as a retry would send it: no conflict, no new version.
    const repeat = await putOwn(user.headers, { baseVersion: null, entries: STATS }).expect(200);
    expect(repeat.body.layout.version).toBe(first.body.layout.version);

    const read = await request(baseUrl).get(OWN).set(user.headers).expect(200);
    expect(read.body).toEqual({ default: null, layout: first.body.layout });

    const othersRead = await request(baseUrl).get(OWN).set(other.headers).expect(200);
    expect(othersRead.body.layout).toBeNull();
  });

  it('refuses a save made from a stale version, with the layout as it stands (#1830)', async () => {
    const user = await actors.user();
    const first = await putOwn(user.headers, { baseVersion: null, entries: STATS }).expect(200);
    const { version } = first.body.layout;
    const second = await putOwn(user.headers, { baseVersion: version, entries: STATS_HIDDEN }).expect(200);
    expect(second.body.layout.version).toBeGreaterThan(version);

    const stale = await putOwn(user.headers, { baseVersion: version, entries: [{ hidden: false, id: 'core.other' }] });

    expectErrorEnvelope(stale, { status: 409, code: 'HOME_LAYOUT_CHANGED' });
    expect(stale.body.current).toMatchObject({ entries: STATS_HIDDEN, version: second.body.layout.version });
  });

  // A layout saved again after a removal never takes a version it had before,
  // so a device's queued write from before the removal is refused rather than
  // landing on a layout it never saw (#1830).
  it('refuses a write and a removal made from a version read before the layout was removed (#1830)', async () => {
    const user = await actors.user();
    const first = await putOwn(user.headers, { baseVersion: null, entries: STATS }).expect(200);
    const { version } = first.body.layout;
    await request(baseUrl).delete(OWN).query({ baseVersion: version }).set(user.headers).expect(204);
    const again = await putOwn(user.headers, { baseVersion: null, entries: STATS_HIDDEN }).expect(200);
    expect(again.body.layout.version).not.toBe(version);

    const stale = await putOwn(user.headers, { baseVersion: version, entries: [{ hidden: false, id: 'core.other' }] });
    expectErrorEnvelope(stale, { status: 409, code: 'HOME_LAYOUT_CHANGED' });
    expect(stale.body.current).toMatchObject({ entries: STATS_HIDDEN, version: again.body.layout.version });

    const staleRemoval = await request(baseUrl).delete(OWN).query({ baseVersion: version }).set(user.headers);
    expectErrorEnvelope(staleRemoval, { status: 409, code: 'HOME_LAYOUT_CHANGED' });
    await expect(db.client.userHomeLayout.count({ where: { userId: user.user.id } })).resolves.toBe(1);
  });

  it('goes back to the default on a removal, and answers a second removal as done (#1830)', async () => {
    const user = await actors.user();
    const saved = await putOwn(user.headers, { baseVersion: null, entries: STATS }).expect(200);
    const { version } = saved.body.layout;

    await request(baseUrl).delete(OWN).query({ baseVersion: version }).set(user.headers).expect(204);

    const read = await request(baseUrl).get(OWN).set(user.headers).expect(200);
    expect(read.body.layout).toBeNull();

    await request(baseUrl).delete(OWN).query({ baseVersion: version }).set(user.headers).expect(204);
  });

  // The global pipe converts values to their declared types; a layout's
  // entries must reach their checks as sent (#1830).
  it('refuses hidden sent as the text "false" rather than reading it as true (#1830)', async () => {
    const user = await actors.user();

    const response = await putOwn(user.headers, {
      baseVersion: null,
      entries: [{ hidden: 'false', id: 'core.stats' }],
    });

    expectErrorEnvelope(response, { status: 400, code: 'HOME_LAYOUT_INVALID_ENTRY' });
    await expect(db.client.userHomeLayout.count({ where: { userId: user.user.id } })).resolves.toBe(0);
  });

  it('compares settings by value, so keys in another order are the same layout (#1830)', async () => {
    const user = await actors.user();
    const first = await putOwn(user.headers, {
      baseVersion: null,
      entries: [{ hidden: false, id: 'core.stats', settings: { b: 1, a: 2 } }],
    }).expect(200);

    const again = await putOwn(user.headers, {
      baseVersion: null,
      entries: [{ hidden: false, id: 'core.stats', settings: { a: 2, b: 1 } }],
    }).expect(200);

    expect(again.body.layout.version).toBe(first.body.layout.version);
    expect(again.body.layout.entries[0].settings).toEqual({ a: 2, b: 1 });
  });

  // Sent as raw text: JSON.stringify can write neither -0 nor 1e400. The
  // database keeps -0 as 0, so a retried save of -0 must still match, and
  // 1e400 parses to Infinity, which can't be stored as sent (#1830).
  it('keeps a retried save of -0 from conflicting with itself, and refuses 1e400 (#1830)', async () => {
    const user = await actors.user();
    const raw = (n: string) =>
      request(baseUrl)
        .put(OWN)
        .set(user.headers)
        .set('Content-Type', 'application/json')
        .send(`{"baseVersion":null,"entries":[{"id":"core.stats","hidden":false,"settings":{"n":${n}}}]}`);

    const first = await raw('-0').expect(200);
    const retried = await raw('-0').expect(200);

    expect(retried.body.layout).toMatchObject({
      entries: [{ settings: { n: 0 } }],
      version: first.body.layout.version,
    });

    const huge = await raw('1e400');

    expectErrorEnvelope(huge, { status: 400, code: 'HOME_LAYOUT_INVALID_ENTRY' });
  });

  it('lets a server admin design the default, which every user then reads, and audits each change (#1830)', async () => {
    const [admin, user] = await Promise.all([actors.admin(), actors.user()]);

    await request(baseUrl).put(DEFAULT).set(user.headers).send({ baseVersion: null, entries: STATS }).expect(403);
    await request(baseUrl).delete(DEFAULT).query({ baseVersion: 1 }).set(user.headers).expect(403);
    await expect(db.client.defaultHomeLayout.count()).resolves.toBe(0);

    const saved = await request(baseUrl)
      .put(DEFAULT)
      .set(admin.headers)
      .send({ baseVersion: null, entries: STATS })
      .expect(200);
    const { version } = saved.body.default;
    expect(saved.body.default).toMatchObject({ entries: STATS, version: expect.any(Number) });

    await expect(request(baseUrl).get(DEFAULT).set(user.headers).expect(200)).resolves.toMatchObject({
      body: { default: { entries: STATS, version } },
    });
    await expect(request(baseUrl).get(OWN).set(user.headers).expect(200)).resolves.toMatchObject({
      body: { default: { entries: STATS, version }, layout: null },
    });

    const replaced = await auditEntriesOnceOneIs('default_home_layout.replaced');
    expect(replaced).toHaveLength(1);

    await request(baseUrl).delete(DEFAULT).query({ baseVersion: version }).set(admin.headers).expect(204);
    await expect(request(baseUrl).get(DEFAULT).set(user.headers).expect(200)).resolves.toMatchObject({
      body: { default: null },
    });

    const all = await auditEntriesOnceOneIs('default_home_layout.removed');
    expect(all.map((entry) => entry.event)).toEqual(['default_home_layout.replaced', 'default_home_layout.removed']);
  });

  // An anonymous user can't hold a layout of their own, so the default is the
  // only one their home page can have (#1830).
  it('lets an anonymous user read the default, but not change it or hold a layout of their own (#1830)', async () => {
    const [admin, anonymousUser] = await Promise.all([actors.admin(), actors.anonymous()]);
    const saved = await request(baseUrl)
      .put(DEFAULT)
      .set(admin.headers)
      .send({ baseVersion: null, entries: STATS })
      .expect(200);

    const read = await request(baseUrl).get(DEFAULT).set(anonymousUser.headers).expect(200);
    expect(read.body).toEqual({ default: saved.body.default });

    const { version } = saved.body.default;
    await request(baseUrl)
      .put(DEFAULT)
      .set(anonymousUser.headers)
      .send({ baseVersion: version, entries: STATS_HIDDEN })
      .expect(403);
    await request(baseUrl).delete(DEFAULT).query({ baseVersion: version }).set(anonymousUser.headers).expect(403);
    await request(baseUrl).get(OWN).set(anonymousUser.headers).expect(403);
    await putOwn(anonymousUser.headers, { baseVersion: null, entries: STATS }).expect(403);
  });

  // The Owner can narrow a shipped permission. The permission catalog outlives
  // the between-test sweep, so it is handed back after each case.
  describe('a permission narrowed past the stored layout (#1830)', () => {
    afterEach(async () => {
      await restoreShippedCatalog(db.client);
    });

    it.each(['read:home_layout:own', 'delete:home_layout:own'])(
      'refuses a removal it could not make, rather than answering as done, with %s narrowed (#1830)',
      async (slug) => {
        const [owner, user] = await Promise.all([actors.owner(), actors.user()]);
        const saved = await putOwn(user.headers, { baseVersion: null, entries: STATS }).expect(200);
        const { version } = saved.body.layout;

        await request(baseUrl)
          .patch(`/api/permission-catalog/permissions/${slug}`)
          .set(owner.headers)
          .send({ conditions: { userId: '{{ user.id }}', version: { lt: 0 } } })
          .expect(200);

        await request(baseUrl).delete(OWN).query({ baseVersion: version }).set(user.headers).expect(403);
        await expect(db.client.userHomeLayout.count({ where: { userId: user.user.id } })).resolves.toBe(1);
      },
    );
  });

  it('refuses the default to someone who is not signed in (#1830)', async () => {
    expectErrorEnvelope(await request(baseUrl).get(DEFAULT), { status: 401, code: 'UNAUTHORIZED' });
  });

  it("removes a user's layout with the user (#1830)", async () => {
    const user = await actors.user();
    await putOwn(user.headers, { baseVersion: null, entries: STATS }).expect(200);
    await expect(db.client.userHomeLayout.count({ where: { userId: user.user.id } })).resolves.toBe(1);

    await db.client.user.delete({ where: { id: user.user.id } });

    await expect(db.client.userHomeLayout.count({ where: { userId: user.user.id } })).resolves.toBe(0);
  });
});
