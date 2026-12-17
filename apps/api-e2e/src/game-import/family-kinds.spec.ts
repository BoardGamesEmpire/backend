import type { DatabaseService } from '@bge/database';
import { FamilyType } from '@bge/database';
import { VocabularyLinkService } from '@bge/vocabulary';
import { randomUUID } from 'node:crypto';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * A family's identity is its slug and its kind, against Postgres (#1395).
 *
 * The unit specs of `VocabularyLinkService` mock Prisma, so they can only pin
 * what a query asks. What only a database shows is that the migration's unique
 * index is `(slug, family_type)`, and that the similar-name lookup's raw SQL
 * runs: the enum is really named `family_types`, the column is `family_type`
 * and the table is `families`, unaliased.
 *
 * DB-only: the real service over the harness database, as an import resolves a
 * family. Nothing here goes through the api.
 */
describe('family kinds against Postgres', () => {
  let db: TestDatabase;
  let vocabulary: VocabularyLinkService;
  let gatewayId: string;

  beforeAll(() => {
    db = createTestDatabase();
    vocabulary = new VocabularyLinkService(db.client as unknown as DatabaseService);
  });

  beforeEach(() => {
    gatewayId = `gw-${randomUUID()}`;
  });

  afterAll(async () => {
    await db.close();
  });

  const resolve = (externalId: string, name: string, kind: FamilyType) =>
    vocabulary.resolveForImport('family', gatewayId, { externalId, name, kind });

  const kindsOf = async (ids: readonly (string | null)[]) =>
    (await db.client.family.findMany({ where: { id: { in: ids.filter((id) => id !== null) } } }))
      .map((family) => family.familyType)
      .sort();

  it('matches a similar name to a family of the same kind, and not to one of another kind', async () => {
    // Different slugs ("rebellion", "rebelion"), a trigram similarity of 0.9.
    const universe = await resolve('franchise:1', 'Star Wars Rebellion Universe', FamilyType.Universe);
    const similarUniverse = await resolve('franchise:2', 'Star Wars Rebelion Universe', FamilyType.Universe);
    const similarSeries = await resolve('collection:2', 'Star Wars Rebelion Universe', FamilyType.Series);

    expect(similarUniverse).toBe(universe);
    expect(similarSeries).not.toBe(universe);
    expect(await kindsOf([universe, similarSeries])).toEqual([FamilyType.Series, FamilyType.Universe]);
  });

  it('gives a universe and a series of one name two records', async () => {
    // "Warhammer 40,000" and "Warhammer 40.000" slug the same.
    const universe = await resolve('franchise:3', 'Warhammer 40,000', FamilyType.Universe);
    const sameUniverse = await resolve('franchise:4', 'Warhammer 40.000', FamilyType.Universe);
    const series = await resolve('collection:3', 'Warhammer 40.000', FamilyType.Series);

    expect(sameUniverse).toBe(universe);
    expect(series).not.toBe(universe);
  });

  // IGDB numbers its two family resources separately, so its external ids
  // carry the resource: 7 is two families (#1395).
  it('makes a universe and a series of one external number two families, each with its own link', async () => {
    const [universe, series] = await Promise.all([
      resolve('franchise:7', 'Catan', FamilyType.Universe),
      resolve('collection:7', 'Catan', FamilyType.Series),
    ]);

    expect(universe).not.toBe(series);

    const links = await db.client.familyGatewayLink.findMany({ where: { gatewayId } });
    expect(links.map((link) => [link.externalId, link.familyId]).sort()).toEqual(
      [
        ['franchise:7', universe],
        ['collection:7', series],
      ].sort(),
    );
  });

  it('refuses a second family of one slug and kind, and takes the same slug in the other kind', async () => {
    const slug = `unique-${randomUUID()}`;
    const family = (familyType: FamilyType) => db.client.family.create({ data: { name: slug, slug, familyType } });

    await family(FamilyType.Series);

    await expect(family(FamilyType.Series)).rejects.toMatchObject({ code: 'P2002' });
    await expect(family(FamilyType.Universe)).resolves.toMatchObject({ familyType: FamilyType.Universe });
  });
});
