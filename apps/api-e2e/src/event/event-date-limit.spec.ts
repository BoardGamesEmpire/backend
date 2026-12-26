import { EventSchedulingMode, OccurrenceStatus } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { expectBackendsQueuedBehind, withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { hoursFromNow } from './event-fixtures';
import { createEventClient, EVENTS_PATH } from './event-request';

/**
 * An event has at most 100 dates, cancelled and declined ones counted (#1935).
 * The create refuses a longer list, and adding a date is refused once the
 * event holds that many. An event that already holds more keeps them.
 */
describe('event date limit (#1935)', () => {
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

  const occurrencesPath = (eventId: string) => `${EVENTS_PATH}/${eventId}/occurrences`;

  const addDate = (actor: AuthenticatedActor, eventId: string) =>
    request(baseUrl)
      .post(occurrencesPath(eventId))
      .set(actor.headers)
      .send({ startDate: hoursFromNow(48) });

  const datesOf = (eventId: string) => db.client.eventOccurrence.count({ where: { eventId } });

  const createWithDates = (actor: AuthenticatedActor, occurrences: readonly Record<string, unknown>[]) =>
    createEvent(actor, { schedulingMode: EventSchedulingMode.MultiDay, occurrences });

  const dates = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ label: `Day ${index + 1}`, startDate: hoursFromNow(24 + index) }));

  /** A MultiDay event of `host`'s holding `count` dates, written to the database as they are. */
  const eventHolding = async (
    host: AuthenticatedActor,
    count: number,
    status: OccurrenceStatus = OccurrenceStatus.Confirmed,
  ) => {
    const eventId = await createdEventId(host, { schedulingMode: EventSchedulingMode.MultiDay });
    await db.client.eventOccurrence.createMany({
      data: Array.from({ length: count }, (_, index) => ({ eventId, status, sortOrder: index })),
    });

    return eventId;
  };

  const limitRefusal = { code: 'EVENT_DATE_LIMIT_REACHED', limit: 100 };

  it('creates an event with 100 dates', async () => {
    const host = await actors.user();

    const created = await createWithDates(host, dates(100)).expect(201);

    expect(created.body.event.occurrences).toHaveLength(100);
    expect(await datesOf(created.body.event.id)).toBe(100);
  });

  it.each([
    ['101 dates', dates(101)],
    ['101 empty dates', Array.from({ length: 101 }, () => ({}))],
    ['1,000 empty dates', Array.from({ length: 1000 }, () => ({}))],
  ])('refuses a create with %s, writing nothing', async (_name, occurrences) => {
    const host = await actors.user();

    const refused = await createWithDates(host, occurrences).expect(400);

    expect(refused.body).toMatchObject(limitRefusal);
    expect(refused.body.message).toBe('An event can have at most 100 dates. Start another event for more.');
    expect(await db.client.event.count({ where: { createdById: host.user.id } })).toBe(0);
  });

  // Fixed is the default mode, and it takes one date (#966).
  it('refuses 101 dates with the limit whatever the scheduling mode', async () => {
    const host = await actors.user();

    const refused = await createEvent(host, { occurrences: dates(101) }).expect(400);
    const withinLimit = await createEvent(host, { occurrences: dates(100) }).expect(400);

    expect(refused.body).toMatchObject(limitRefusal);
    expect(withinLimit.body).toMatchObject({ code: 'EVENT_FIXED_MODE_TOO_MANY_DATES' });
  });

  it('counts cancelled dates, so an event holding 100 of them takes no other', async () => {
    const host = await actors.user();
    const eventId = await eventHolding(host, 100, OccurrenceStatus.Cancelled);

    const refused = await addDate(host, eventId).expect(400);

    expect(refused.body).toMatchObject(limitRefusal);
    expect(await datesOf(eventId)).toBe(100);
  });

  it('lets an event holding more than 100 keep and edit them, but not add one', async () => {
    const host = await actors.user();
    const eventId = await eventHolding(host, 101);
    const { id } = await db.client.eventOccurrence.findFirstOrThrow({ where: { eventId } });

    await request(baseUrl)
      .patch(`${occurrencesPath(eventId)}/${id}`)
      .set(host.headers)
      .send({ label: 'Renamed' })
      .expect(200);
    const refused = await addDate(host, eventId).expect(400);

    expect(refused.body).toMatchObject(limitRefusal);
    expect(await datesOf(eventId)).toBe(101);
  });

  // Told only that it already has its date, a host would cancel that one, which
  // tells the attendees, and then find the event takes no other.
  it('answers for the limit first on a Fixed event that still has its date', async () => {
    const host = await actors.user();
    const eventId = await eventHolding(host, 99, OccurrenceStatus.Cancelled);
    await db.client.eventOccurrence.create({ data: { eventId, status: OccurrenceStatus.Confirmed } });
    await db.client.event.update({ where: { id: eventId }, data: { schedulingMode: EventSchedulingMode.Fixed } });

    const refused = await addDate(host, eventId).expect(400);

    expect(refused.body).toMatchObject(limitRefusal);
  });

  it('gives the hundredth date to one of two adds in flight at once', async () => {
    const host = await actors.user();
    const eventId = await eventHolding(host, 99);

    const responses = await withBarrier(async (barrier) => {
      const { holder } = barrier;

      await holder.begin();
      await holder.query('SELECT id FROM events WHERE id = $1 FOR NO KEY UPDATE', [eventId]);

      // supertest sends nothing until asked, so `then` sends both now.
      const inFlight = [addDate(host, eventId), addDate(host, eventId)].map((test) =>
        test.then((response) => response),
      );

      await expectBackendsQueuedBehind(barrier, {
        heldBy: holder.pid,
        count: 2,
        description: "both adds, at the event's row lock",
      });
      await holder.commit();

      return Promise.all(inFlight);
    });

    expect(responses.map(({ status }) => status).sort()).toEqual([201, 400]);
    expect(await datesOf(eventId)).toBe(100);
  });
});
