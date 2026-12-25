import { OFFICIAL_REGISTRY_SOURCE } from '@bge/database';
import { runSeeds } from '@bge/database/seeds';
import type { Logger } from '@nestjs/common';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * The official plugin registry's row against real Postgres (#1097): the boot
 * seed puts it there, a trigger keeps it from being deleted, and a re-seed
 * restores what an edit changed. DB-only, on the harness database, which is
 * already migrated and seeded; `plugin_registry_sources` is a preserved table,
 * so a spec that edits the row puts it back itself.
 */

const silent = { debug: () => undefined, error: () => undefined, log: () => undefined, warn: () => undefined };

describe('the official plugin registry source (#1097)', () => {
  let db: TestDatabase;

  const official = () =>
    db.client.pluginRegistrySource.findUniqueOrThrow({ where: { slug: OFFICIAL_REGISTRY_SOURCE.slug } });

  beforeAll(() => {
    db = createTestDatabase();
  });

  // The official row goes back first: a test that left it with official false
  // would otherwise have the delete below remove the seeded row from a
  // preserved table, since the trigger only guards a row that says it is
  // official.
  afterEach(async () => {
    const restored = {
      enabled: true,
      indexUrl: OFFICIAL_REGISTRY_SOURCE.indexUrl,
      lastFetchError: null,
      lastFetchedAt: null,
      name: OFFICIAL_REGISTRY_SOURCE.name,
      official: true,
      registrySchemaVersion: null,
      releaseChannels: [],
    };

    await db.client.pluginRegistrySource.upsert({
      where: { slug: OFFICIAL_REGISTRY_SOURCE.slug },
      create: { ...restored, slug: OFFICIAL_REGISTRY_SOURCE.slug },
      update: restored,
    });
    await db.client.pluginRegistrySource.deleteMany({ where: { slug: { not: OFFICIAL_REGISTRY_SOURCE.slug } } });
  });

  afterAll(async () => {
    await db.close();
  });

  it('every server has the official registry', async () => {
    const row = await official();

    expect(row).toMatchObject({
      indexUrl: OFFICIAL_REGISTRY_SOURCE.indexUrl,
      lastFetchError: null,
      lastFetchedAt: null,
      name: OFFICIAL_REGISTRY_SOURCE.name,
      official: true,
      registrySchemaVersion: null,
      slug: 'bge-official',
    });
    expect(await db.client.pluginRegistrySource.count()).toBe(1);
  });

  it('the official registry cannot be removed (#1097)', async () => {
    await expect(
      db.client.$executeRaw`DELETE FROM plugin_registry_sources WHERE slug = 'bge-official'`,
    ).rejects.toThrow(/The official registry cannot be removed/);

    expect(await official()).toMatchObject({ slug: 'bge-official', official: true });
  });

  // Prisma reports the trigger's constraint name, not its message, for a delete
  // it issues itself.
  it('refuses the delete through the client too, and when the row is not named by slug (#1097)', async () => {
    await expect(db.client.pluginRegistrySource.deleteMany({})).rejects.toThrow(
      /plugin_registry_sources_official_kept/,
    );

    expect(await official()).toMatchObject({ slug: 'bge-official' });
  });

  it('removes a registry source that is not the official one, which the trigger lets through (#1097)', async () => {
    await db.client.pluginRegistrySource.create({
      data: { indexUrl: 'https://registry.example/index.json', name: 'Another registry', slug: 'another' },
    });

    await db.client.$executeRaw`DELETE FROM plugin_registry_sources WHERE slug = 'another'`;

    expect(await db.client.pluginRegistrySource.count({ where: { slug: 'another' } })).toBe(0);
  });

  it('the seed restores a changed index URL, name and official flag, and keeps the fetch record (#1097)', async () => {
    const lastFetchedAt = new Date('2026-12-01T00:00:00.000Z');
    await db.client.pluginRegistrySource.update({
      where: { slug: OFFICIAL_REGISTRY_SOURCE.slug },
      data: {
        indexUrl: 'https://elsewhere.example/index.json',
        lastFetchedAt,
        name: 'Renamed',
        official: false,
        registrySchemaVersion: 1,
      },
    });

    await runSeeds(db.client, silent as unknown as Logger);

    expect(await official()).toMatchObject({
      indexUrl: OFFICIAL_REGISTRY_SOURCE.indexUrl,
      lastFetchedAt,
      name: OFFICIAL_REGISTRY_SOURCE.name,
      official: true,
      registrySchemaVersion: 1,
    });
  });

  it('the seed leaves the official registry switched off, on its own release channels (#1101)', async () => {
    await db.client.pluginRegistrySource.update({
      where: { slug: OFFICIAL_REGISTRY_SOURCE.slug },
      data: { enabled: false, releaseChannels: ['Beta'] },
    });

    await runSeeds(db.client, silent as unknown as Logger);

    expect(await official()).toMatchObject({ enabled: false, releaseChannels: ['Beta'] });
  });
});
