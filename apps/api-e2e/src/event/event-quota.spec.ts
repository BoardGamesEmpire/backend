import { QuotaPeriod, QuotaScope, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectBackendsQueuedBehind, withBarrier } from '../support/lock-barrier';
import { quotaAdvisoryKey, quotaLockStatement } from '../support/quota-lock';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { createEventClient, EVENTS_PATH } from './event-request';
import { eventEnvelope } from './event-wire';

const RESOURCE = 'event_count';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The event quota (#1932): a rolling quota on the events a user creates and,
 * at `Household` scope, on those created in a household, over its period, 30
 * days by default. Every event created counts, whatever becomes of it.
 *
 * Each test sets a quota on its own user or household. A default quota would
 * limit every other suite's creators as well.
 */
describe('event quota (#1932)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const { createEvent, createdEventId } = createEventClient(baseUrl);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const quota = (
    scope: typeof QuotaScope.User | typeof QuotaScope.Household,
    scopeId: string,
    limit: number,
    { softOverage = false }: { softOverage?: boolean } = {},
  ) =>
    db.client.quota.create({
      data: {
        scope,
        scopeId,
        resource: RESOURCE,
        limit: BigInt(limit),
        softOverage,
        householdId: scope === QuotaScope.Household ? scopeId : null,
      },
    });

  const eventsOf = (actor: SessionActor) => db.client.event.count({ where: { createdById: actor.user.id } });

  const transition = (
    actor: AuthenticatedActor,
    eventId: string,
    action: 'archive' | 'cancel' | 'reopen' | 'unarchive',
  ) => request(baseUrl).post(`${EVENTS_PATH}/${eventId}/${action}`).set(actor.headers).send({});

  const householdOfTwo = async () => {
    const [owner, member] = await Promise.all([actors.user(), actors.user()]);
    const { household } = await actors.householdWithMembers({
      owner,
      members: [{ actor: member, role: SystemRole.HouseholdMember }],
    });

    return { owner, member, householdId: household.id };
  };

  it('refuses an event past the limit with 402, naming the quota and when to try again, and writes nothing', async () => {
    const actor = await actors.user();
    await quota(QuotaScope.User, actor.user.id, 1);
    const eventId = await createdEventId(actor);
    const { createdAt } = await db.client.event.findUniqueOrThrow({ where: { id: eventId } });

    const refused = await createEvent(actor).expect(402);

    expect(refused.body).toMatchObject({
      code: 'QUOTA_EXCEEDED',
      resource: RESOURCE,
      scope: QuotaScope.User,
      limit: '1',
      currentUsage: '1',
      attemptedAmount: '1',
      period: QuotaPeriod.ThirtyDays,
      nextPlaceAt: new Date(createdAt.getTime() + 30 * DAY_MS).toISOString(),
    });
    expect(await eventsOf(actor)).toBe(1);
  });

  it.each([
    ['cancelled', async (actor: SessionActor, eventId: string) => transition(actor, eventId, 'cancel').expect(200)],
    [
      'archived',
      async (actor: SessionActor, eventId: string) => {
        await transition(actor, eventId, 'cancel').expect(200);
        await transition(actor, eventId, 'archive').expect(200);
      },
    ],
    [
      'deleted',
      async (actor: SessionActor, eventId: string) =>
        request(baseUrl).delete(`${EVENTS_PATH}/${eventId}`).set(actor.headers).expect(200),
    ],
  ])('frees no place for an event that is %s', async (_name, undo) => {
    const actor = await actors.user();
    await quota(QuotaScope.User, actor.user.id, 1);
    const eventId = await createdEventId(actor);
    await undo(actor, eventId);

    const refused = await createEvent(actor).expect(402);

    expect(refused.body).toMatchObject({ resource: RESOURCE, currentUsage: '1' });
  });

  it('takes no place for an event unarchived and reopened at the limit', async () => {
    const actor = await actors.user();
    await quota(QuotaScope.User, actor.user.id, 1);
    const eventId = await createdEventId(actor);
    await transition(actor, eventId, 'cancel').expect(200);
    await transition(actor, eventId, 'archive').expect(200);
    await createEvent(actor).expect(402);

    await transition(actor, eventId, 'unarchive').expect(200);
    await transition(actor, eventId, 'reopen').expect(200);
  });

  it('no longer counts an event created 31 days ago', async () => {
    const actor = await actors.user();
    await quota(QuotaScope.User, actor.user.id, 1);
    const eventId = await createdEventId(actor);
    await db.client.event.update({ where: { id: eventId }, data: { createdAt: new Date(Date.now() - 31 * DAY_MS) } });

    await createEvent(actor).expect(201);

    expect(await eventsOf(actor)).toBe(2);
  });

  it('lets an event past a soft quota through', async () => {
    const actor = await actors.user();
    await quota(QuotaScope.User, actor.user.id, 0, { softOverage: true });

    await createEvent(actor).expect(201);

    expect(await eventsOf(actor)).toBe(1);
  });

  describe('in a household', () => {
    it("counts a household event for its creator, who can't then create one outside it", async () => {
      const { owner, householdId } = await householdOfTwo();
      await quota(QuotaScope.User, owner.user.id, 1);

      await createEvent(owner, { householdId }).expect(201);
      const refused = await createEvent(owner).expect(402);

      expect(refused.body).toMatchObject({ resource: RESOURCE, scope: QuotaScope.User, currentUsage: '1' });
    });

    it("counts another member's event against the household's quota", async () => {
      const { owner, member, householdId } = await householdOfTwo();
      await quota(QuotaScope.Household, householdId, 1);

      await createEvent(member, { householdId }).expect(201);
      const refused = await createEvent(owner, { householdId }).expect(402);

      expect(refused.body).toMatchObject({
        resource: RESOURCE,
        scope: QuotaScope.Household,
        limit: '1',
        currentUsage: '1',
      });
      expect(await eventsOf(owner)).toBe(0);
    });

    it('counts an event outside any household only for its creator', async () => {
      const { owner, householdId } = await householdOfTwo();
      await quota(QuotaScope.Household, householdId, 1);

      await createEvent(owner).expect(201);

      await createEvent(owner, { householdId }).expect(201);
    });
  });

  /**
   * Runs `send` twice while the creator's quota lock is held, then releases it.
   * Both creates are queued on the lock before either can count, so both have
   * passed their key lookup, and only the lock decides who takes the last place.
   */
  const twoAtOnce = (actor: SessionActor, send: () => request.Test) =>
    withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query(quotaLockStatement.text, [quotaAdvisoryKey(RESOURCE, QuotaScope.User, actor.user.id)]);

      // supertest sends nothing until asked, so `then` sends both now.
      const inFlight = [send(), send()].map((test) => test.then((response) => response));

      const queued = await expectBackendsQueuedBehind(barrier, {
        heldBy: holder.pid,
        count: 2,
        description: "both creates, at the quota's advisory lock",
      });
      expect(queued.map(({ query }) => query)).toEqual([
        expect.stringContaining('pg_advisory_xact_lock'),
        expect.stringContaining('pg_advisory_xact_lock'),
      ]);

      await holder.commit();

      return Promise.all(inFlight);
    });

  it('gives the last place to one of two creates in flight at once', async () => {
    const actor = await actors.user();
    await quota(QuotaScope.User, actor.user.id, 1);

    const responses = await twoAtOnce(actor, () => createEvent(actor));

    expect(responses.map(({ status }) => status).sort()).toEqual([201, 402]);
    expect(await eventsOf(actor)).toBe(1);
  });

  // The duplicate takes the last place, so the other create is refused before
  // it reaches the unique index: it has to look its key up again.
  it('answers both of two creates with one client request id, one place left, with the same event', async () => {
    const actor = await actors.user();
    await quota(QuotaScope.User, actor.user.id, 1);
    const body = { title: 'Last place', clientRequestId: `e2e-key-${randomUUID()}` };

    const [first, second] = await twoAtOnce(actor, () => createEvent(actor, body));

    expect([first.status, second.status]).toEqual([201, 201]);
    expect(eventEnvelope(second, 'POST /api/events (B)').id).toBe(eventEnvelope(first, 'POST /api/events (A)').id);
    expect(await eventsOf(actor)).toBe(1);
  });

  it('answers a retry at the limit with its event', async () => {
    const actor = await actors.user();
    await quota(QuotaScope.User, actor.user.id, 1);
    const body = { title: 'Retried', clientRequestId: `e2e-key-${randomUUID()}` };
    const created = eventEnvelope(await createEvent(actor, body).expect(201), 'POST /api/events');

    const retried = eventEnvelope(await createEvent(actor, body).expect(201), 'POST /api/events (retry)');

    expect(retried.id).toBe(created.id);
    await createEvent(actor).expect(402);
  });
});
