import {
  EventParticipationStatus,
  EventSchedulingMode,
  OccurrenceStatus,
  ResourceType,
  SystemRole,
} from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { hoursFromNow } from './event-fixtures';
import { inviteAndAccept } from './event-join';
import { attendeesPath, createEventClient, EVENTS_PATH } from './event-request';
import type { CheckInWire } from './event-wire';
import { attendeeEnvelope, checkInEnvelope, listCheckInsEnvelope, occurrenceEnvelope } from './event-wire';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Checking attendees in to a date of an event, over the real routes and a
 * real database (#1748).
 *
 * Events are created through `POST /api/events`, in the Fixed scheduling
 * mode, so the one date each is created with is Confirmed and the creator
 * hosts it. Registered users join by accepting an invite, which writes their
 * RSVP as attending.
 */
describe('checking in to a date (#1748)', () => {
  const baseUrl = requireBaseUrl(process.env);

  /** The audit listener writes after the response; generous for a loaded CI runner. */
  const AUDIT_ROW_LANDS_MS = 5_000;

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

  const checkInsPath = (eventId: string, occurrenceId: string) =>
    `${EVENTS_PATH}/${eventId}/occurrences/${occurrenceId}/check-ins`;

  /** `POST .../check-ins`: with no `attendeeId` the actor checks themselves in. */
  const checkIn = (actor: AuthenticatedActor, eventId: string, occurrenceId: string, attendeeId?: string) =>
    request(baseUrl)
      .post(checkInsPath(eventId, occurrenceId))
      .set(actor.headers)
      .send(attendeeId === undefined ? {} : { attendeeId });

  /** The check-in the route answers with, failing the test unless it answers 201. */
  const checkedIn = async (
    actor: AuthenticatedActor,
    eventId: string,
    occurrenceId: string,
    attendeeId?: string,
  ): Promise<CheckInWire> =>
    checkInEnvelope(
      await checkIn(actor, eventId, occurrenceId, attendeeId).expect(201),
      'POST /api/events/:eventId/occurrences/:occurrenceId/check-ins',
    );

  const undo = (actor: AuthenticatedActor, eventId: string, occurrenceId: string, checkInId: string) =>
    request(baseUrl)
      .delete(`${checkInsPath(eventId, occurrenceId)}/${checkInId}`)
      .set(actor.headers);

  const list = (actor: AuthenticatedActor, eventId: string, occurrenceId: string) =>
    request(baseUrl).get(checkInsPath(eventId, occurrenceId)).set(actor.headers);

  /** The check-ins `actor` reads, failing the test unless the list answers 200. */
  const listed = async (actor: AuthenticatedActor, eventId: string, occurrenceId: string) =>
    listCheckInsEnvelope(
      await list(actor, eventId, occurrenceId).expect(200),
      'GET /api/events/:eventId/occurrences/:occurrenceId/check-ins',
    );

  /** An event `host` creates with one Confirmed date, starting `startsIn` hours from now and running four. */
  const arrange = async (
    host: AuthenticatedActor,
    { startsIn = 1, ...body }: { [key: string]: unknown; startsIn?: number } = {},
  ) => {
    const eventId = await createdEventId(host, {
      schedulingMode: EventSchedulingMode.Fixed,
      occurrences: [{ startDate: hoursFromNow(startsIn), endDate: hoursFromNow(startsIn + 4) }],
      ...body,
    });
    const date = await db.client.eventOccurrence.findFirstOrThrow({ where: { eventId } });

    return { eventId, date };
  };

  /** An attendee without an account, added to the event by name and email. */
  const guestAddedBy = async (host: AuthenticatedActor, eventId: string) =>
    attendeeEnvelope(
      await request(baseUrl)
        .post(attendeesPath(eventId))
        .set(host.headers)
        .send({ guestName: 'Sam', guestEmail: `e2e-check-in-${randomUUID().slice(0, 8)}@example.com` })
        .expect(201),
      'POST /api/events/:eventId/attendees',
    ).id;

  const act = (actor: AuthenticatedActor, eventId: string, occurrenceId: string, action: 'open' | 'end' | 'reopen') =>
    request(baseUrl).post(`${EVENTS_PATH}/${eventId}/occurrences/${occurrenceId}/${action}`).set(actor.headers);

  /** The date as the occurrence route serves it to `actor`. */
  const dateReadBy = async (actor: AuthenticatedActor, eventId: string, occurrenceId: string) =>
    occurrenceEnvelope(
      await request(baseUrl)
        .get(`${EVENTS_PATH}/${eventId}/occurrences/${occurrenceId}`)
        .set(actor.headers)
        .expect(200),
      'GET /api/events/:eventId/occurrences/:occurrenceId',
    );

  const liveColumnsOf = (id: string) =>
    db.client.eventOccurrence.findUniqueOrThrow({
      where: { id },
      select: { openedAt: true, openedById: true, endedAt: true },
    });

  const checkInsOf = (occurrenceId: string) => db.client.eventCheckIn.findMany({ where: { occurrenceId } });

  /**
   * How long before the start an attendee checks themselves in, the server's
   * setting (#1748). Read rather than assumed: the settings row is kept
   * between spec files, and its default is 2. These tests need it at least
   * one hour and under three.
   */
  const selfCheckInHours = async () =>
    (await db.client.systemSetting.findFirst({ select: { selfCheckInHoursBeforeStart: true } }))
      ?.selfCheckInHoursBeforeStart ?? 2;

  // The first check-in to a date nobody has opened makes it live, at the time
  // of the check-in. Nobody opened it, so who opened it stays empty (#1748).
  it('a participant checks themselves in to a date that starts in an hour: 201, and the date reads Live', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    const made = await checkedIn(participant, eventId, date.id);

    expect(made).toEqual(
      expect.objectContaining({
        occurrenceId: date.id,
        attendeeId,
        checkedInById: participant.user.id,
        attendee: expect.objectContaining({
          id: attendeeId,
          status: EventParticipationStatus.Attending,
          user: expect.objectContaining({ id: participant.user.id }),
        }),
      }),
    );

    const read = await dateReadBy(host, eventId, date.id);
    expect(read.liveState).toBe('Live');
    expect(read.openedAt).toBe(made.checkedInAt);
    expect(await liveColumnsOf(date.id)).toEqual({
      openedAt: new Date(made.checkedInAt),
      openedById: null,
      endedAt: null,
    });
  });

  // Checking yourself in names nobody, so a client may send no body at all,
  // not even an empty object.
  it('checks the actor in when the request has no body', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);
    const { id: attendeeId } = await db.client.eventAttendee.findUniqueOrThrow({
      where: { eventId_userId: { eventId, userId: host.user.id } },
      select: { id: true },
    });

    const made = checkInEnvelope(
      await request(baseUrl).post(checkInsPath(eventId, date.id)).set(host.headers).expect(201),
      'POST /api/events/:eventId/occurrences/:occurrenceId/check-ins with no body',
    );

    expect(made).toEqual(expect.objectContaining({ attendeeId, checkedInById: host.user.id }));
  });

  it('refuses a participant checking themselves in 3 hours before the start with CHECK_IN_NOT_OPEN_YET, saying when they can', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host, { startsIn: 3 });
    await inviteAndAccept(baseUrl, host, participant, eventId);

    const refused = await checkIn(participant, eventId, date.id).expect(400);

    expect(refused.body.code).toBe('CHECK_IN_NOT_OPEN_YET');
    expect(refused.body.opensAt).toBe(
      new Date((date.startDate?.getTime() ?? 0) - (await selfCheckInHours()) * HOUR_MS).toISOString(),
    );
    expect(await checkInsOf(date.id)).toEqual([]);
    expect((await liveColumnsOf(date.id)).openedAt).toBeNull();
  });

  // A host isn't held to the attendee's two hours: their check-in opens the
  // date as their open would, inside the same window. Once the date is live,
  // the attendee's own check-in is taken at any time (#1748).
  it('lets a host check an attendee in 3 hours before the start, which makes the date live, and then takes an attendee’s own', async () => {
    const host = await actors.user();
    const first = await actors.user();
    const second = await actors.user();
    const { eventId, date } = await arrange(host, { startsIn: 3 });
    const { attendeeId } = await inviteAndAccept(baseUrl, host, first, eventId);
    await inviteAndAccept(baseUrl, host, second, eventId);

    // Control: the same date refuses the attendee's own check-in first.
    expect((await checkIn(second, eventId, date.id).expect(400)).body.code).toBe('CHECK_IN_NOT_OPEN_YET');

    const made = await checkedIn(host, eventId, date.id, attendeeId);

    expect(made).toEqual(expect.objectContaining({ attendeeId, checkedInById: host.user.id }));
    expect((await dateReadBy(host, eventId, date.id)).liveState).toBe('Live');

    await checkedIn(second, eventId, date.id);
  });

  it('refuses a second check-in of the same attendee with 409 CHECK_IN_ALREADY_EXISTS, keeping the first', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);
    const first = await checkedIn(participant, eventId, date.id);

    const again = await checkIn(participant, eventId, date.id).expect(409);
    const byHost = await checkIn(host, eventId, date.id, attendeeId).expect(409);

    expect(again.body.code).toBe('CHECK_IN_ALREADY_EXISTS');
    expect(byHost.body.code).toBe('CHECK_IN_ALREADY_EXISTS');
    expect(await checkInsOf(date.id)).toEqual([
      expect.objectContaining({ id: first.id, checkedInAt: new Date(first.checkedInAt) }),
    ]);
    // The date went live once, and the refused check-ins didn't move it.
    expect((await liveColumnsOf(date.id)).openedAt).toEqual(new Date(first.checkedInAt));
  });

  // An attendee added by name has no account, so only a host checks them in.
  it('lets a host check in an attendee without an account: 201', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);
    const guestId = await guestAddedBy(host, eventId);

    const made = await checkedIn(host, eventId, date.id, guestId);

    expect(made).toEqual(
      expect.objectContaining({
        attendeeId: guestId,
        checkedInById: host.user.id,
        attendee: expect.objectContaining({ id: guestId, guestName: 'Sam', user: null }),
      }),
    );
  });

  it.each([
    ['co-host', SystemRole.EventCoHost],
    ['organizer', SystemRole.EventOrganizer],
  ] as const)('lets an event %s check another attendee in, and undo it', async (_label, role) => {
    const host = await actors.user();
    const delegate = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    await inviteAndAccept(baseUrl, host, delegate, eventId, role);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    const made = await checkedIn(delegate, eventId, date.id, attendeeId);
    expect(made.checkedInById).toBe(delegate.user.id);

    await undo(delegate, eventId, date.id, made.id).expect(200);
    expect(await checkInsOf(date.id)).toEqual([]);
  });

  // A participant's grant is bound to their own attendee row, so it checks in
  // nobody else, an attendee without an account included. An event moderator keeps to the chat on
  // the night (#1746), and holds only the same grant.
  it.each([
    ['participant', SystemRole.EventParticipant],
    ['moderator', SystemRole.EventModerator],
  ] as const)(
    'refuses an event %s naming another attendee with 403, and lets them check themselves in',
    async (_label, role) => {
      const host = await actors.user();
      const attendee = await actors.user();
      const other = await actors.user();
      const { eventId, date } = await arrange(host);
      await inviteAndAccept(baseUrl, host, attendee, eventId, role);
      const { attendeeId: otherId } = await inviteAndAccept(baseUrl, host, other, eventId);
      const guestId = await guestAddedBy(host, eventId);

      await checkIn(attendee, eventId, date.id, otherId).expect(403);
      await checkIn(attendee, eventId, date.id, guestId).expect(403);
      expect(await checkInsOf(date.id)).toEqual([]);
      expect((await liveColumnsOf(date.id)).openedAt).toBeNull();

      // Control: the same attendee checks themselves in.
      await checkedIn(attendee, eventId, date.id);
    },
  );

  it('lets a participant name their own attendee row, which checks themselves in', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    const made = await checkedIn(participant, eventId, date.id, attendeeId);

    expect(made).toEqual(expect.objectContaining({ attendeeId, checkedInById: participant.user.id }));
  });

  // The route's check passes for a host of any event. The check-in itself is
  // bound to the date's event, and that is decided before the date's state,
  // so a host of another event learns nothing of this date: 403, never
  // OCCURRENCE_ENDED (#1747, #1748).
  it('refuses a host of another event with 403, before anything about the date’s state', async () => {
    const host = await actors.user();
    const otherHost = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    await arrange(otherHost);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);
    await act(host, eventId, date.id, 'open').expect(201);
    await act(host, eventId, date.id, 'end').expect(201);

    for (const named of [attendeeId, undefined]) {
      const refused = await checkIn(otherHost, eventId, date.id, named).expect(403);
      expect(String(refused.body.code ?? '')).not.toMatch(/^(OCCURRENCE|CHECK_IN)_/);
    }

    expect(await checkInsOf(date.id)).toEqual([]);

    // Control: the same check-in from the date's own host is the 400 the
    // other host was kept from learning.
    expect((await checkIn(host, eventId, date.id, attendeeId).expect(400)).body.code).toBe('OCCURRENCE_ENDED');
  });

  // A host's grant binds only the date's event, so the attendee is looked up
  // within it: an attendee of another event the same host runs isn't on this
  // date's list (#1748).
  it('answers 404 for an attendee of another event, and checks nobody in', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const elsewhere = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, elsewhere.eventId);

    await checkIn(host, eventId, date.id, attendeeId).expect(404);

    expect(await checkInsOf(date.id)).toEqual([]);

    // Control: the same attendee is checked in to their own event's date.
    await checkedIn(host, elsewhere.eventId, elsewhere.date.id, attendeeId);
  });

  // Whether an attendee id is in an event is for that event's hosts to learn.
  // Anyone else is refused before the lookup's answer, whoever the id names
  // (#1748).
  it('answers 403, never 404, to a host of another event and to a participant who names an attendee who isn’t in the event', async () => {
    const host = await actors.user();
    const otherHost = await actors.user();
    const participant = await actors.user();
    const foreigner = await actors.user();
    const { eventId, date } = await arrange(host);
    const elsewhere = await arrange(otherHost);
    await inviteAndAccept(baseUrl, host, participant, eventId);
    const { attendeeId: foreignId } = await inviteAndAccept(baseUrl, otherHost, foreigner, elsewhere.eventId);

    for (const named of [foreignId, 'no-such-attendee']) {
      await checkIn(otherHost, eventId, date.id, named).expect(403);
      await checkIn(participant, eventId, date.id, named).expect(403);

      // Control: the event's own host is told the attendee isn't in it.
      await checkIn(host, eventId, date.id, named).expect(404);
    }

    expect(await checkInsOf(date.id)).toEqual([]);
    expect((await liveColumnsOf(date.id)).openedAt).toBeNull();
  });

  it('answers 404 for a date of another event, and checks nobody in', async () => {
    const host = await actors.user();
    const { eventId } = await arrange(host);
    const elsewhere = await arrange(host);

    await checkIn(host, eventId, elsewhere.date.id).expect(404);

    expect(await checkInsOf(elsewhere.date.id)).toEqual([]);
    expect((await liveColumnsOf(elsewhere.date.id)).openedAt).toBeNull();
  });

  it('lets a host undo a check-in: 200, the list no longer has it, and the date it opened stays live', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);
    const made = await checkedIn(participant, eventId, date.id);
    const own = await checkedIn(host, eventId, date.id);
    expect((await listed(host, eventId, date.id)).checkIns.map(({ id }) => id)).toEqual([made.id, own.id]);

    const undone = checkInEnvelope(
      await undo(host, eventId, date.id, made.id).expect(200),
      'DELETE /api/events/:eventId/occurrences/:occurrenceId/check-ins/:checkInId',
    );

    expect(undone).toEqual(expect.objectContaining({ id: made.id, attendeeId }));
    expect(await listed(host, eventId, date.id)).toEqual({
      checkIns: [expect.objectContaining({ id: own.id })],
      total: 1,
    });
    expect((await dateReadBy(host, eventId, date.id)).liveState).toBe('Live');
    expect((await liveColumnsOf(date.id)).openedAt).toEqual(new Date(made.checkedInAt));

    // Undone, the attendee can be checked in again, and the check-in is gone.
    expect((await undo(host, eventId, date.id, made.id).expect(404)).body.code).toBe('CHECK_IN_NOT_FOUND');
    await checkedIn(participant, eventId, date.id);
  });

  it('refuses a participant undoing a check-in, their own included, and a host of another event', async () => {
    const host = await actors.user();
    const otherHost = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    await arrange(otherHost);
    await inviteAndAccept(baseUrl, host, participant, eventId);
    const made = await checkedIn(participant, eventId, date.id);

    await undo(participant, eventId, date.id, made.id).expect(403);
    await undo(otherHost, eventId, date.id, made.id).expect(403);

    expect(await checkInsOf(date.id)).toEqual([expect.objectContaining({ id: made.id })]);
  });

  // An ended date takes no change but a play: a check-in and an undo alike
  // go through the shared guard, and a host's reopening is the way back
  // (#1747, #1748).
  it('refuses a check-in and an undo once a host has ended the date with OCCURRENCE_ENDED, and takes the undo once a host reopens it', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const late = await actors.user();
    const { eventId, date } = await arrange(host);
    await inviteAndAccept(baseUrl, host, participant, eventId);
    const { attendeeId: lateId } = await inviteAndAccept(baseUrl, host, late, eventId);
    const made = await checkedIn(participant, eventId, date.id);
    await act(host, eventId, date.id, 'end').expect(201);

    const own = await checkIn(late, eventId, date.id).expect(400);
    const byHost = await checkIn(host, eventId, date.id, lateId).expect(400);

    expect(own.body.code).toBe('OCCURRENCE_ENDED');
    expect(byHost.body.code).toBe('OCCURRENCE_ENDED');
    expect(await checkInsOf(date.id)).toEqual([expect.objectContaining({ id: made.id })]);

    const undoAfterEnd = await undo(host, eventId, date.id, made.id).expect(400);
    expect(undoAfterEnd.body.code).toBe('OCCURRENCE_ENDED');
    expect(await checkInsOf(date.id)).toEqual([expect.objectContaining({ id: made.id })]);

    await act(host, eventId, date.id, 'reopen').expect(201);
    await undo(host, eventId, date.id, made.id).expect(200);
    expect(await checkInsOf(date.id)).toEqual([]);
  });

  // A date nobody opened can't go live once its opening window has closed,
  // so it takes no first check-in either. No route schedules a date that far
  // back, so the date is moved in the database.
  it('refuses a check-in to a date nobody opened once its window has closed with CHECK_IN_TOO_LATE, saying when it closed', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);
    const endDate = new Date(Date.now() - 13 * HOUR_MS);
    await db.client.eventOccurrence.update({
      where: { id: date.id },
      data: { startDate: new Date(endDate.getTime() - 4 * HOUR_MS), endDate },
    });
    const closesAt = new Date(endDate.getTime() + 12 * HOUR_MS).toISOString();

    const own = await checkIn(participant, eventId, date.id).expect(400);
    const byHost = await checkIn(host, eventId, date.id, attendeeId).expect(400);

    expect(own.body).toMatchObject({ code: 'CHECK_IN_TOO_LATE', closesAt });
    expect(byHost.body).toMatchObject({ code: 'CHECK_IN_TOO_LATE', closesAt });
    expect(await checkInsOf(date.id)).toEqual([]);
    expect((await liveColumnsOf(date.id)).openedAt).toBeNull();
  });

  // A date cancelled while it was live did happen, and ended with its cancel.
  // One cancelled before anyone opened it never went live (#1747).
  it('refuses a check-in to a date cancelled while live with OCCURRENCE_ENDED, and to one cancelled before it was live with OCCURRENCE_NOT_CONFIRMED', async () => {
    const host = await actors.user();
    const cancel = (eventId: string, occurrenceId: string) =>
      request(baseUrl)
        .post(`${EVENTS_PATH}/${eventId}/occurrences/${occurrenceId}/cancel`)
        .set(host.headers)
        .send({})
        .expect(201);
    const wasLive = await arrange(host);
    await act(host, wasLive.eventId, wasLive.date.id, 'open').expect(201);
    await cancel(wasLive.eventId, wasLive.date.id);
    const neverLive = await arrange(host);
    await cancel(neverLive.eventId, neverLive.date.id);

    const ended = await checkIn(host, wasLive.eventId, wasLive.date.id).expect(400);
    const notConfirmed = await checkIn(host, neverLive.eventId, neverLive.date.id).expect(400);

    expect(ended.body.code).toBe('OCCURRENCE_ENDED');
    expect(ended.body.message).toContain('cancelled');
    expect(notConfirmed.body).toMatchObject({ code: 'OCCURRENCE_NOT_CONFIRMED', state: OccurrenceStatus.Cancelled });
    expect(await checkInsOf(wasLive.date.id)).toEqual([]);
    expect(await checkInsOf(neverLive.date.id)).toEqual([]);
  });

  // An event's cancel moves its Confirmed dates to Cancelled under the same
  // lock, so the date's status alone answers: a date nobody had opened never
  // went live, and is not confirmed (#795, #1747, #1748).
  it('refuses a self check-in and a host check-in once the event is cancelled with OCCURRENCE_NOT_CONFIRMED', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const late = await actors.user();
    const { eventId, date } = await arrange(host);
    await inviteAndAccept(baseUrl, host, participant, eventId);
    const { attendeeId: lateId } = await inviteAndAccept(baseUrl, host, late, eventId);
    await request(baseUrl).post(`${EVENTS_PATH}/${eventId}/cancel`).set(host.headers).send({}).expect(200);

    const own = await checkIn(participant, eventId, date.id).expect(400);
    const byHost = await checkIn(host, eventId, date.id, lateId).expect(400);

    expect(own.body).toMatchObject({ code: 'OCCURRENCE_NOT_CONFIRMED', state: OccurrenceStatus.Cancelled });
    expect(byHost.body).toMatchObject({ code: 'OCCURRENCE_NOT_CONFIRMED', state: OccurrenceStatus.Cancelled });
    expect(await checkInsOf(date.id)).toEqual([]);
    expect((await liveColumnsOf(date.id)).openedAt).toBeNull();
  });

  // Only Not attending stops an attendee checking themselves in (#680): one
  // who hasn't answered, whose RSVP is Invited, checks in like one attending.
  // No route adds a registered user as Invited, since each joins by accepting
  // an invite, so the attendee moves their answer back to Invited.
  it('lets an attendee whose RSVP is Invited check themselves in: 201', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);
    await request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(participant.headers)
      .send({ status: EventParticipationStatus.Invited })
      .expect(200);

    const made = await checkedIn(participant, eventId, date.id);

    expect(made).toEqual(
      expect.objectContaining({
        attendeeId,
        checkedInById: participant.user.id,
        attendee: expect.objectContaining({ status: EventParticipationStatus.Invited }),
      }),
    );
  });

  // Until each date has its own RSVP (#680), the event's RSVP decides, and it
  // stops only the attendee themselves.
  it('refuses an attendee whose RSVP is Not attending checking themselves in with CHECK_IN_NOT_ATTENDING, and lets a host check them in', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);
    await request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(participant.headers)
      .send({ status: EventParticipationStatus.NotAttending })
      .expect(200);

    const refused = await checkIn(participant, eventId, date.id).expect(400);

    expect(refused.body).toMatchObject({
      code: 'CHECK_IN_NOT_ATTENDING',
      state: EventParticipationStatus.NotAttending,
    });
    expect(await checkInsOf(date.id)).toEqual([]);

    const made = await checkedIn(host, eventId, date.id, attendeeId);
    expect(made.attendee).toEqual(expect.objectContaining({ status: EventParticipationStatus.NotAttending }));
  });

  // A removal keeps the attendee's row, and the check-ins made before it:
  // who came stays true. It takes their event role, so they check in nowhere.
  it('refuses a host checking in a removed attendee with CHECK_IN_ATTENDEE_REMOVED, and keeps their earlier check-in listed', async () => {
    const host = await actors.user();
    const leaver = await actors.user();
    const { eventId, date } = await arrange(host, {
      schedulingMode: EventSchedulingMode.MultiDay,
      occurrences: [
        { startDate: hoursFromNow(1), endDate: hoursFromNow(5) },
        { startDate: hoursFromNow(2), endDate: hoursFromNow(6) },
      ],
    });
    const second = await db.client.eventOccurrence.findFirstOrThrow({ where: { eventId, id: { not: date.id } } });
    const { attendeeId } = await inviteAndAccept(baseUrl, host, leaver, eventId);
    const earlier = await checkedIn(leaver, eventId, date.id);
    await request(baseUrl)
      .delete(`${attendeesPath(eventId)}/${attendeeId}`)
      .set(host.headers)
      .expect(200);

    const refused = await checkIn(host, eventId, second.id, attendeeId).expect(400);

    expect(refused.body.code).toBe('CHECK_IN_ATTENDEE_REMOVED');
    await checkIn(leaver, eventId, second.id).expect(403);
    expect(await checkInsOf(second.id)).toEqual([]);
    expect(await listed(host, eventId, date.id)).toEqual({
      checkIns: [expect.objectContaining({ id: earlier.id, attendee: expect.objectContaining({ id: attendeeId }) })],
      total: 1,
    });
  });

  // Check-ins are read as widely as the attendee list: every event role,
  // spectators included, and the members of the event's household (#1748).
  it('lists a date’s check-ins, in the order they were made, to a spectator and to a household member, and refuses a stranger', async () => {
    const owner = await actors.user();
    const member = await actors.user();
    const spectator = await actors.user();
    const participant = await actors.user();
    const stranger = await actors.user();
    const { household } = await actors.householdWithMembers({
      owner,
      members: [{ actor: member, role: SystemRole.HouseholdMember }],
    });
    const { eventId, date } = await arrange(owner, { householdId: household.id });
    await inviteAndAccept(baseUrl, owner, spectator, eventId, SystemRole.EventSpectator);
    const { attendeeId } = await inviteAndAccept(baseUrl, owner, participant, eventId);
    const first = await checkedIn(participant, eventId, date.id);
    const second = await checkedIn(owner, eventId, date.id);

    const expected = {
      checkIns: [
        expect.objectContaining({
          id: first.id,
          attendeeId,
          checkedInById: participant.user.id,
          attendee: expect.objectContaining({ id: attendeeId }),
        }),
        expect.objectContaining({ id: second.id, checkedInById: owner.user.id }),
      ],
      total: 2,
    };

    expect(await listed(spectator, eventId, date.id)).toEqual(expected);
    expect(await listed(member, eventId, date.id)).toEqual(expected);
    await list(stranger, eventId, date.id).expect(403);
  });

  // The route's check passes for an attendee of any event, and the read's
  // ceiling, bound to the events they attend, serves them no row of this one.
  it('serves an attendee of another event none of this date’s check-ins', async () => {
    const host = await actors.user();
    const otherHost = await actors.user();
    const { eventId, date } = await arrange(host);
    await arrange(otherHost);
    await checkedIn(host, eventId, date.id);

    expect(await listed(otherHost, eventId, date.id)).toEqual({ checkIns: [], total: 0 });

    // Control: the event's own host reads it.
    expect((await listed(host, eventId, date.id)).total).toBe(1);
  });

  // A check-in is a record of its own: the RSVP stays whatever the attendee
  // answered, and when they answered it (#1746).
  it('leaves the attendee’s RSVP as it was', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);
    await request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(participant.headers)
      .send({ status: EventParticipationStatus.Maybe })
      .expect(200);
    const rsvp = () =>
      db.client.eventAttendee.findUniqueOrThrow({
        where: { id: attendeeId },
        select: { status: true, rsvpDate: true, updatedAt: true },
      });
    const before = await rsvp();
    expect(before.status).toBe(EventParticipationStatus.Maybe);

    const made = await checkedIn(participant, eventId, date.id);
    expect(await rsvp()).toEqual(before);

    await undo(host, eventId, date.id, made.id).expect(200);
    expect(await rsvp()).toEqual(before);
  });

  // Check-ins share the event's lock, so three first check-ins run side by
  // side. The stamp that makes the date live matches only a date nobody has
  // opened, so one of them opens it and the other two change nothing: one
  // `openedAt`, one open in the audit log (#1748).
  //
  // The audit listener writes after each response. So the spec waits for the
  // audit entry of a later change to the same date, the host's end, and for
  // the three check-ins' own, before it counts the opens: a second open
  // would have been written by then.
  it('makes the date live once when three attendees check in at the same moment', async () => {
    const host = await actors.user();
    const second = await actors.user();
    const third = await actors.user();
    const { eventId, date } = await arrange(host);
    await inviteAndAccept(baseUrl, host, second, eventId);
    await inviteAndAccept(baseUrl, host, third, eventId);

    const responses = await Promise.all([host, second, third].map((actor) => checkIn(actor, eventId, date.id)));

    expect(responses.map((response) => response.status)).toEqual([201, 201, 201]);
    const made = responses.map((response) =>
      checkInEnvelope(response, 'POST /api/events/:eventId/occurrences/:occurrenceId/check-ins'),
    );
    expect(await checkInsOf(date.id)).toHaveLength(3);
    const { openedAt, openedById } = await liveColumnsOf(date.id);
    expect(openedById).toBeNull();
    // The date went live at the check-in that opened it.
    expect(made.map((checkedIn) => checkedIn.checkedInAt)).toContain(openedAt?.toISOString());

    await act(host, eventId, date.id, 'end').expect(201);
    // The audit listener writes each entry on its own, so the end's landing
    // doesn't mean the open's has: wait for the open too (#1748).
    await pollUntil(
      async () => {
        const [ended, opened, created] = await Promise.all([
          db.client.auditLog.count({
            where: { event: 'event.occurrence.ended', subject: ResourceType.EventOccurrence, subjectId: date.id },
          }),
          db.client.auditLog.count({
            where: { event: 'event.occurrence.opened', subject: ResourceType.EventOccurrence, subjectId: date.id },
          }),
          db.client.auditLog.count({
            where: {
              event: 'event.check_in.created',
              subject: ResourceType.EventCheckIn,
              subjectId: { in: made.map(({ id }) => id) },
            },
          }),
        ]);

        return ended === 1 && opened >= 1 && created === 3 ? true : undefined;
      },
      {
        description: `the audit entries for the three check-ins to date ${date.id}, its open and its end`,
        timeoutMs: AUDIT_ROW_LANDS_MS,
      },
    );

    const opens = await db.client.auditLog.findMany({
      where: { event: 'event.occurrence.opened', subject: ResourceType.EventOccurrence, subjectId: date.id },
    });
    expect(opens.map((open) => open.payload)).toEqual([
      {
        before: expect.objectContaining({ id: date.id, openedAt: null }),
        after: expect.objectContaining({ id: date.id, openedAt: openedAt?.toISOString() }),
      },
    ]);
  });

  // Nothing listens for a check-in but the audit log, which keeps each one
  // and each undo, and the open the first check-in caused (#1748).
  it('records the check-in, the open it caused and its undo in the audit log', async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const { eventId, date } = await arrange(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    const made = await checkedIn(participant, eventId, date.id);
    await undo(host, eventId, date.id, made.id).expect(200);

    const names = ['event.check_in.created', 'event.check_in.undone'];
    const rows = await pollUntil(
      async () => {
        const found = await db.client.auditLog.findMany({
          where: { event: { in: names }, subject: ResourceType.EventCheckIn, subjectId: made.id },
          orderBy: { occurredAt: 'asc' },
        });

        return found.length === names.length ? found : undefined;
      },
      { description: `the audit entries for check-in ${made.id}`, timeoutMs: AUDIT_ROW_LANDS_MS },
    );

    expect(rows.map((row) => [row.event, row.action, row.actorUserId])).toEqual([
      ['event.check_in.created', 'create', participant.user.id],
      ['event.check_in.undone', 'delete', host.user.id],
    ]);
    const snapshot = expect.objectContaining({
      id: made.id,
      occurrenceId: date.id,
      attendeeId,
      checkedInAt: made.checkedInAt,
      checkedInById: participant.user.id,
    });
    expect(rows[0].payload).toEqual({ before: null, after: snapshot });
    expect(rows[1].payload).toEqual({ before: snapshot, after: null });

    const [opened] = await pollUntil(
      async () => {
        const found = await db.client.auditLog.findMany({
          where: { event: 'event.occurrence.opened', subject: ResourceType.EventOccurrence, subjectId: date.id },
        });

        return found.length > 0 ? found : undefined;
      },
      { description: `the audit entry for the open of date ${date.id}`, timeoutMs: AUDIT_ROW_LANDS_MS },
    );

    expect([opened.action, opened.actorUserId]).toEqual(['update', participant.user.id]);
    expect(opened.payload).toEqual({
      before: expect.objectContaining({ id: date.id, openedAt: null }),
      after: expect.objectContaining({ id: date.id, openedAt: made.checkedInAt }),
    });
  });
});
