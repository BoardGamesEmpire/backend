import { EventSchedulingMode, EventStatus, OccurrenceStatus, Reach, ResourceType, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { hoursFromNow } from './event-fixtures';
import { inviteAndAccept } from './event-join';
import { BROWSE_PATH, createEventClient, EVENTS_PATH } from './event-request';
import type { EventOccurrenceWire } from './event-wire';
import { eventEnvelope, listEventsEnvelope, occurrenceEnvelope } from './event-wire';

const HOUR_MS = 60 * 60 * 1000;

/**
 * A host opens, ends and reopens a date of an event, over the real routes
 * (#1747).
 *
 * Events are created through `POST /api/events`, in the Fixed scheduling mode
 * unless a test says otherwise, so the one date each is created with is
 * Confirmed and the creator hosts it. Whether a date is live, and until when,
 * is worked out on each read from the row, the clock and the server's
 * `liveDateAutoEndHours`, so each answer below is checked against those.
 */
describe('opening, ending and reopening a date (#1747)', () => {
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

  type LiveAction = 'open' | 'end' | 'reopen';

  const act = (actor: AuthenticatedActor, eventId: string, occurrenceId: string, action: LiveAction) =>
    request(baseUrl).post(`${EVENTS_PATH}/${eventId}/occurrences/${occurrenceId}/${action}`).set(actor.headers);

  /** The date `action` answers with, failing the test unless it answers 201. */
  const acted = async (
    actor: AuthenticatedActor,
    eventId: string,
    occurrenceId: string,
    action: LiveAction,
  ): Promise<EventOccurrenceWire> =>
    occurrenceEnvelope(
      await act(actor, eventId, occurrenceId, action).expect(201),
      `POST /api/events/:eventId/occurrences/:occurrenceId/${action}`,
    );

  /** An event `host` creates with one date, Confirmed unless the mode is Poll, starting `startsIn` hours from now. */
  const arrange = async (
    host: AuthenticatedActor,
    { startsIn = 1, runs = 4, ...body }: { [key: string]: unknown; runs?: number; startsIn?: number } = {},
  ) => {
    const eventId = await createdEventId(host, {
      schedulingMode: EventSchedulingMode.Fixed,
      occurrences: [{ startDate: hoursFromNow(startsIn), endDate: hoursFromNow(startsIn + runs) }],
      ...body,
    });
    const date = await db.client.eventOccurrence.findFirstOrThrow({ where: { eventId } });

    return { eventId, date };
  };

  /**
   * The server's hours a live date runs on its own. Read rather than assumed:
   * the settings row is kept between spec files, and its default is 12.
   */
  const autoEndHours = async () =>
    (await db.client.systemSetting.findFirst({ select: { liveDateAutoEndHours: true } }))?.liveDateAutoEndHours ?? 12;

  const ms = (iso: string | null) => (iso === null ? null : new Date(iso).getTime());

  const liveColumnsOf = (id: string) =>
    db.client.eventOccurrence.findUniqueOrThrow({
      where: { id },
      select: { openedAt: true, openedById: true, endedAt: true, reopenedAt: true },
    });

  // The date starts after it went live, so the hours count from its start (#1747).
  it('opens a Confirmed date that starts in an hour: it is Live until the later of its end and the setting’s hours after its start', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);
    const hours = await autoEndHours();

    const opened = await acted(host, eventId, date.id, 'open');

    expect(opened.liveState).toBe('Live');
    expect(opened.openedAt).not.toBeNull();
    expect(ms(opened.endsAt)).toBe(
      Math.max(
        date.endDate?.getTime() ?? 0,
        Math.max(ms(opened.openedAt) ?? 0, date.startDate?.getTime() ?? 0) + hours * HOUR_MS,
      ),
    );
    expect(await liveColumnsOf(date.id)).toEqual(
      expect.objectContaining({ openedAt: new Date(opened.openedAt ?? ''), openedById: host.user.id }),
    );

    // A read made after agrees with the answer.
    const read = occurrenceEnvelope(
      await request(baseUrl).get(`${EVENTS_PATH}/${eventId}/occurrences/${date.id}`).set(host.headers).expect(200),
      'GET /api/events/:eventId/occurrences/:occurrenceId',
    );
    expect(read).toEqual(expect.objectContaining({ liveState: 'Live', endsAt: opened.endsAt }));
  });

  it.each([
    ['co-host', SystemRole.EventCoHost],
    ['organizer', SystemRole.EventOrganizer],
  ] as const)('lets an event %s open a date', async (_label, role) => {
    const host = await actors.user();
    const delegate = await actors.user();
    const { eventId, date } = await arrange(host);
    await inviteAndAccept(baseUrl, host, delegate, eventId, role);

    const opened = await acted(delegate, eventId, date.id, 'open');

    expect(opened.liveState).toBe('Live');
    expect((await liveColumnsOf(date.id)).openedById).toBe(delegate.user.id);
  });

  // An event moderator edits and cancels a date, but keeps to the chat on the
  // night (#1746), so neither grant opens one.
  it.each([
    ['participant', SystemRole.EventParticipant],
    ['moderator', SystemRole.EventModerator],
  ] as const)('refuses an event %s opening a date, and leaves it not open', async (_label, role) => {
    const host = await actors.user();
    const attendee = await actors.user();
    const { eventId, date } = await arrange(host);
    await inviteAndAccept(baseUrl, host, attendee, eventId, role);

    await act(attendee, eventId, date.id, 'open').expect(403);
    expect((await liveColumnsOf(date.id)).openedAt).toBeNull();

    // Control: the host opens the same date.
    await acted(host, eventId, date.id, 'open');
  });

  // No household variant: a household's owners and admins gain nothing on the
  // night (#1746). The owner hosts an event of their own, so the route's check
  // passes, and the write's ceiling, bound to the events they host, refuses.
  it("refuses a household owner opening a date of the household's event they don't host, and lets them open their own", async () => {
    const owner = await actors.user();
    const member = await actors.user();
    const { household } = await actors.householdWithMembers({
      owner,
      members: [{ actor: member, role: SystemRole.HouseholdMember }],
    });
    const { eventId, date } = await arrange(member, { householdId: household.id });
    const own = await arrange(owner);

    await act(owner, eventId, date.id, 'open').expect(403);
    expect((await liveColumnsOf(date.id)).openedAt).toBeNull();

    // Control: the same owner opens the date of the event they host.
    expect((await acted(owner, own.eventId, own.date.id, 'open')).liveState).toBe('Live');
  });

  // The route's check passes for a host of any event; the date's own ceiling
  // is decided before its state, so a host of another event learns nothing of
  // whether this date is live: 403, never OCCURRENCE_ALREADY_LIVE (#1747).
  it('refuses a host of another event opening, ending or reopening a live date with 403, before anything about its state', async () => {
    const host = await actors.user();
    const otherHost = await actors.user();
    const { eventId, date } = await arrange(host);
    await arrange(otherHost);
    const opened = await acted(host, eventId, date.id, 'open');

    for (const action of ['open', 'end', 'reopen'] as const) {
      const refused = await act(otherHost, eventId, date.id, action).expect(403);
      expect(String(refused.body.code ?? '')).not.toMatch(/^OCCURRENCE_/);
    }

    expect(await liveColumnsOf(date.id)).toEqual(
      expect.objectContaining({ openedAt: new Date(opened.openedAt ?? ''), endedAt: null, reopenedAt: null }),
    );

    // Control: the same open from the date's own host is the 400 the other
    // host was kept from learning.
    expect((await act(host, eventId, date.id, 'open').expect(400)).body.code).toBe('OCCURRENCE_ALREADY_LIVE');
  });

  it('refuses opening a live date with OCCURRENCE_ALREADY_LIVE, leaving when it went live', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);
    const opened = await acted(host, eventId, date.id, 'open');

    const refused = await act(host, eventId, date.id, 'open').expect(400);

    expect(refused.body.code).toBe('OCCURRENCE_ALREADY_LIVE');
    expect((await liveColumnsOf(date.id)).openedAt).toEqual(new Date(opened.openedAt ?? ''));
  });

  it('refuses opening a date that starts in two days with OCCURRENCE_OPEN_TOO_EARLY, saying when it can be opened', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host, { startsIn: 48 });

    const refused = await act(host, eventId, date.id, 'open').expect(400);

    expect(refused.body.code).toBe('OCCURRENCE_OPEN_TOO_EARLY');
    expect(refused.body.opensAt).toBe(new Date((date.startDate?.getTime() ?? 0) - 12 * HOUR_MS).toISOString());
    expect((await liveColumnsOf(date.id)).openedAt).toBeNull();
  });

  it('refuses opening a Proposed date with OCCURRENCE_NOT_CONFIRMED, naming its status', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host, { schedulingMode: EventSchedulingMode.Poll });
    expect(date.status).toBe(OccurrenceStatus.Proposed);

    const refused = await act(host, eventId, date.id, 'open').expect(400);

    expect(refused.body).toMatchObject({ code: 'OCCURRENCE_NOT_CONFIRMED', state: OccurrenceStatus.Proposed });
    expect((await liveColumnsOf(date.id)).openedAt).toBeNull();
  });

  it('ends a live date, which then reads Ended when it was ended, and refuses ending it again with OCCURRENCE_ENDED', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);
    await acted(host, eventId, date.id, 'open');

    const ended = await acted(host, eventId, date.id, 'end');

    expect(ended.liveState).toBe('Ended');
    expect(ended.endedAt).not.toBeNull();
    expect(ended.endsAt).toBe(ended.endedAt);

    const refused = await act(host, eventId, date.id, 'end').expect(400);
    expect(refused.body.code).toBe('OCCURRENCE_ENDED');
    expect((await liveColumnsOf(date.id)).endedAt).toEqual(new Date(ended.endedAt ?? ''));
  });

  // A new time could make an ended date live again with no reopening on the
  // record, so an ended date refuses one, and takes any other edit (#1747).
  it('refuses moving the end of an ended date with OCCURRENCE_ENDED, and takes a new label', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);
    await acted(host, eventId, date.id, 'open');
    await acted(host, eventId, date.id, 'end');
    const patch = (body: object) =>
      request(baseUrl).patch(`${EVENTS_PATH}/${eventId}/occurrences/${date.id}`).set(host.headers).send(body);

    const refused = await patch({ endDate: hoursFromNow(30) }).expect(400);

    expect(refused.body.code).toBe('OCCURRENCE_ENDED');
    expect((await db.client.eventOccurrence.findUniqueOrThrow({ where: { id: date.id } })).endDate).toEqual(
      date.endDate,
    );

    const relabelled = occurrenceEnvelope(
      await patch({ label: 'Recap' }).expect(200),
      'PATCH /api/events/:eventId/occurrences/:occurrenceId',
    );
    expect(relabelled.liveState).toBe('Ended');
  });

  // An archived event is put away: none of its dates goes live (#1747).
  it('refuses opening a date of an archived event with EVENT_ARCHIVED, leaving it not open', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);
    await db.client.event.update({ where: { id: eventId }, data: { archivedAt: new Date() } });

    const refused = await act(host, eventId, date.id, 'open').expect(400);

    expect(refused.body.code).toBe('EVENT_ARCHIVED');
    expect((await liveColumnsOf(date.id)).openedAt).toBeNull();
  });

  it('reopens an ended date, Live for the setting’s hours from the reopening, and refuses reopening it again with OCCURRENCE_NOT_ENDED', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);
    const hours = await autoEndHours();
    await acted(host, eventId, date.id, 'open');
    await acted(host, eventId, date.id, 'end');
    const before = Date.now();

    const reopened = await acted(host, eventId, date.id, 'reopen');

    expect(reopened.liveState).toBe('Live');
    expect(reopened.endedAt).toBeNull();
    expect(ms(reopened.endsAt)).toBe((ms(reopened.reopenedAt) ?? 0) + hours * HOUR_MS);
    // About the setting's hours from now: the reopening is the clock's, not the client's.
    expect(ms(reopened.endsAt)).toBeGreaterThanOrEqual(before + hours * HOUR_MS - 60_000);
    expect(ms(reopened.endsAt)).toBeLessThanOrEqual(Date.now() + hours * HOUR_MS + 60_000);

    const refused = await act(host, eventId, date.id, 'reopen').expect(400);
    expect(refused.body.code).toBe('OCCURRENCE_NOT_ENDED');
  });

  it('reads the event as Ongoing while its date is live, before the date starts', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);
    const statusOf = async () =>
      eventEnvelope(
        await request(baseUrl).get(`${EVENTS_PATH}/${eventId}`).set(host.headers).expect(200),
        'GET /api/events/:id',
      ).status;

    // Control: before the open, the date is still ahead.
    expect(await statusOf()).not.toBe(EventStatus.Ongoing);

    await acted(host, eventId, date.id, 'open');

    expect(await statusOf()).toBe(EventStatus.Ongoing);
  });

  // The lists of upcoming events agree with the status: a date that is live
  // past its scheduled end keeps its event Ongoing, and on browse, which
  // pages upcoming events as the household and public lists do (#1747).
  it('keeps an event on browse, Ongoing, while its date is live past its scheduled end', async () => {
    const [host, viewer] = await Promise.all([actors.user(), actors.user()]);
    const { eventId, date } = await arrange(host, { reach: Reach.Public });
    await acted(host, eventId, date.id, 'open');
    const browsed = async () =>
      listEventsEnvelope(
        await request(baseUrl).get(`${BROWSE_PATH}?limit=100`).set(viewer.headers).expect(200),
        'GET /api/events/browse?limit=100',
      ).events.find(({ id }) => id === eventId);
    // Moved back in time on the row: started two hours ago, its scheduled end
    // an hour ago, opened at its start, so it runs the setting's hours.
    expect(await autoEndHours()).toBeGreaterThan(2);
    const movedBack = { startDate: hoursFromNow(-2), endDate: hoursFromNow(-1) };
    await db.client.eventOccurrence.update({
      where: { id: date.id },
      data: { ...movedBack, openedAt: movedBack.startDate },
    });

    expect((await browsed())?.status).toBe(EventStatus.Ongoing);

    // Control: once a host ends it, the date has passed and the event leaves.
    await acted(host, eventId, date.id, 'end');
    expect(await browsed()).toBeUndefined();
  });

  // A date with no start has no scheduled end, whatever its endDate column
  // holds, so it runs the setting's hours from its open and then leaves the
  // lists, as its state reads Ended (#1747).
  it('drops an event from browse once its date with no start has run the setting’s hours, even with an end ahead', async () => {
    const [host, viewer] = await Promise.all([actors.user(), actors.user()]);
    const { eventId, date } = await arrange(host, { reach: Reach.Public });
    await acted(host, eventId, date.id, 'open');
    const browsed = async () =>
      listEventsEnvelope(
        await request(baseUrl).get(`${BROWSE_PATH}?limit=100`).set(viewer.headers).expect(200),
        'GET /api/events/browse?limit=100',
      ).events.find(({ id }) => id === eventId);
    const hours = await autoEndHours();
    // The start taken off the row, its end two days ahead.
    await db.client.eventOccurrence.update({
      where: { id: date.id },
      data: { startDate: null, endDate: hoursFromNow(48) },
    });

    // Control: just opened, the date is live and keeps its event listed.
    expect((await browsed())?.status).toBe(EventStatus.Ongoing);

    // Opened more than the setting's hours ago, it has ended on its own.
    await db.client.eventOccurrence.update({ where: { id: date.id }, data: { openedAt: hoursFromNow(-(hours + 1)) } });

    expect(await browsed()).toBeUndefined();
  });

  // The row keeps only the latest of each, and the audit log keeps every one,
  // through the domain events (#1747).
  it('records each open, end and reopen in the audit log, with the live columns before and after', async () => {
    const host = await actors.user();
    const { eventId, date } = await arrange(host);

    await acted(host, eventId, date.id, 'open');
    await acted(host, eventId, date.id, 'end');
    await acted(host, eventId, date.id, 'reopen');

    const names = ['event.occurrence.opened', 'event.occurrence.ended', 'event.occurrence.reopened'];
    const rows = await pollUntil(
      async () => {
        const found = await db.client.auditLog.findMany({
          where: { event: { in: names }, subject: ResourceType.EventOccurrence, subjectId: date.id },
          orderBy: { occurredAt: 'asc' },
        });

        return found.length === names.length ? found : undefined;
      },
      { description: `the audit entries for date ${date.id}`, timeoutMs: AUDIT_ROW_LANDS_MS },
    );

    expect(rows.map((row) => [row.event, row.action, row.actorUserId])).toEqual(
      names.map((name) => [name, 'update', host.user.id]),
    );
    expect(rows[0].payload).toEqual({
      before: expect.objectContaining({ id: date.id, openedAt: null }),
      after: expect.objectContaining({ id: date.id, openedAt: expect.any(String) }),
    });
  });
});
