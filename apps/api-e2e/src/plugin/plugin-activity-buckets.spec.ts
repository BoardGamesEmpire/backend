import type { Plugin } from '@bge/database';
import { PluginGrantScope, PluginScope } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeActivityPlugin, outcomeOf } from './plugin-activity-fixtures';

/** SQLSTATE `check_violation`: Postgres refused the row on a CHECK constraint. */
const SQLSTATE_CHECK_VIOLATION = '23514';

/**
 * One bucket row as a spec arranges it; the counter and bucket take fixed
 * values. Each insert gets a label of its own, so no two rows share a primary
 * key, and a refusal can only be a CHECK's.
 */
interface ArrangedBucket {
  readonly householdId?: string | null;
  readonly pluginId: string;
  readonly scopeId?: string;
  readonly scopeType: PluginGrantScope;
  readonly userId?: string | null;
}

/**
 * What the plugin activity table guarantees on its own, in Postgres (#67).
 *
 * A bucket names its consent unit twice (why: the model's doc in
 * `plugin-activity-bucket.prisma`). The hand-written CHECKs that keep the two
 * in step are held here, and so is the rows' life: a deleted user takes their
 * buckets along, an uninstalled plugin keeps its history, and an uninstall
 * with `purgeData` deletes it.
 *
 * Rows are written with raw inserts, as the recorder's store does, so the
 * database answers and nothing in front of it.
 */
