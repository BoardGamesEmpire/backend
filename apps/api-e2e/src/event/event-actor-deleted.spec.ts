import { EventSchedulingMode, InviteStatus, QuotaScope, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { answerOnceActorIsDeleted } from '../support/actor-deleted';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import { quotaAdvisoryKey, quotaLockStatement } from '../support/quota-lock';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { hoursFromNow } from './event-fixtures';
import { createEventInviteClient, inviteAndAccept } from './event-join';
import { createEventClient, EVENTS_PATH } from './event-request';

/**
 * A write to an event or its date whose own actor's account is deleted while
 * it waits for the event's row (#1824). Each of these records who made it, so
 * it fails on that user's foreign key, and used to answer 500.
 *
 * The actor is the server's Owner, whose permission comes from no row beneath
 * the event. A host can't be deleted while their event is there, and a
 * co-host's permission can go with their place on the event, which their
 * account takes along.
 */
describe('an event write whose account is deleted while it waits (#1824)', () => {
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

  const { createdEventId, createEvent } = createEventClient(baseUrl);

  const { sentInvite } = createEventInviteClient(baseUrl);

  const HOUR_MS = 60 * 60 * 1000;

  /** An event with one Confirmed date that can be opened now. */
  const arrange = async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host, {
      schedulingMode: EventSchedulingMode.Fixed,
      occurrences: [{ startDate: hoursFromNow(1), endDate: hoursFromNow(5) }],
    });
    const { id: dateId } = await db.client.eventOccurrence.findFirstOrThrow({ where: { eventId } });

    return { host, eventId, dateId };
  };

  const rows = (eventId: string) =>
    Promise.all([
      db.client.event.findUniqueOrThrow({ where: { id: eventId } }),
      db.client.eventOccurrence.findMany({ where: { eventId }, orderBy: { id: 'asc' } }),
    ]);

  const eventLock = (eventId: string) => ({
    sql: 'SELECT id FROM events WHERE id = $1 FOR UPDATE',
    params: [eventId],
  });

  /** When a date was opened, and ended, for the writes that need it so. */
  const opened = () => ({ openedAt: new Date(Date.now() - HOUR_MS) });
  const ended = () => ({ ...opened(), endedAt: new Date(Date.now() - HOUR_MS / 60) });

  it.each([
    ['opens a date', {}, 'occurrences/:date/open'],
    ['ends a date', opened, 'occurrences/:date/end'],
    ['reopens a date', ended, 'occurrences/:date/reopen'],
    ['cancels a date', {}, 'occurrences/:date/cancel'],
    ['cancels the event', {}, 'cancel'],
  ])('%s: 401 ACCOUNT_DELETED, and nothing is written', async (_label, state, path) => {
    const { eventId, dateId } = await arrange();
    const owner = await actors.owner();
    await db.client.eventOccurrence.update({
      where: { id: dateId },
      data: typeof state === 'function' ? state() : state,
    });
    const before = await rows(eventId);

    const response = await answerOnceActorIsDeleted({
      lock: eventLock(eventId),
      send: () =>
        request(baseUrl)
          .post(`${EVENTS_PATH}/${eventId}/${path.replace(':date', dateId)}`)
          .set(owner.headers)
          .send({}),
      userId: owner.user.id,
    });

    expectErrorEnvelope(response, { status: 401, code: 'ACCOUNT_DELETED' });
    expect(await rows(eventId)).toEqual(before);
  });

  const deleteEvent = (actor: AuthenticatedActor, eventId: string) =>
    request(baseUrl).delete(`${EVENTS_PATH}/${eventId}`).set(actor.headers);

  it('deletes the event: 401 ACCOUNT_DELETED, and nothing is written', async () => {
    const { eventId } = await arrange();
    const owner = await actors.owner();
    const before = await rows(eventId);

    const response = await answerOnceActorIsDeleted({
      lock: eventLock(eventId),
      send: () => deleteEvent(owner, eventId),
      userId: owner.user.id,
    });

    expectErrorEnvelope(response, { status: 401, code: 'ACCOUNT_DELETED' });
    expect(await rows(eventId)).toEqual(before);
  });

  // A create names its creator through Prisma's `connect`, which looks the user
  // up before the insert, so it fails there rather than on the foreign key.
  it('creates an event: 401 ACCOUNT_DELETED, and nothing is saved', async () => {
    const creator = await actors.user();
    const resource = 'event_count';
    const scopeId = creator.user.id;
    await db.client.quota.create({ data: { scope: QuotaScope.User, scopeId, resource, limit: 5n } });
    const before = await db.client.event.count();

    const response = await answerOnceActorIsDeleted({
      lock: { sql: quotaLockStatement.text, params: [quotaAdvisoryKey(resource, QuotaScope.User, scopeId)] },
      send: () => createEvent(creator),
      userId: scopeId,
    });

    expectErrorEnvelope(response, { status: 401, code: 'ACCOUNT_DELETED' });
    expect(await db.client.event.count()).toBe(before);
  });

  // The invite no longer names them, but whoever holds its link reaches it.
  // Accepting would name a user who has gone.
  it('accepts an invite by its link: 401 ACCOUNT_DELETED, and the invite stays open', async () => {
    const { host, eventId } = await arrange();
    const invitee = await actors.user();
    const { id } = await sentInvite(host, eventId, { userId: invitee.user.id, role: SystemRole.EventParticipant });
    const { token } = await db.client.invite.findUniqueOrThrow({ where: { id }, select: { token: true } });

    // The accept holds the invitee's row before the event's (#1655), so both are
    // held here: it waits before it holds a row the deletion needs.
    const response = await answerOnceActorIsDeleted({
      lock: {
        sql: 'SELECT u.id FROM users u, events e WHERE u.id = $1 AND e.id = $2 FOR UPDATE',
        params: [invitee.user.id, eventId],
      },
      send: () => request(baseUrl).post('/api/invites/accept').set(invitee.headers).send({ token }),
      userId: invitee.user.id,
    });

    expectErrorEnvelope(response, { status: 401, code: 'ACCOUNT_DELETED' });
    expect(await db.client.invite.findUniqueOrThrow({ where: { id } })).toMatchObject({
      status: InviteStatus.Pending,
      inviteeId: null,
    });
    expect(await db.client.eventAttendee.count({ where: { eventId } })).toBe(1);
  });

  it('refuses a co-host cancelling the event with 403, because the permission went with their place on it', async () => {
    const { host, eventId } = await arrange();
    const coHost = await actors.user();
    await inviteAndAccept(baseUrl, host, coHost, eventId, SystemRole.EventCoHost);
    const before = await rows(eventId);

    const response = await answerOnceActorIsDeleted({
      lock: eventLock(eventId),
      send: () => request(baseUrl).post(`${EVENTS_PATH}/${eventId}/cancel`).set(coHost.headers).send({}),
      userId: coHost.user.id,
    });

    expect(response.status).toBe(403);
    expect(await rows(eventId)).toEqual(before);
  });
});
