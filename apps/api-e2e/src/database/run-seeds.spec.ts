import type { ReconcilePlan } from '@bge/database';
import { CATALOG_MANIFEST, reconcileCatalog, SystemRole } from '@bge/database';
import { runSeeds, SEEDED_STORES, SEEDERS } from '@bge/database/seeds';
import type { Logger } from '@nestjs/common';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * `runSeeds` against a real database (#236). The reference seeds run first,
 * in `SEEDERS` order, and the catalog reconcile runs last as its own phase:
 * it carries the invalidation port the boot caller passes and its result is
 * the report's, so the boot summary can say what the reconcile wrote.
 *
 * DB-only, on the harness database, which is already migrated and seeded. The
 * between-test sweep preserves the catalog tables, so a spec that removes a
 * grant puts it back by reconciling the shipped manifest.
 */

const silent = { log: () => undefined, warn: () => undefined };

/** `runSeeds` wants a Nest `Logger`; every level is recorded as one line. */
function recordingLogger(): Logger & { readonly lines: string[] } {
  const lines: string[] = [];
  const push = (message: unknown) => void lines.push(String(message));
  return { lines, log: push, debug: push, warn: push, error: push, verbose: push, fatal: push } as unknown as Logger & {
    readonly lines: string[];
  };
}

describe('runSeeds against Postgres', () => {
  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterEach(async () => {
    await reconcileCatalog(db.client, CATALOG_MANIFEST, { logger: silent });
  });

  afterAll(async () => {
    await db.close();
  });

  it('runs the reference seeds in order, then the catalog reconcile, and reports both', async () => {
    const logger = recordingLogger();

    const report = await runSeeds(db.client, logger);

    expect(report.seeds).toEqual(SEEDERS.map((seed) => seed.name));
    expect(report.seeds).not.toContainEqual(expect.stringMatching(/reconcile|permission/i));
    expect(report.reconcile.mutations).toBe(0);

    const lastSeedDone = Math.max(
      ...SEEDERS.map((seed) => logger.lines.findIndex((line) => line.includes(`${seed.name} completed`))),
    );
    // The reconcile's own opening line, not the summary that announces it up front.
    const reconcileStarted = logger.lines.findIndex((line) => /Reconciling the permission catalog/.test(line));
    expect(lastSeedDone).toBeGreaterThanOrEqual(0);
    expect(reconcileStarted).toBeGreaterThan(lastSeedDone);
  });

  it('hands the reconcile the invalidation port: called once with the plan when it wrote, never when it did not', async () => {
    const calls: ReconcilePlan[] = [];
    const invalidate = async (plan: ReconcilePlan): Promise<void> => void calls.push(plan);

    const converged = await runSeeds(db.client, recordingLogger(), { invalidate });
    expect(converged.reconcile.invalidated).toBe(false);
    expect(calls).toEqual([]);

    await db.client.rolePermission.deleteMany({
      where: { role: { name: SystemRole.User }, permission: { slug: 'read:game' } },
    });
    const restored = await runSeeds(db.client, recordingLogger(), { invalidate });

    expect(restored.reconcile.mutations).toBe(1);
    expect(restored.reconcile.invalidated).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.rolePermissions.create).toEqual([{ roleName: 'User', permissionSlug: 'read:game' }]);
  });

  it("keeps a server admin's rename, address change and retirement of a seeded store across a re-seed (#933)", async () => {
    const retiredAt = new Date('2026-12-01T00:00:00.000Z');
    await db.client.store.update({
      where: { key: 'steam' },
      data: { name: 'Steam (PC)', siteUrl: 'https://store.steampowered.com/about/' },
    });
    await db.client.store.update({ where: { key: 'gog' }, data: { retiredAt } });

    await runSeeds(db.client, recordingLogger());

    const steam = await db.client.store.findUniqueOrThrow({ where: { key: 'steam' } });
    const gog = await db.client.store.findUniqueOrThrow({ where: { key: 'gog' } });
    expect(steam.name).toBe('Steam (PC)');
    expect(steam.siteUrl).toBe('https://store.steampowered.com/about/');
    expect(gog.retiredAt).toEqual(retiredAt);
    expect(await db.client.store.count({ where: { key: { not: null } } })).toBe(SEEDED_STORES.length);
  });

  // A sync finds its store by key (#936 looks up `steam`), so the key must
  // exist on every server; the store a server admin added under the seeded
  // name, ignoring case, is that store. It gets the key and nothing else.
  it('gives a seeded key to the store a server admin already added under its name, and keeps that store as it is (#933)', async () => {
    await db.client.store.update({ where: { key: 'steam' }, data: { key: null, name: 'Valve Store' } });
    const added = await db.client.store.create({
      data: { name: 'steam', siteUrl: 'https://steam.example/' },
    });
    const logger = recordingLogger();

    await runSeeds(db.client, logger);

    const keyed = await db.client.store.findUniqueOrThrow({ where: { key: 'steam' } });
    expect(keyed.id).toBe(added.id);
    expect(keyed.name).toBe('steam');
    expect(keyed.siteUrl).toBe('https://steam.example/');
    expect(keyed.retiredAt).toBeNull();
    // The raw write skips Prisma's @updatedAt, so the seed stamps it (#933).
    expect(keyed.updatedAt.getTime()).toBeGreaterThan(added.updatedAt.getTime());
    expect(await db.client.store.findFirstOrThrow({ where: { name: 'Valve Store' } })).toMatchObject({ key: null });
    expect(await db.client.store.count({ where: { key: { not: null } } })).toBe(SEEDED_STORES.length);
    expect(logger.lines.join('\n')).toMatch(/gave .*steam/i);
  });

  // A retired namesake is still that store, and its retirement is the server
  // admin's: it gets the key and stays retired, as a seeded store a server
  // admin retired does. A sync finding a retired store by key is a state it
  // meets either way (#933).
  it('gives a seeded key to a retired store under its name and leaves it retired (#933)', async () => {
    await db.client.store.update({ where: { key: 'steam' }, data: { key: null, name: 'Valve Store' } });
    const retiredAt = new Date('2026-12-01T00:00:00.000Z');
    const added = await db.client.store.create({ data: { name: 'Steam', retiredAt } });

    await runSeeds(db.client, recordingLogger());

    const keyed = await db.client.store.findUniqueOrThrow({ where: { key: 'steam' } });
    expect(keyed.id).toBe(added.id);
    expect(keyed.retiredAt).toEqual(retiredAt);
  });
});
