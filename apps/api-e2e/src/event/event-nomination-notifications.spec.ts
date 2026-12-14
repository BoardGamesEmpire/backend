import { EventParticipationStatus, GameAdditionMode, NominationStatus, NotificationType } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { arrangeListEntry } from './event-fixtures';
import { inviteAndAccept } from './event-join';
import { attendeesPath, createEventClient, EVENTS_PATH } from './event-request';
import { nominationEnvelope } from './event-wire';

const LINEUP_TYPES = [
  NotificationType.GameNominated,
  NotificationType.GameNominationApproved,
  NotificationType.GameAddedToEvent,
];

/**
 * Who hears of a nomination and of its game joining the lineup, over the real
 * routes and against Postgres (#1781, #1783). The listener's rules are
 * unit-tested; this proves the "still coming" audience the database narrows
 * to, and who is left out, for a host approving someone else's nomination.
 *
 * Actors are arranged before any of them sends a request: the API caches each
 * user's ability on first use and this process cannot evict it (#256).
 */
describe('event nomination notifications (#1781, #1783)', () => {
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

  /** Each lineup notification of the event, as (type, user) pairs, once `ready` holds for them. */
  const lineupNotifications = (eventId: string, ready: (found: { type: string; userId: string }[]) => boolean) =>
    pollUntil(
      async () => {
        const found = await db.client.notification.findMany({
          where: { type: { in: LINEUP_TYPES }, payload: { path: ['eventId'], equals: eventId } },
          select: { type: true, userId: true },
        });

        return ready(found) ? found : undefined;
      },
      { description: `lineup notifications for event ${eventId}` },
    );

  it('tells the attendees still coming, and leaves out the host who approved and the nominator', async () => {
    const [host, nominator, stayer, absent] = await Promise.all([
      actors.user(),
      actors.user(),
      actors.user(),
      actors.user(),
    ]);
    const eventId = await createdEventId(host, { policy: { gameAdditionMode: GameAdditionMode.HostApproval } });
    await inviteAndAccept(baseUrl, host, nominator, eventId);
    await inviteAndAccept(baseUrl, host, stayer, eventId);
    const { attendeeId: absentId } = await inviteAndAccept(baseUrl, host, absent, eventId);
    await request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${absentId}/status`)
      .set(absent.headers)
      .send({ status: EventParticipationStatus.NotAttending })
      .expect(200);

    const entry = await arrangeListEntry(db.client, eventId, nominator.user.id);
    const nomination = nominationEnvelope(
      await request(baseUrl)
        .post(`${EVENTS_PATH}/${eventId}/nominations`)
        .set(nominator.headers)
        .send({ platformGameId: entry.platformGameId, suppliedFromId: entry.suppliedById })
        .expect(201),
      'POST /api/events/:eventId/nominations as an attendee',
    );
    expect(nomination.status).toBe(NominationStatus.AwaitingApproval);

    // One write per notification type, so once a user's row of a type exists,
    // every row of that type does.
    await lineupNotifications(eventId, (found) =>
      found.some(({ type, userId }) => type === NotificationType.GameNominated && userId === stayer.user.id),
    );

    await request(baseUrl)
      .post(`${EVENTS_PATH}/${eventId}/nominations/${nomination.id}/approve`)
      .set(host.headers)
      .expect(201);

    const all = await lineupNotifications(
      eventId,
      (found) =>
        found.some(({ type }) => type === NotificationType.GameAddedToEvent) &&
        found.some(({ type }) => type === NotificationType.GameNominationApproved),
    );

    // The absent attendee hears nothing; the nominator hears of the game only
    // through the approval; the host who approved hears nothing of it.
    expect(all).toHaveLength(4);
    expect(all).toEqual(
      expect.arrayContaining([
        { type: NotificationType.GameNominated, userId: host.user.id },
        { type: NotificationType.GameNominated, userId: stayer.user.id },
        { type: NotificationType.GameNominationApproved, userId: nominator.user.id },
        { type: NotificationType.GameAddedToEvent, userId: stayer.user.id },
      ]),
    );
  });
});