describe('plugin activity buckets (#67)', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const arrangePlugin = (): Promise<Plugin> => arrangeActivityPlugin(db);

  const insertBucket = (bucket: ArrangedBucket): Promise<number> => db.client.$executeRaw`
    INSERT INTO plugin_activity_buckets (
      plugin_id, scope_type, scope_id, household_id, user_id,
      counter, label, resolution, bucket_start, count
    )
    VALUES (
      ${bucket.pluginId}, ${bucket.scopeType}::"PluginGrantScope", ${bucket.scopeId ?? ''},
      ${bucket.householdId ?? null}, ${bucket.userId ?? null},
      'OutboundCall'::"PluginActivityCounter", ${`${randomUUID()}.example.com`}, 'Minute'::"PluginActivityResolution",
      date_trunc('minute', now()), 1
    )
  `;

  const bucketCount = (pluginId: string): Promise<number> =>
    db.client.pluginActivityBucket.count({ where: { pluginId } });

  it('refuses a Server row with a scope id (#67)', async () => {
    const plugin = await arrangePlugin();

    // The control: the Server unit's row carries the empty-string sentinel.
    await expect(outcomeOf(insertBucket({ pluginId: plugin.id, scopeType: PluginGrantScope.Server }))).resolves.toBe(
      'accepted',
    );

    await expect(
      outcomeOf(insertBucket({ pluginId: plugin.id, scopeType: PluginGrantScope.Server, scopeId: randomUUID() })),
    ).resolves.toBe(SQLSTATE_CHECK_VIOLATION);
  });

  it('refuses a Household row whose household_id differs from scope_id (#67)', async () => {
    const owner = await actors.user();
    const { household } = await actors.householdWithMembers({ owner, name: 'Plugin activity buckets' });
    const plugin = await arrangePlugin();

    // The control: the household is both the scope id and the key.
    await expect(
      outcomeOf(
        insertBucket({
          pluginId: plugin.id,
          scopeType: PluginGrantScope.Household,
          scopeId: household.id,
          householdId: household.id,
        }),
      ),
    ).resolves.toBe('accepted');

    await expect(
      outcomeOf(
        insertBucket({
          pluginId: plugin.id,
          scopeType: PluginGrantScope.Household,
          scopeId: randomUUID(),
          householdId: household.id,
        }),
      ),
    ).resolves.toBe(SQLSTATE_CHECK_VIOLATION);

    // No key at all: `household_id = scope_id` alone is NULL here, which a
    // CHECK lets through, so the constraint must say IS NOT NULL (#67).
    await expect(
      outcomeOf(insertBucket({ pluginId: plugin.id, scopeType: PluginGrantScope.Household, scopeId: household.id })),
    ).resolves.toBe(SQLSTATE_CHECK_VIOLATION);
  });

  it('refuses a User row with no user_id (#67)', async () => {
    const { user } = await actors.user();
    const plugin = await arrangePlugin();

    // The control: the user is both the scope id and the key.
    await expect(
      outcomeOf(
        insertBucket({ pluginId: plugin.id, scopeType: PluginGrantScope.User, scopeId: user.id, userId: user.id }),
      ),
    ).resolves.toBe('accepted');

    await expect(
      outcomeOf(insertBucket({ pluginId: plugin.id, scopeType: PluginGrantScope.User, scopeId: user.id })),
    ).resolves.toBe(SQLSTATE_CHECK_VIOLATION);
  });

  it('refuses a User row whose user_id differs from scope_id (#67)', async () => {
    const [{ user }, { user: other }] = await Promise.all([actors.user(), actors.user()]);
    const plugin = await arrangePlugin();

    // The control: the user is both the scope id and the key.
    await expect(
      outcomeOf(
        insertBucket({ pluginId: plugin.id, scopeType: PluginGrantScope.User, scopeId: user.id, userId: user.id }),
      ),
    ).resolves.toBe('accepted');

    // Another real user as the key, so the foreign key holds and only the CHECK can refuse.
    await expect(
      outcomeOf(
        insertBucket({ pluginId: plugin.id, scopeType: PluginGrantScope.User, scopeId: user.id, userId: other.id }),
      ),
    ).resolves.toBe(SQLSTATE_CHECK_VIOLATION);
  });

  it('refuses a Household row with a user_id, and a User row with a household_id (#67)', async () => {
    const owner = await actors.user();
    const { household } = await actors.householdWithMembers({ owner, name: 'Plugin activity buckets' });
    const plugin = await arrangePlugin();
    const householdRow = {
      pluginId: plugin.id,
      scopeType: PluginGrantScope.Household,
      scopeId: household.id,
      householdId: household.id,
    };
    const userRow = {
      pluginId: plugin.id,
      scopeType: PluginGrantScope.User,
      scopeId: owner.user.id,
      userId: owner.user.id,
    };

    // The controls: each row carries its own unit's key and no other.
    await expect(outcomeOf(insertBucket(householdRow))).resolves.toBe('accepted');
    await expect(outcomeOf(insertBucket(userRow))).resolves.toBe('accepted');

    await expect(outcomeOf(insertBucket({ ...householdRow, userId: owner.user.id }))).resolves.toBe(
      SQLSTATE_CHECK_VIOLATION,
    );
    await expect(outcomeOf(insertBucket({ ...userRow, householdId: household.id }))).resolves.toBe(
      SQLSTATE_CHECK_VIOLATION,
    );
  });

  it("deletes a user's buckets with the user (#67)", async () => {
    const { user } = await actors.user();
    const plugin = await arrangePlugin();
    await insertBucket({ pluginId: plugin.id, scopeType: PluginGrantScope.User, scopeId: user.id, userId: user.id });
    expect(await bucketCount(plugin.id)).toBe(1);

    await db.client.$executeRaw`DELETE FROM users WHERE id = ${user.id}`;

    expect(await bucketCount(plugin.id)).toBe(0);
  });

  /**
   * Uninstalls a plugin holding one bucket through the API, as a server admin
   * does, and resolves to the plugin. The row carries a real plugin manifest,
   * under the plugin manifest's own slug, as the lifecycle routes read it.
   */
  const uninstallWithOneBucket = async (purgeData: boolean): Promise<Plugin> => {
    const admin = await actors.admin();
    const manifest = buildPluginManifest();
    const plugin = await arrangeActivityPlugin(db, {
      slug: manifest.slug,
      version: manifest.version,
      scope: PluginScope.Server,
      manifestJson: manifest as never,
    });
    await insertBucket({ pluginId: plugin.id, scopeType: PluginGrantScope.Server });
    expect(await bucketCount(plugin.id)).toBe(1);

    await request(baseUrl)
      .post(`/api/plugins/${plugin.slug}/uninstall`)
      .set(admin.headers)
      .send({ purgeData })
      .expect(200);

    return plugin;
  };

  it('keeps the buckets of a plugin uninstalled without purgeData (#67)', async () => {
    const plugin = await uninstallWithOneBucket(false);

    await expect(db.client.plugin.findUniqueOrThrow({ where: { id: plugin.id } })).resolves.toMatchObject({
      uninstalledAt: expect.any(Date),
    });
    expect(await bucketCount(plugin.id)).toBe(1);
  });

  it('deletes the buckets of a plugin uninstalled with purgeData (#67)', async () => {
    const plugin = await uninstallWithOneBucket(true);

    expect(await bucketCount(plugin.id)).toBe(0);
  });
});
