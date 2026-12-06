import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { listStoresWireSchema } from './store-wire';

/**
 * The store list on the wire (#933): open to anyone, signed in or not, like
 * the language list. Every read here carries no cookie and no API key.
 *
 * The between-test reset re-seeds the stores (#933), so each test starts with
 * exactly the nine the server ships.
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

  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  const listStores = async (query: Record<string, string> = {}) =>
    listStoresWireSchema.parse((await request(baseUrl).get(PATH).query(query).expect(200)).body).stores;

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
});
