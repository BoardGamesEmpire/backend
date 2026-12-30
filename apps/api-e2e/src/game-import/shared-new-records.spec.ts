import type { DatabaseService } from '@bge/database';
import { PersonUpsertService } from '@bge/game-import';
import { LanguageLinkService } from '@bge/language';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * Two imports that meet at one new artist, designer, publisher or language,
 * against Postgres (#1576).
 *
 * Each import looks the record up and then writes it, so those that start
 * together all find nothing. Which write the database refuses is its answer and
 * not a mock's, so this runs the worker's own services on the harness database.
 */
describe('imports that share a new record', () => {
  const GATEWAY = 'gateway-1';
  const ROUNDS = 20;

  let db: TestDatabase;
  let persons: PersonUpsertService;
  let languages: LanguageLinkService;

  beforeAll(() => {
    db = createTestDatabase();
    persons = new PersonUpsertService(db.client as unknown as DatabaseService);
    languages = new LanguageLinkService(db.client as unknown as DatabaseService);
  });

  afterAll(async () => {
    await db.close();
  });

  const thrice = <T>(call: () => Promise<T>) => Promise.all([call(), call(), call()]);

  it('stores one artist, and answers every import with it', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const artist = { externalId: `artist-${round}`, name: `Artist ${round}` };

      const ids = await thrice(() => persons.upsertArtist(artist, GATEWAY));

      expect(new Set(ids).size).toBe(1);
      // An artist's name is not unique, so nothing would refuse a second row.
      expect(await db.client.artist.count({ where: { name: artist.name } })).toBe(1);
    }
  });

  it('stores one designer, and answers every import with it', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const designer = { externalId: `designer-${round}`, name: `Designer ${round}` };

      const ids = await thrice(() => persons.upsertDesigner(designer, GATEWAY));

      expect(new Set(ids).size).toBe(1);
    }
  });

  it('stores one publisher, and answers every import with it', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const publisher = { externalId: `publisher-${round}`, name: `Publisher ${round}` };

      const ids = await thrice(() => persons.upsertPublisher(publisher, GATEWAY));

      expect(new Set(ids).size).toBe(1);
    }
  });

  it('links a known designer to a second DataGateway, when imports from it meet', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const designer = { externalId: `known-${round}`, name: `Known ${round}` };
      const known = await persons.upsertDesigner(designer, GATEWAY);

      const ids = await thrice(() => persons.upsertDesigner(designer, 'gateway-2'));

      expect(ids).toEqual([known, known, known]);
    }
  });

  // The languages are seeded, and no sweep between tests empties them, so this
  // adds one the seed lacks and removes only that one.
  it('adds one new language and tag, and answers every import with the tag', async () => {
    const added = { iso6393: 'gsw' };
    expect(await db.client.language.count({ where: added })).toBe(0);

    for (let round = 0; round < ROUNDS; round += 1) {
      const ids = await thrice(() => languages.resolveLanguageData(GATEWAY, { ietfTag: added.iso6393 }));

      expect(ids).toEqual([expect.any(String), ids[0], ids[0]]);
      await db.client.languageGatewayLink.deleteMany({});
      await db.client.language.deleteMany({ where: added });
    }
  });

  it('records a language name it cannot place once', async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const name = `Nothing ${round}`;

      const ids = await thrice(() => languages.resolveLanguageData(GATEWAY, { name }));

      expect(ids).toEqual([null, null, null]);
      expect(await db.client.languageGatewayLink.count({ where: { value: name } })).toBe(1);
    }
  });
});
