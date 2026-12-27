import { QuotaPeriod, QuotaScope } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { quotasEnvelope } from './quota-wire';

const INVITES = 'household_invite_count';

/**
 * An admin chooses how far back a rolling quota counts (#1934), and reads what
 * a quota can be set on (#1922), over the real routes. What the period then
 * limits is `household-invite-cap.spec.ts`'s.
 */
describe('quota periods and resources', () => {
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

  const setQuota = (
    actor: SessionActor,
    scope: QuotaScope,
    scopeId: string,
    resource: string,
    body: Record<string, unknown>,
  ) => request(baseUrl).patch(`/api/quotas/${scope}/${scopeId}/${resource}`).set(actor.headers).send(body);

  const stored = (scopeId: string, resource: string) =>
    db.client.quota.findFirst({ where: { scopeId, resource }, select: { limit: true, period: true } });

  it('sets a period, shows it on both lists, and keeps it when only the limit changes', async () => {
    const [admin, owner] = await Promise.all([actors.admin(), actors.user()]);
    const { household } = await actors.householdWithMembers({ owner });

    const set = await setQuota(admin, QuotaScope.Household, household.id, INVITES, {
      limit: '5',
      period: QuotaPeriod.Week,
    }).expect(200);
    await setQuota(admin, QuotaScope.User, owner.user.id, INVITES, {
      limit: '3',
      period: QuotaPeriod.ThirtyDays,
    }).expect(200);
    const patched = await setQuota(admin, QuotaScope.Household, household.id, INVITES, { limit: '9' }).expect(200);

    expect(set.body.quota).toMatchObject({ limit: '5', period: QuotaPeriod.Week });
    expect(patched.body.quota).toMatchObject({ limit: '9', period: QuotaPeriod.Week });

    const households = quotasEnvelope(
      await request(baseUrl).get(`/api/households/${household.id}/quotas`).set(owner.headers).expect(200),
      'GET /api/households/:householdId/quotas',
    );
    expect(households.quotas).toEqual([expect.objectContaining({ limit: '9', period: QuotaPeriod.Week })]);

    const users = quotasEnvelope(
      await request(baseUrl).get('/api/quotas').query({ scope: 'User' }).set(admin.headers).expect(200),
      'GET /api/quotas',
    );
    expect(users.quotas.find(({ scopeId }) => scopeId === owner.user.id)).toMatchObject({
      period: QuotaPeriod.ThirtyDays,
    });
  });

  it("gives a rolling quota set without a period its resource's default, and a total none", async () => {
    const [admin, user] = await Promise.all([actors.admin(), actors.user()]);

    const invites = await setQuota(admin, QuotaScope.User, user.user.id, INVITES, { limit: '5' }).expect(200);
    const storage = await setQuota(admin, QuotaScope.User, user.user.id, 'storage_bytes', { limit: '5' }).expect(200);

    expect(invites.body.quota.period).toBe(QuotaPeriod.Day);
    expect(storage.body.quota.period).toBeNull();
    expect(await stored(user.user.id, INVITES)).toEqual({ limit: 5n, period: QuotaPeriod.Day });
    expect(await stored(user.user.id, 'storage_bytes')).toEqual({ limit: 5n, period: null });
  });

  it('refuses a period on a total with a coded 400, and writes nothing', async () => {
    const [admin, user] = await Promise.all([actors.admin(), actors.user()]);

    const refused = await setQuota(admin, QuotaScope.User, user.user.id, 'storage_bytes', {
      limit: '5',
      period: QuotaPeriod.Week,
    }).expect(400);

    expect(refused.body).toMatchObject({
      code: 'QUOTA_PERIOD_NOT_APPLICABLE',
      resource: 'storage_bytes',
      message: "This quota is a total, so it doesn't take a period.",
    });
    expect(await stored(user.user.id, 'storage_bytes')).toBeNull();
  });

  it.each([[null], ['Month']])('refuses %p as a period with 400', async (period) => {
    const [admin, user] = await Promise.all([actors.admin(), actors.user()]);

    await setQuota(admin, QuotaScope.User, user.user.id, INVITES, { limit: '5', period }).expect(400);

    expect(await stored(user.user.id, INVITES)).toBeNull();
  });

  it('lists every quota resource to an admin, and refuses a user who may not read quotas (#1922)', async () => {
    const [admin, user] = await Promise.all([actors.admin(), actors.user()]);
    const resources = (actor: SessionActor) => request(baseUrl).get('/api/quotas/resources').set(actor.headers);

    const { body } = await resources(admin).expect(200);

    expect(body.resources.map(({ resource }: { resource: string }) => resource).sort()).toEqual([
      'collection_entry_count',
      'event_count',
      'event_invite_count',
      'household_count',
      'household_invite_count',
      'household_member_count',
      'plugin_install_count',
      'storage_bytes',
      'webhook_subscription_count',
    ]);
    expect(body.resources).toContainEqual({
      resource: INVITES,
      scopes: ['User', 'Household'],
      unit: 'Count',
      kind: 'Rolling',
      periods: ['Day', 'Week', 'ThirtyDays'],
      defaultPeriod: 'Day',
      enforced: true,
    });
    expect(body.resources).toContainEqual(
      expect.objectContaining({ resource: 'plugin_install_count', enforced: false }),
    );
    await resources(user).expect(403);
  });
});
