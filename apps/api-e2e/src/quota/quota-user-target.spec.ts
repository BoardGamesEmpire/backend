import { QuotaScope } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { createId } from '@paralleldrive/cuid2';
import request from 'supertest';
import { accountRemover, fire } from '../support/account-deletion-race';
import { requireBaseUrl } from '../support/e2e-env';
import { expectBackendsQueuedBehind, expectLockWaiter, withBarrier } from '../support/lock-barrier';
import { readShippedSource } from '../support/shipped-sql';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

const STORAGE = 'storage_bytes';

/** Generous for the reason `household-write-tombstone.spec.ts` gives: a cold request clears several guards first. */
const REQUEST_REACHES_LOCK_MS = 20_000;

/** Under the 5s budget of the quota write's own transaction, which a longer wait would outlive. */
const SECOND_REACHES_LOCK_MS = 4_000;

/**
 * A quota set for a user names one who exists, and stops existing with them
 * (#1919). Its `scope_id` holds several kinds of id, so no foreign key ties it
 * to the user. That a removal takes them along is `user-removal.spec.ts`'s.
 */
describe('a quota set for a user (#1919)', () => {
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

  const setQuota = (actor: SessionActor, userId: string, limit: string) =>
    request(baseUrl).patch(`/api/quotas/${QuotaScope.User}/${userId}/${STORAGE}`).set(actor.headers).send({ limit });

  const quotasOf = (scopeId: string) => db.client.quota.count({ where: { scopeId } });

  it('is refused with 403 for a user who does not exist, and nothing is saved', async () => {
    const admin = await actors.admin();
    const nobody = createId();

    await setQuota(admin, nobody, '5').expect(403);

    expect(await quotasOf(nobody)).toBe(0);
  });

  // A household's owner may set its members' quotas, so the route lets them in.
  // Whatever they send, a user's quota is refused the same way for an id that
  // names someone and one that names nobody.
  it.each([
    ['no limit', {}],
    ['a limit', { limit: '5' }],
  ])("tells a household's owner nothing about who exists, with %s", async (_label, body) => {
    const [owner, target] = [await actors.user(), await actors.user()];
    await request(baseUrl).post('/api/households').set(owner.headers).send({ name: 'Owned' }).expect(201);
    const send = (userId: string) =>
      request(baseUrl).patch(`/api/quotas/${QuotaScope.User}/${userId}/${STORAGE}`).set(owner.headers).send(body);

    const [existing, unknown] = [await send(target.user.id), await send(createId())];

    expect(existing.status).toBe(403);
    expect(unknown.status).toBe(403);
    expect(existing.body.message).toBe(unknown.body.message);
    expect(existing.body.code).toBe(unknown.body.code);
    expect(await quotasOf(target.user.id)).toBe(0);
  });

  it("tells a household's owner nothing about which other households exist", async () => {
    const [owner, stranger] = [await actors.user(), await actors.user()];
    await request(baseUrl).post('/api/households').set(owner.headers).send({ name: 'Owned' }).expect(201);
    await request(baseUrl).post('/api/households').set(stranger.headers).send({ name: 'Theirs' }).expect(201);
    const theirs = await db.client.household.findFirstOrThrow({ where: { name: 'Theirs' }, select: { id: true } });
    const send = (householdId: string) =>
      request(baseUrl)
        .patch(`/api/quotas/${QuotaScope.Household}/${householdId}/household_member_count`)
        .set(owner.headers)
        .send({});

    const [existing, unknown] = [await send(theirs.id), await send(createId())];

    expect(existing.status).toBe(403);
    expect(unknown.status).toBe(403);
    expect(existing.body.message).toBe(unknown.body.message);
  });

  it('waits for the deletion of the user it is for, then is refused with 403', async () => {
    const [admin, target] = [await actors.admin(), await actors.user()];

    const response = await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query('DELETE FROM users WHERE id = $1', [target.user.id]);
      const write = fire(() => setQuota(admin, target.user.id, '5'));
      await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: 'the quota set for a user being deleted',
        timeoutMs: REQUEST_REACHES_LOCK_MS,
        exclude: [barrier.waiter.pid, barrier.observer.pid],
        settledEarly: write.settledEarly,
      });
      await holder.commit();

      return write.settled;
    });

    expect(response.status).toBe(403);
    expect(await quotasOf(target.user.id)).toBe(0);
  });

  // The admin created the quota, and another changed it since. Setting it again
  // records the admin, so it needs their user row; deleting them holds that row
  // and reaches the quota. The write is queued on the quota first: were the
  // deletion ahead of it there, it would finish and nothing could deadlock.
  it('does not deadlock with the deletion of the admin setting it', async () => {
    const remove = await accountRemover(baseUrl, actors);
    const [admin, other, target] = [await actors.admin(), await actors.admin(), await actors.user()];
    await setQuota(admin, target.user.id, '5').expect(200);
    await setQuota(other, target.user.id, '6').expect(200);

    const [written, removal] = await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query('SELECT id FROM quotas WHERE scope_id = $1 FOR UPDATE', [target.user.id]);
      const write = fire(() => setQuota(admin, target.user.id, '7'));
      await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: 'the quota write',
        timeoutMs: REQUEST_REACHES_LOCK_MS,
        exclude: [barrier.waiter.pid, barrier.observer.pid],
        settledEarly: write.settledEarly,
      });
      const deletion = fire(() => remove(admin.user.id));
      await expectBackendsQueuedBehind(barrier, {
        heldBy: holder.pid,
        count: 2,
        description: "the quota write and its admin's deletion",
        timeoutMs: SECOND_REACHES_LOCK_MS,
      });
      await holder.commit();

      return Promise.all([write.settled, deletion.settled]);
    });

    expect([written.status, removal.status]).toEqual([200, 200]);
    expect(await db.client.quota.findFirstOrThrow({ where: { scopeId: target.user.id } })).toMatchObject({
      limit: 7n,
      createdById: null,
      updatedById: null,
    });
  });

  it('is deleted by the migration only when its user does not exist', async () => {
    const [user, household] = [await actors.user(), createId()];
    const nobody = createId();
    await db.client.quota.createMany({
      data: [
        { scope: QuotaScope.User, scopeId: user.user.id, resource: STORAGE, limit: 5n },
        { scope: QuotaScope.User, scopeId: '*', resource: STORAGE, limit: 5n },
        { scope: QuotaScope.User, scopeId: nobody, resource: STORAGE, limit: 5n },
        { scope: QuotaScope.Household, scopeId: household, resource: STORAGE, limit: 5n },
      ],
    });

    await db.client.$executeRawUnsafe(
      readShippedSource('prisma/migrations/20261228120000_drop_quotas_without_user/migration.sql'),
    );

    const left = await db.client.quota.findMany({ select: { scopeId: true } });
    expect(left.map(({ scopeId }) => scopeId).sort()).toEqual(['*', household, user.user.id].sort());
  });
});
