import { Reach } from '@bge/database';
import type { Actors, AuthenticatedActor, SessionActor } from '@bge/testing-e2e';
import { befriend, createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { inviteAndAccept } from './event-join';
import { createEventClient, EVENTS_PATH } from './event-request';
import type { ListEventsEnvelope } from './event-wire';
import { listEventsEnvelope } from './event-wire';

/**
 * `GET /api/users/:userId/events` over the real route (#485): the upcoming
 * events another user created, the ones the actor may read.
 *
 * The scope is the events the target created, not the ones they attend, which
 * would tell the actor where the target goes (#560). Only upcoming events are
 * listed, soonest first, as on the household's list (#506). A user path never
 * refuses: a stranger, or an id that names no one, gets an empty page (#514).
 *
 * Every event here is the test's own, so the assertions pin whole pages.
 */
describe("another user's events (#485)", () => {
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

  const { createdEventId } = createEventClient(baseUrl);

  /** One Confirmed date starting `start` hours from now, ending `end` hours from now if given. */
  const dated = (start: number, end?: number) => {
    const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

    return { occurrences: [{ startDate: soon(start), ...(end === undefined ? {} : { endDate: soon(end) }) }] };
  };

  const list = (caller: AuthenticatedActor, userId: string) =>
    request(baseUrl).get(`/api/users/${userId}/events`).query({ limit: 100 }).set(caller.headers);

  const page = async (caller: AuthenticatedActor, userId: string): Promise<ListEventsEnvelope> =>
    listEventsEnvelope(await list(caller, userId).expect(200), 'GET /api/users/:userId/events');

  const idsOf = ({ events }: ListEventsEnvelope) => events.map(({ id }) => id);

  /**
   * T creates a `Friends` event and, sooner, a `Private` one. F is T's friend,
   * S a stranger to everyone.
   */
  const arrange = async () => {
    const [target, friend, stranger] = await Promise.all([actors.user(), actors.user(), actors.user()]);
    await befriend(db.client, friend, target);

    const friendsId = await createdEventId(target, { reach: Reach.Friends, ...dated(4) });
    const privateId = await createdEventId(target, { reach: Reach.Private, ...dated(2) });

    return { target, friend, stranger, friendsId, privateId };
  };

  it("lists a friend the target's Friends event and not their Private one, with the friend's attendance null", async () => {
    const { target, friend, friendsId } = await arrange();

    const asFriend = await page(friend, target.user.id);

    expect(idsOf(asFriend)).toEqual([friendsId]);
    expect(asFriend.total).toBe(1);
    expect(asFriend.events[0].attendance).toBeNull();
    expect(asFriend.events[0].policy).toEqual(
      expect.objectContaining({ eventId: friendsId, allowedPlatformTypes: [] }),
    );
  });

  it('lists the target their own events soonest first, each with their own attendance', async () => {
    const { target, friendsId, privateId } = await arrange();

    const asTarget = await page(target, target.user.id);

    expect(idsOf(asTarget)).toEqual([privateId, friendsId]);
    expect(asTarget.events.every(({ attendance }) => attendance !== null)).toBe(true);
  });

  it('answers a stranger an empty 200', async () => {
    const { target, stranger } = await arrange();

    const asStranger = await page(stranger, target.user.id);

    expect(asStranger.events).toEqual([]);
    expect(asStranger.total).toBe(0);
  });

  it('answers an empty 200 for an id that names no user', async () => {
    const { friend } = await arrange();

    const unknown = await page(friend, randomUUID());

    expect(unknown.events).toEqual([]);
    expect(unknown.total).toBe(0);
  });

  /**
   * Each of these is one the friend could read, so only the route's own set
   * leaves it out: a past event, a cancelled one, one in a household T then
   * deleted, and another user's event T attends.
   */
  it("leaves out the target's past, cancelled and deleted-household events, and events they only attend", async () => {
    const [target, friend, other] = (await Promise.all([actors.user(), actors.user(), actors.user()])) as [
      SessionActor,
      SessionActor,
      SessionActor,
    ];
    await befriend(db.client, friend, target);
    await befriend(db.client, friend, other);
    await befriend(db.client, target, other);
    const household = await actors.householdWithMembers({ owner: target });
    await db.client.household.update({ where: { id: household.household.id }, data: { reach: Reach.Friends } });

    const upcomingId = await createdEventId(target, { reach: Reach.Friends, ...dated(2) });
    await createdEventId(target, { reach: Reach.Friends, ...dated(-3, -2) });
    const cancelledId = await createdEventId(target, { reach: Reach.Friends, ...dated(3) });
    await createdEventId(target, { householdId: household.household.id, reach: Reach.Friends, ...dated(4) });
    const attendedId = await createdEventId(other, { reach: Reach.Friends, ...dated(5) });

    await request(baseUrl).post(`${EVENTS_PATH}/${cancelledId}/cancel`).set(target.headers).send({}).expect(200);
    await request(baseUrl).delete(`/api/households/${household.household.id}`).set(target.headers).expect(200);
    await inviteAndAccept(baseUrl, other, target, attendedId);

    // The control: the friend reads the event the target only attends.
    await request(baseUrl).get(`${EVENTS_PATH}/${attendedId}`).set(friend.headers).expect(200);

    const asFriend = await page(friend, target.user.id);

    expect(idsOf(asFriend)).toEqual([upcomingId]);
    expect(asFriend.total).toBe(1);
  });
});
