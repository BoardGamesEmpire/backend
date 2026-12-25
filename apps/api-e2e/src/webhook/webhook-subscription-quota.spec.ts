import { QuotaScope, ResourceType, WebhookSubscriptionStatus } from '@bge/database';
import type { Actors, AuthenticatedActor, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { WebhookEventType } from '@bge/webhooks';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectAdvisoryWaiter, expectBackendsQueuedBehind, withBarrier } from '../support/lock-barrier';
import { bindTemplate, readShippedSql, readShippedValue } from '../support/shipped-sql';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { subscriptionEnvelope } from './webhook-wire';

const RESOURCE = 'webhook_subscription_count';
const SUBSCRIPTIONS_PATH = '/api/webhooks/subscriptions';

/** Never contacted: the API runs no consumer, so nothing here is delivered. */
const RECEIVER_URL = 'https://receiver.e2e.invalid/bge';

/**
 * How many webhook subscriptions a user may have on (#1253): a quota resource
 * counting, at `User` scope, the subscriptions a user created that are neither
 * deleted nor off. Past a hard quota a create, or a reactivation of one that
 * is off, answers 402. No row means no quota.
 *
 * Each test gives its own user a quota of their own. A default quota would
 * limit every other suite's subscribers as well.
 */
describe('webhook subscription quota (#1253)', () => {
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

  /** Ownership transfers of a household the owner reads, which any owner may subscribe to. */
  const createSubscription = (actor: AuthenticatedActor, householdId: string) =>
    request(baseUrl)
      .post(SUBSCRIPTIONS_PATH)
      .set(actor.headers)
      .send({
        url: RECEIVER_URL,
        resourceType: ResourceType.Household,
        resourceId: householdId,
        eventTypes: [WebhookEventType.HouseholdOwnershipTransferred],
      });

  const subscribe = async (actor: AuthenticatedActor, householdId: string): Promise<string> =>
    subscriptionEnvelope(await createSubscription(actor, householdId).expect(201), `POST ${SUBSCRIPTIONS_PATH}`).id;

  /** A hard quota of `limit` live webhook subscriptions for one user. */
  const setQuota = (userId: string, limit: number) =>
    db.client.quota.create({
      data: { scope: QuotaScope.User, scopeId: userId, resource: RESOURCE, limit: BigInt(limit) },
    });

  const liveOf = (owner: SessionActor) =>
    db.client.webhookSubscription.findMany({
      where: { createdById: owner.user.id, deletedAt: null },
      select: { id: true, status: true },
    });

  const ownedHousehold = async () => {
    const owner = await actors.user();
    const { household } = await actors.householdWithMembers({ owner });

    return { owner, householdId: household.id };
  };

  it('refuses a user past their quota with 402, naming it, and leaves the first subscription alone', async () => {
    const { owner, householdId } = await ownedHousehold();
    await setQuota(owner.user.id, 1);

    const first = await subscribe(owner, householdId);
    const refused = await createSubscription(owner, householdId).expect(402);

    expect(refused.body).toMatchObject({
      resource: RESOURCE,
      scope: QuotaScope.User,
      limit: '1',
      currentUsage: '1',
      attemptedAmount: '1',
    });
    expect(await liveOf(owner)).toEqual([{ id: first, status: WebhookSubscriptionStatus.Active }]);
  });

  it('frees a place when a subscription is deleted', async () => {
    const { owner, householdId } = await ownedHousehold();
    await setQuota(owner.user.id, 1);

    const first = await subscribe(owner, householdId);
    // Full before the delete, so the 201 after it is the place the delete freed.
    await createSubscription(owner, householdId).expect(402);
    await request(baseUrl).delete(`${SUBSCRIPTIONS_PATH}/${first}`).set(owner.headers).expect(200);

    await subscribe(owner, householdId);
  });

  it('frees a place when a subscription is disabled, and refuses to turn it back on once the place is taken', async () => {
    const { owner, householdId } = await ownedHousehold();
    await setQuota(owner.user.id, 1);

    const first = await subscribe(owner, householdId);
    await createSubscription(owner, householdId).expect(402);
    await request(baseUrl).post(`${SUBSCRIPTIONS_PATH}/${first}/disable`).set(owner.headers).expect(201);

    const second = await subscribe(owner, householdId);
    const refused = await request(baseUrl)
      .post(`${SUBSCRIPTIONS_PATH}/${first}/reactivate`)
      .set(owner.headers)
      .expect(402);

    expect(refused.body).toMatchObject({ resource: RESOURCE, limit: '1', currentUsage: '1', attemptedAmount: '1' });
    expect(await liveOf(owner)).toEqual(
      expect.arrayContaining([
        { id: first, status: WebhookSubscriptionStatus.Disabled },
        { id: second, status: WebhookSubscriptionStatus.Active },
      ]),
    );
  });

  it('turns a disabled subscription back on while its place is free', async () => {
    const { owner, householdId } = await ownedHousehold();
    await setQuota(owner.user.id, 1);

    const first = await subscribe(owner, householdId);
    await request(baseUrl).post(`${SUBSCRIPTIONS_PATH}/${first}/disable`).set(owner.headers).expect(201);
    await request(baseUrl).post(`${SUBSCRIPTIONS_PATH}/${first}/reactivate`).set(owner.headers).expect(201);

    expect(await liveOf(owner)).toEqual([{ id: first, status: WebhookSubscriptionStatus.Active }]);
  });

  /**
   * A reactivation of a webhook subscription that is on, disabled while the
   * reactivation is in flight (#1967). Until then the reactivation decided from
   * its first read that it took no place, and took no lock, so a disable could
   * free the place, a create take it, and the reactivation turn the webhook
   * subscription back on uncounted.
   *
   * A disable takes no quota lock, so the barrier holds the quota's lock to
   * pin the order: the reactivation queues on it, the disable commits, and the
   * create queues behind the reactivation. Every waiting request is inside a
   * Prisma interactive transaction on the default 5s budget, so the barrier
   * lets go as soon as both are seen queued.
   */
  describe('a reactivation racing a disable and a create (#1967)', () => {
    const QUOTA_SERVICE = 'libs/common/quota/src/lib/quota.service.ts';

    const lockStatement = readShippedSql(QUOTA_SERVICE, ['key'], { matching: /pg_advisory_xact_lock/ });

    const keyFormat = readShippedValue(QUOTA_SERVICE, ['resource', 'scope', 'scopeId'], {
      after: 'private advisoryLockKey',
    });

    /** `QuotaService.advisoryLockKey`'s digest for a user's quota, which `quota-advisory-lock.spec.ts` pins. */
    const quotaKey = (scopeId: string): string =>
      createHash('sha1')
        .update(bindTemplate(keyFormat, [RESOURCE, QuotaScope.User, scopeId]))
        .digest()
        .readBigInt64BE(0)
        .toString();

    /** Fires a request that is expected to block, as `webhook-subscription-delete-race.spec.ts` does. */
    const fire = (pending: request.Test) => {
      let outcome: string | undefined;
      const settled = pending.then(
        (response) => {
          outcome = `HTTP ${response.status}`;

          return response;
        },
        (error: unknown) => {
          outcome = `it failed: ${error instanceof Error ? error.message : String(error)}`;
          throw error;
        },
      );

      settled.catch(() => undefined);

      return { settled, settledEarly: () => outcome };
    };

    it('ends with no more webhook subscriptions on than the quota allows', async () => {
      const { owner, householdId } = await ownedHousehold();
      await setQuota(owner.user.id, 1);
      const first = await subscribe(owner, householdId);

      const [reactivated, created] = await withBarrier(async (barrier) => {
        const { holder } = barrier;

        await holder.begin();
        await holder.query(lockStatement.text, [quotaKey(owner.user.id)]);

        const reactivating = fire(
          request(baseUrl).post(`${SUBSCRIPTIONS_PATH}/${first}/reactivate`).set(owner.headers),
        );

        await expectAdvisoryWaiter(barrier, {
          heldBy: holder.pid,
          description: 'the reactivation of a webhook subscription that is on',
          // Its checks run before its transaction opens, so a cold run may
          // take its time reaching the lock without spending the budget.
          timeoutMs: 20_000,
          exclude: [barrier.waiter.pid, barrier.observer.pid],
          settledEarly: reactivating.settledEarly,
        });

        await request(baseUrl).post(`${SUBSCRIPTIONS_PATH}/${first}/disable`).set(owner.headers).expect(201);
        const creating = fire(createSubscription(owner, householdId));

        await expectBackendsQueuedBehind(barrier, {
          heldBy: holder.pid,
          count: 2,
          description: 'the reactivation, and the create behind it',
        });

        await holder.rollback();

        return [await reactivating.settled, await creating.settled] as const;
      });

      // Whichever takes the lock first takes the place the disable freed.
      expect([reactivated.status, created.status].sort((left, right) => left - right)).toEqual([201, 402]);
      expect((await liveOf(owner)).filter(({ status }) => status === WebhookSubscriptionStatus.Active)).toHaveLength(1);
    });
  });

  it('limits nobody without a quota', async () => {
    const { owner, householdId } = await ownedHousehold();

    for (let made = 0; made < 3; made++) {
      await subscribe(owner, householdId);
    }

    expect(await liveOf(owner)).toHaveLength(3);
  });
});
