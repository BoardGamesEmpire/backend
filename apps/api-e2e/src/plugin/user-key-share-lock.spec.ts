import { randomUUID } from 'node:crypto';
import { expectBlocked, expectNotBlocked, withBarrier } from '../support/lock-barrier';
import { readShippedSql } from '../support/shipped-sql';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangePlugin } from './lock-fixtures';

/**
 * The user row's key share lock (#228): what a user's plugin settings write
 * and switch-on take first, so the user's account deletion can't deadlock
 * with them.
 *
 * Users are hard-deleted. The delete locks the `users` row, then cascades to
 * `user_plugins` and `plugin_secrets`. A user's settings write updates its
 * `user_plugins` row, then inserts a `plugin_secrets` row, whose foreign key
 * takes `FOR KEY SHARE` on the same `users` row: the opposite order. Run side
 * by side, each held a row the other waited on, and Postgres aborted one.
 * Taking the user row first, in the mode the foreign key takes anyway, makes
 * the deletion queue behind the write.
 *
 * The mode is the point twice over: it must conflict with the delete, and it
 * must not serialize anything else, so the guard and the controls run here
 * against a real database.
 */
describe('user key share lock (FOR KEY SHARE)', () => {
  /** The statement `lockUserKeyShare` ships, binding `${userId}`. */
  const keyShareLock = readShippedSql('libs/database/src/lib/utils/user-key-share-lock.ts', ['userId'], {
    matching: /FOR KEY SHARE/,
  });

  const DELETE_USER = 'DELETE FROM users WHERE id = $1';
  const UPDATE_UNIT = `UPDATE user_plugins SET config = '{"digestDay":"monday"}'::jsonb WHERE id = $1`;
  const INSERT_SECRET =
    'INSERT INTO plugin_secrets (plugin_id, scope_type, scope_id, user_id, name, ciphertext, updated_at) ' +
    "VALUES ($1, 'User', $2, $2, 'personalToken', 'iv:tag:ciphertext', now())";

  let db: TestDatabase;

  beforeAll(() => {
    db = createTestDatabase();
  });

  afterAll(async () => {
    await db.close();
  });

  /** A user switched on for a plugin: the unit a settings write updates. */
  const arrangeUserUnit = async (): Promise<{ pluginId: string; unitId: string; userId: string }> => {
    const handle = randomUUID();
    const { pluginId } = await arrangePlugin(db.client);
    const user = await db.client.user.create({
      data: { username: `user-key-lock-${handle}`, email: `user-key-lock-${handle}@example.test` },
      select: { id: true },
    });
    const unit = await db.client.userPlugin.create({
      data: { userId: user.id, pluginId, enabled: true, config: {} },
      select: { id: true },
    });

    return { pluginId, unitId: unit.id, userId: user.id };
  };

  it('executes against the real schema and matches the user', async () => {
    const { userId } = await arrangeUserUnit();

    await withBarrier(async ({ holder }) => {
      await expect(holder.query(keyShareLock.text, [userId])).resolves.toHaveLength(1);
    });
  });

  it("queues the user's deletion behind a settings write that took it first, and the write's secret insert goes through (#228)", async () => {
    const { pluginId, unitId, userId } = await arrangeUserUnit();

    await withBarrier(async (barrier) => {
      const { holder, waiter } = barrier;

      // The settings write, in the order it runs: the user row, then the
      // unit enablement.
      await holder.begin();
      await holder.query(keyShareLock.text, [userId]);
      await holder.query(UPDATE_UNIT, [unitId]);

      await waiter.begin();
      const deletion = waiter.issue(DELETE_USER, [userId], "the user's account deletion");
      await expectBlocked(barrier, deletion);

      // The insert whose foreign key closed the cycle: the write already
      // holds what it takes, so it doesn't wait on the queued deletion.
      await holder.query(INSERT_SECRET, [pluginId, userId]);
      await holder.commit();

      await expect(deletion.result()).resolves.toEqual([]);
      await waiter.commit();
    });

    // The deletion went through after the write and took its rows with it.
    expect(await db.client.userPlugin.count({ where: { id: unitId } })).toBe(0);
    expect(await db.client.pluginSecret.count({ where: { userId } })).toBe(0);
  });

  // The control: the same write without the lock, the order it ran in
  // before #228's review. Without this case the guard above could pass for a
  // write that never needed the lock.
  it('without it, the write and the deletion deadlock and Postgres aborts one of them (#228)', async () => {
    const { pluginId, unitId, userId } = await arrangeUserUnit();

    await withBarrier(async (barrier) => {
      const { holder, waiter } = barrier;

      await holder.begin();
      await holder.query(UPDATE_UNIT, [unitId]);

      // The deletion takes the user row, then waits on the unit enablement
      // the write holds.
      await waiter.begin();
      const deletion = waiter.issue(DELETE_USER, [userId], "the user's account deletion");
      await expectBlocked(barrier, deletion);

      // The write's secret insert then waits on the user row: a cycle.
      const insert = holder.issue(INSERT_SECRET, [pluginId, userId], "the write's secret insert");
      const outcomes = await Promise.allSettled([insert.result(), deletion.result()]);

      const failures = outcomes.flatMap((outcome) =>
        outcome.status === 'rejected' ? [(outcome.reason as { code?: string }).code] : [],
      );
      expect(failures).toEqual(['40P01']);
    });
  });

  it("does not block another writer for the same user, or an update to the user's non-key columns", async () => {
    const { userId } = await arrangeUserUnit();

    await withBarrier(async (barrier) => {
      const { holder, waiter } = barrier;

      await holder.begin();
      await holder.query(keyShareLock.text, [userId]);

      await waiter.begin();
      const second = waiter.issue(keyShareLock.text, [userId], "a second writer's key share lock");
      await expectNotBlocked(barrier, second);
      await expect(second.result()).resolves.toHaveLength(1);

      const touch = waiter.issue('UPDATE users SET updated_at = now() WHERE id = $1', [userId], 'a profile update');
      await expectNotBlocked(barrier, touch);
      await touch.result();

      await waiter.commit();
      await holder.commit();
    });
  });
});
