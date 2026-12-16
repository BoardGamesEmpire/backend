import { EventSchedulingMode, NotificationType } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { hoursFromNow } from '../event/event-fixtures';
import { inviteAndAccept } from '../event/event-join';
import { createEventClient, EVENTS_PATH } from '../event/event-request';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import type { UnreadNotificationWire } from './notification-wire';
import { unreadWhen } from './unread-poll';

/**
 * A host's open of a date tells the attendees attending it (#1747), over the
 * real routes and a real database. Until #680 gives each date its own RSVP,
 * "attending" is the event-wide RSVP.
 *
 * A notification's listener runs after the response, so where a user must NOT
 * have been told, the spec waits for the notice the attending attendee is
 * sent, which the listener writes in one statement with every other
 * recipient's, and then reads the list: a fixed sleep would pass as well if
 * the listener never ran.
 */
describe('a host opens a date: the attendees attending are told (#1747)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const { createdEventId } = createEventClient(baseUrl);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const openedNotices = (list: readonly UnreadNotificationWire[], eventId: string) =>
    list.filter(
      (notification) =>
        notification.type === NotificationType.EventOccurrenceOpened && notification.payload?.['eventId'] === eventId,
    );

  const setRsvp = async (host: AuthenticatedActor, eventId: string, attendee: AuthenticatedActor, status: string) => {
    const { id } = await db.client.eventAttendee.findUniqueOrThrow({
      where: { eventId_userId: { eventId, userId: attendee.user.id } },
      select: { id: true },
    });

    await request(baseUrl)
      .patch(`${EVENTS_PATH}/${eventId}/attendees/${id}/status`)
      .set(host.headers)
      .send({ status })
      .expect(200);
  };

  it('tells the attendee attending, in plain words, and not the host, nor an attendee who answered Maybe', async () => {
    const host = await actors.user();
    const attending = await actors.user();
    const maybe = await actors.user();
    const eventId = await createdEventId(host, {
      title: 'Friday game night',
      schedulingMode: EventSchedulingMode.Fixed,
      occurrences: [{ label: 'Round one', startDate: hoursFromNow(1), endDate: hoursFromNow(5) }],
    });
    const date = await db.client.eventOccurrence.findFirstOrThrow({ where: { eventId } });
    await inviteAndAccept(baseUrl, host, attending, eventId);
    await inviteAndAccept(baseUrl, host, maybe, eventId);
    await setRsvp(host, eventId, maybe, 'Maybe');

    await request(baseUrl).post(`${EVENTS_PATH}/${eventId}/occurrences/${date.id}/open`).set(host.headers).expect(201);

    const told = openedNotices(
      await unreadWhen(baseUrl, attending, (list) => openedNotices(list, eventId).length > 0),
      eventId,
    );
    expect(told).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({ eventId, occurrenceId: date.id, occurrenceLabel: 'Round one' }),
        message: { title: 'Friday game night has started', body: 'Round one is open now.' },
      }),
    ]);

    expect(openedNotices(await unreadWhen(baseUrl, maybe, () => true), eventId)).toEqual([]);
    expect(openedNotices(await unreadWhen(baseUrl, host, () => true), eventId)).toEqual([]);
  });

  // The first check-in to a date nobody has opened makes it live, and tells
  // nobody: someone arriving early would otherwise notify everyone attending
  // (#1748). The host then opens the event's other date, and each attendee is
  // waited on until that notice arrives, so the list read then would hold the
  // first date's notice too, had the check-in sent one.
  it('tells nobody when a check-in makes a date live', async () => {
    const host = await actors.user();
    const attending = await actors.user();
    const arriving = await actors.user();
    const eventId = await createdEventId(host, {
      title: 'Saturday game day',
      schedulingMode: EventSchedulingMode.MultiDay,
      occurrences: [
        { label: 'Morning', startDate: hoursFromNow(1), endDate: hoursFromNow(5) },
        { label: 'Evening', startDate: hoursFromNow(6), endDate: hoursFromNow(10) },
      ],
    });
    const [morning, evening] = await db.client.eventOccurrence.findMany({
      where: { eventId },
      orderBy: { startDate: 'asc' },
    });
    await inviteAndAccept(baseUrl, host, attending, eventId);
    await inviteAndAccept(baseUrl, host, arriving, eventId);

    await request(baseUrl)
      .post(`${EVENTS_PATH}/${eventId}/occurrences/${morning.id}/check-ins`)
      .set(arriving.headers)
      .send({})
      .expect(201);
    // The check-in did open the date, so its open is what went unannounced.
    const { openedAt } = await db.client.eventOccurrence.findUniqueOrThrow({ where: { id: morning.id } });
    expect(openedAt).not.toBeNull();

    await request(baseUrl)
      .post(`${EVENTS_PATH}/${eventId}/occurrences/${evening.id}/open`)
      .set(host.headers)
      .expect(201);

    for (const attendee of [attending, arriving]) {
      const told = openedNotices(
        await unreadWhen(baseUrl, attendee, (list) =>
          openedNotices(list, eventId).some((notice) => notice.payload?.['occurrenceId'] === evening.id),
        ),
        eventId,
      );

      expect(told.map((notice) => notice.payload?.['occurrenceId'])).toEqual([evening.id]);
    }

    expect(openedNotices(await unreadWhen(baseUrl, host, () => true), eventId)).toEqual([]);
  });
});
