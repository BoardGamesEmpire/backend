import { ResourceType } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { StoreWire } from './store-wire';
import { listStoresWireSchema, storeResponseWireSchema } from './store-wire';

/**
 * Stores on the wire (#933). The list is open to anyone, signed in or not,
 * like the language list, and every read here carries no cookie and no API
 * key. A server admin adds, renames, retires and brings back a store, and
 * nobody else may; each of those writes is audited.
 *
 * The between-test reset re-seeds the stores (#933), so each test starts with
 * exactly the nine the server ships, and store ids change from test to test:
 * a test finds a seeded store by its key.
 */
describe('stores (#933)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const PATH = '/api/stores';

  const SEEDED_NAMES_A_TO_Z = [
    'App Store',
    'Epic Games Store',
    'GOG',
    'Google Play',
    'itch.io',
    'Nintendo eShop',
    'PlayStation Store',
    'Steam',
    'Xbox Store',
  ];

  /** The audit listener writes after the response; generous for a loaded CI runner. */
  const AUDIT_ROW_LANDS_MS = 5_000;

  /** The fields a store's audit snapshot carries: what a reader sees, never the key or who added it. */
  const SNAPSHOT_FIELDS = ['clientRequestId', 'id', 'name', 'retiredAt', 'siteUrl'];

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const listStores = async (query: Record<string, string> = {}) =>
    listStoresWireSchema.parse((await request(baseUrl).get(PATH).query(query).expect(200)).body).stores;

  /** A seeded store's id, found by its key: ids change with every reset. */
  const seededId = async (key: string): Promise<string> =>
    (await db.client.store.findUniqueOrThrow({ where: { key }, select: { id: true } })).id;

  /** The four writes, each as the actor whose headers are given (none for no session). */
  const writes = (headers: Record<string, string>) => ({
    add: (body: object) => request(baseUrl).post(PATH).set(headers).send(body),
    edit: (id: string, body: object) => request(baseUrl).patch(`${PATH}/${id}`).set(headers).send(body),
    retire: (id: string) => request(baseUrl).post(`${PATH}/${id}/retirement`).set(headers),
    bringBack: (id: string) => request(baseUrl).delete(`${PATH}/${id}/retirement`).set(headers),
  });

  /** A write's answer, parsed strictly: a key, or any other field, fails it. */
  const storeOf = (response: { body: unknown }): StoreWire => storeResponseWireSchema.parse(response.body).store;

  /** A store's audit entries, oldest first, once there is one for each of `events`. */
  const auditEntriesOnceThereAre = (subjectId: string, events: string[]) =>
    pollUntil(
      async () => {
        const entries = await db.client.auditLog.findMany({
          where: { subject: ResourceType.Store, subjectId },
          orderBy: { occurredAt: 'asc' },
        });

        return events.every((event) => entries.some((entry) => entry.event === event)) ? entries : undefined;
      },
      { description: `the ${events.join(', ')} audit entries for store ${subjectId}`, timeoutMs: AUDIT_ROW_LANDS_MS },
    );

  /** The fields an audit entry's snapshot carries. */
  const snapshotFields = (snapshot: unknown): string[] => Object.keys(snapshot ?? {}).sort();

  it('lists the seeded stores to an anonymous reader (#933)', async () => {
    const stores = await listStores();

    expect(stores.map(({ name }) => name)).toEqual(SEEDED_NAMES_A_TO_Z);
    expect(stores.every(({ retiredAt, siteUrl }) => retiredAt === null && siteUrl !== null)).toBe(true);
  });

  it('includes a retired store only with includeRetired=true (#933)', async () => {
    const retired = await db.client.store.update({
      where: { key: 'gog' },
      data: { retiredAt: new Date('2026-12-05T12:00:00.000Z') },
    });

    const leftOut = await listStores();
    const explicitlyOff = await listStores({ includeRetired: 'false' });
    const included = await listStores({ includeRetired: 'true' });

    expect(leftOut.map(({ name }) => name)).toEqual(SEEDED_NAMES_A_TO_Z.filter((name) => name !== 'GOG'));
    expect(explicitlyOff).toEqual(leftOut);
    expect(included.map(({ name }) => name)).toEqual(SEEDED_NAMES_A_TO_Z);
    expect(included.find(({ id }) => id === retired.id)?.retiredAt).toBe('2026-12-05T12:00:00.000Z');
  });

  it('refuses an unknown query parameter (#933)', async () => {
    await request(baseUrl).get(PATH).query({ includeArchived: 'true' }).expect(400);
  });

  it('a server admin adds, renames, retires and brings back a store, and each write is audited (#933)', async () => {
    const admin = await actors.admin();
    const as = writes(admin.headers);

    // The name is trimmed; an added store has no key; only the seed gives keys.
    const add = { name: '  Humble Store ', siteUrl: 'https://www.humblebundle.com/store', clientRequestId: 'add-1' };
    const added = storeOf(await as.add(add).expect(201));
    expect(added).toEqual({
      clientRequestId: 'add-1',
      id: expect.any(String),
      name: 'Humble Store',
      retiredAt: null,
      siteUrl: 'https://www.humblebundle.com/store',
    });
    await expect(
      db.client.store.findUniqueOrThrow({ where: { id: added.id }, select: { key: true } }),
    ).resolves.toEqual({ key: null });

    // The add sent again, its answer lost, answers the store it made, whatever
    // the repeat's body says, and is not audited again (ADR 0002).
    expect(storeOf(await as.add({ ...add, name: 'Humble' }).expect(201))).toEqual(added);

    const renamed = storeOf(await as.edit(added.id, { name: 'Humble Bundle', siteUrl: null }).expect(200));
    expect(renamed).toEqual({ ...added, name: 'Humble Bundle', siteUrl: null });

    // Sending the values it already has changes nothing, and is not audited.
    expect(storeOf(await as.edit(added.id, { name: 'Humble Bundle' }).expect(200))).toEqual(renamed);

    // Bringing back a store that isn't retired changes nothing, and is not
    // audited. It is sent before the last real write, so the poll below,
    // which waits for that write's entry, would see a wrongly written extra
    // `store.restored` too.
    expect(storeOf(await as.bringBack(added.id).expect(200))).toEqual(renamed);

    const retired = storeOf(await as.retire(added.id).expect(200));
    expect(retired.retiredAt).toEqual(expect.any(String));
    expect((await listStores()).map(({ id }) => id)).not.toContain(added.id);

    // A retry answers the store as it stands, keeps the first time, and is not audited.
    expect(storeOf(await as.retire(added.id).expect(200))).toEqual(retired);

    const broughtBack = storeOf(await as.bringBack(added.id).expect(200));
    expect(broughtBack).toEqual(renamed);
    expect((await listStores()).map(({ id }) => id)).toContain(added.id);

    const entries = await auditEntriesOnceThereAre(added.id, [
      'store.created',
      'store.updated',
      'store.retired',
      'store.restored',
    ]);
    const byAdmin = { actorUserId: admin.user.id, subject: ResourceType.Store, subjectId: added.id };

    // One entry per change: the repeated add, the edit and the bring-back
    // that changed nothing, and the retried retirement, add none.
    expect(entries).toEqual([
      expect.objectContaining({
        ...byAdmin,
        action: 'create',
        event: 'store.created',
        payload: { before: null, after: { ...added } },
      }),
      expect.objectContaining({
        ...byAdmin,
        action: 'update',
        event: 'store.updated',
        payload: { before: { ...added }, after: { ...renamed } },
      }),
      expect.objectContaining({
        ...byAdmin,
        action: 'update',
        event: 'store.retired',
        payload: { before: { ...renamed }, after: { ...retired } },
      }),
      expect.objectContaining({
        ...byAdmin,
        action: 'update',
        event: 'store.restored',
        payload: { before: { ...retired }, after: { ...renamed } },
      }),
    ]);
  });

  // A key is scoped to the server admin who sent it, so another's add under
  // the same key is an add of its own, refused for the name (ADR 0002).
  it('a client request id replays only its own sender’s add (#933)', async () => {
    const admin = await actors.admin();
    const owner = await actors.owner();
    const body = { name: 'Humble Store', clientRequestId: 'add-1' };

    const added = storeOf(await writes(admin.headers).add(body).expect(201));
    const renamed = storeOf(await writes(admin.headers).edit(added.id, { name: 'Humble' }).expect(200));

    // Renamed since: the retry answers the store as it now stands.
    expect(storeOf(await writes(admin.headers).add(body).expect(201))).toEqual(renamed);
    expectErrorEnvelope(await writes(owner.headers).add({ ...body, name: 'humble' }), {
      status: 409,
      code: 'STORE_NAME_TAKEN',
    });
  });

  // "Café" can arrive with "é" as one character or as "e" and a combining
  // accent; both read the same, so they are one name (#933).
  it('treats a name written with a combining accent as the same name (#933)', async () => {
    const as = writes((await actors.admin()).headers);

    expect(storeOf(await as.add({ name: 'Cafe\u0301 Games' }).expect(201)).name).toBe('Caf\u00e9 Games');
    expectErrorEnvelope(await as.add({ name: 'CAF\u00c9 GAMES' }), { status: 409, code: 'STORE_NAME_TAKEN' });
  });

  // The Owner holds `create:store` through `manage:all`, not through the
  // grants server admins hold, so this proves that path too (#933).
  it('the Owner may add a store (#933)', async () => {
    const owner = await actors.owner();

    const added = storeOf(await writes(owner.headers).add({ name: 'Humble Store' }).expect(201));

    expect(added).toEqual({
      clientRequestId: null,
      id: expect.any(String),
      name: 'Humble Store',
      retiredAt: null,
      siteUrl: null,
    });
    expect((await listStores()).map(({ id }) => id)).toContain(added.id);
  });

  // A store is retired, never deleted, so there is no delete route: the
  // request answers 404 even for a server admin, and the store stays (#933).
  it('has no route that deletes a store: DELETE /stores/:id answers 404 for a server admin (#933)', async () => {
    const admin = await actors.admin();
    const steamId = await seededId('steam');

    await request(baseUrl).delete(`${PATH}/${steamId}`).set(admin.headers).expect(404);

    await expect(db.client.store.findUnique({ where: { id: steamId } })).resolves.toMatchObject({
      key: 'steam',
      name: 'Steam',
      retiredAt: null,
    });
    expect((await listStores()).map(({ name }) => name)).toEqual(SEEDED_NAMES_A_TO_Z);
  });

  // A unique index on lower(name) keeps names apart; Prisma can't model it,
  // so its violation must still be read as a coded 409, never a 500 (#933).
  it("refuses a name that differs from a store's only in case, on add and on rename (#933)", async () => {
    const admin = await actors.admin();
    const as = writes(admin.headers);
    const gogId = await seededId('gog');

    expectErrorEnvelope(await as.add({ name: 'steam' }), { status: 409, code: 'STORE_NAME_TAKEN' });
    expectErrorEnvelope(await as.add({ name: '  STEAM ' }), { status: 409, code: 'STORE_NAME_TAKEN' });
    expectErrorEnvelope(await as.edit(gogId, { name: 'STEAM' }), { status: 409, code: 'STORE_NAME_TAKEN' });

    expect((await listStores()).map(({ name }) => name)).toEqual(SEEDED_NAMES_A_TO_Z);

    // A store may take its own name in other capitals.
    expect(storeOf(await as.edit(gogId, { name: 'gog' }).expect(200)).name).toBe('gog');
  });

  it('answers STORE_NOT_FOUND for an id that never was a store, and refuses an empty edit (#933)', async () => {
    const as = writes((await actors.admin()).headers);

    expectErrorEnvelope(await as.edit('no-such-store', { name: 'Anything' }), {
      status: 404,
      code: 'STORE_NOT_FOUND',
    });
    expectErrorEnvelope(await as.retire('no-such-store'), { status: 404, code: 'STORE_NOT_FOUND' });
    expectErrorEnvelope(await as.bringBack('no-such-store'), { status: 404, code: 'STORE_NOT_FOUND' });
    expectErrorEnvelope(await as.edit(await seededId('steam'), {}), { status: 400, code: 'NOTHING_TO_UPDATE' });
  });

  it('a user without the grant gets 403 on every write (#933)', async () => {
    const [user, moderator] = await Promise.all([actors.user(), actors.moderator()]);
    const steamId = await seededId('steam');
    const attempts = (headers: Record<string, string>) => {
      const as = writes(headers);

      return [
        as.add({ name: 'Humble Store' }),
        as.edit(steamId, { name: 'Valve' }),
        as.retire(steamId),
        as.bringBack(steamId),
      ];
    };

    // With no session, the global auth guard refuses the write before the
    // route's own guard asks for the permission.
    for (const response of await Promise.all(attempts({}))) {
      expectErrorEnvelope(response, { status: 401, code: 'UNAUTHORIZED' });
    }

    // A plain user holds no store grant, and neither does a Moderator, who is
    // staff but not a server admin.
    for (const actor of [user, moderator]) {
      for (const response of await Promise.all(attempts(actor.headers))) {
        expect(response.status).toBe(403);
      }
    }

    expect(await listStores({ includeRetired: 'true' })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: steamId, name: 'Steam', retiredAt: null })]),
    );
    await expect(db.client.store.count()).resolves.toBe(SEEDED_NAMES_A_TO_Z.length);
    await expect(db.client.auditLog.count({ where: { subject: ResourceType.Store } })).resolves.toBe(0);
  });

  // The strict wire schema fails on a key, so each answer here proves its
  // absence; the audit snapshots, which the audit log serves, leave it out too.
  it('a key never appears on the wire (#933)', async () => {
    const admin = await actors.admin();
    const as = writes(admin.headers);
    const steamId = await seededId('steam');

    storeOf(await as.edit(steamId, { siteUrl: 'https://store.steampowered.com/about/' }).expect(200));
    storeOf(await as.retire(steamId).expect(200));
    listStoresWireSchema.parse((await request(baseUrl).get(PATH).query({ includeRetired: 'true' }).expect(200)).body);
    storeOf(await as.bringBack(steamId).expect(200));

    const entries = await auditEntriesOnceThereAre(steamId, ['store.updated', 'store.retired', 'store.restored']);
    for (const { payload } of entries) {
      const { before, after } = payload as { after: unknown; before: unknown };

      expect(snapshotFields(before)).toEqual(SNAPSHOT_FIELDS);
      expect(snapshotFields(after)).toEqual(SNAPSHOT_FIELDS);
    }
  });
});
