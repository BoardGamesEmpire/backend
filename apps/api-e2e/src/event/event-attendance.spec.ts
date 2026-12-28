import { EventParticipationStatus, Reach, ResourceType, SystemRole } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { befriend, createActors } from '@bge/testing-e2e';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { auditRowsDuring } from './event-audit';
import { inviteAndAccept } from './event-join';
import { attendeesPath, BROWSE_PATH, createEventClient, EVENTS_PATH } from './event-request';
import type { EventAttendanceWire, EventDetailWire, EventReadWire } from './event-wire';
import { eventDetailEnvelope, listAttendeesEnvelope, listEventsEnvelope } from './event-wire';

/**
 * `attendance` over the real routes (#867): how the acting user attends each
 * event they read. It comes from a read of its own, under the attendee ceiling, and
 * only the real CASL extension enforces a deny-all ceiling, so the API key case
 * below is the one no unit test can stand in for.
 *
 * The attendee ids are read back from `GET /api/events/:eventId/attendees`, so
 * each case compares against the row the attendee routes serve.
 */
describe("the acting user's attendance on event reads (#867)", () => {
  const baseUrl = requireBaseUrl(process.env);

  /** The standing in an event chat no message was sent in (#1550). */
  const NOTHING_SAID = { lastReadSequence: 0, unreadCount: 0, chatMutedAt: null } as const;

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const { createdEventId, listAttendees } = createEventClient(baseUrl);

  /** `caller`'s row for `eventId` on the first page of `path`, failing the test if it isn't listed. */
  const listedRow = async (caller: Caller, path: string, eventId: string): Promise<EventReadWire> => {
    const { events } = listEventsEnvelope(
      await request(baseUrl).get(`${path}?limit=100`).set(caller.headers).expect(200),
      `GET ${path}?limit=100`,
    );
    const row = events.find(({ id }) => id === eventId);

    if (row === undefined) {
      throw new Error(`event ${eventId} is not on the page ${path} served`);
    }

    return row;
  };

  const attendanceOnList = async (caller: Caller, eventId: string) =>
    (await listedRow(caller, EVENTS_PATH, eventId)).attendance;

  const readDetail = async (caller: Caller, eventId: string): Promise<EventDetailWire> =>
    eventDetailEnvelope(
      await request(baseUrl).get(`${EVENTS_PATH}/${eventId}`).set(caller.headers).expect(200),
      'GET /api/events/:id',
    );

  /** The id of `actor`'s attendee row, as `reader` is served it by the attendee routes. */
  const attendeeIdOf = async (reader: AuthenticatedActor, eventId: string, actor: AuthenticatedActor) => {
    const { attendees } = listAttendeesEnvelope(
      await listAttendees(reader, eventId, { limit: 100 }).expect(200),
      'GET /api/events/:eventId/attendees',
    );
    const row = attendees.find(({ userId }) => userId === actor.user.id);

    if (row === undefined) {
      throw new Error(`user ${actor.user.id} has no attendee row on event ${eventId}`);
    }

    return row.id;
  };

  /** Seats `attendee` as a participant who accepted the host's invite, so `Attending` and dated (#742, #1027). */
  const seatByInvite = async (host: AuthenticatedActor, eventId: string, attendee: AuthenticatedActor) =>
    (await inviteAndAccept(baseUrl, host, attendee, eventId)).attendeeId;

  const rsvp = (actor: AuthenticatedActor, eventId: string, attendeeId: string, status: EventParticipationStatus) =>
    request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(actor.headers)
      .send({ status })
      .expect(200);

  it('tells a host how they attend, on the list row', async () => {
    const host = await actors.user();
    const eventId = await createdEventId(host);

    expect(await attendanceOnList(host, eventId)).toEqual<EventAttendanceWire>({
      attendeeId: await attendeeIdOf(host, eventId, host),
      status: EventParticipationStatus.Attending,
      role: SystemRole.EventHost,
      // Creating an event makes its host an attendee who has answered (#1027).
      rsvpDate: expect.any(String),
      chat: NOTHING_SAID,
    });
  });

  // Each read after a write shows the write, so no list row is stale. Every
  // answer dates the attendance (#1027).
  it("follows an attendee's RSVP on the list row, from the accept that seated them", async () => {
    const [host, seated] = await Promise.all([actors.user(), actors.user()]);
    const eventId = await createdEventId(host);
    const attendeeId = await seatByInvite(host, eventId, seated);

    // Accepting is an answer, dated (#742).
    expect(await attendanceOnList(seated, eventId)).toEqual<EventAttendanceWire>({
      attendeeId,
      status: EventParticipationStatus.Attending,
      role: SystemRole.EventParticipant,
      rsvpDate: expect.any(String),
      chat: NOTHING_SAID,
    });

    await rsvp(seated, eventId, attendeeId, EventParticipationStatus.Maybe);

    const maybe = await attendanceOnList(seated, eventId);
    expect(maybe).toEqual<EventAttendanceWire>({
      attendeeId,
      status: EventParticipationStatus.Maybe,
      role: SystemRole.EventParticipant,
      rsvpDate: expect.any(String),
      chat: NOTHING_SAID,
    });

    await rsvp(seated, eventId, attendeeId, EventParticipationStatus.Attending);

    const attending = await attendanceOnList(seated, eventId);
    expect(attending).toEqual<EventAttendanceWire>({
      attendeeId,
      status: EventParticipationStatus.Attending,
      role: SystemRole.EventParticipant,
      rsvpDate: expect.any(String),
      chat: NOTHING_SAID,
    });
    // A changed answer is a new answer, dated when it was given.
    expect(Date.parse(attending?.rsvpDate ?? '')).toBeGreaterThan(Date.parse(maybe?.rsvpDate ?? ''));
  });

  it('a resent answer and a notes-only edit leave rsvpDate where it was (#1027)', async () => {
    const [host, seated] = await Promise.all([actors.user(), actors.user()]);
    const eventId = await createdEventId(host);
    const attendeeId = await seatByInvite(host, eventId, seated);
    const dateOnList = async () => (await attendanceOnList(seated, eventId))?.rsvpDate;

    // Accepting answered Attending, and dated it (#742).
    const answered = await dateOnList();
    expect(answered).toEqual(expect.any(String));

    await rsvp(seated, eventId, attendeeId, EventParticipationStatus.Attending);
    expect(await dateOnList()).toBe(answered);

    await request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(seated.headers)
      .send({ status: EventParticipationStatus.Attending, notes: 'bringing snacks' })
      .expect(200);
    expect(await dateOnList()).toBe(answered);
  });

  it('a move back to Invited clears rsvpDate (#1027)', async () => {
    const [host, seated] = await Promise.all([actors.user(), actors.user()]);
    const eventId = await createdEventId(host);
    const attendeeId = await seatByInvite(host, eventId, seated);

    await rsvp(seated, eventId, attendeeId, EventParticipationStatus.Maybe);
    await rsvp(seated, eventId, attendeeId, EventParticipationStatus.Invited);

    expect(await attendanceOnList(seated, eventId)).toEqual<EventAttendanceWire>({
      attendeeId,
      status: EventParticipationStatus.Invited,
      role: SystemRole.EventParticipant,
      rsvpDate: null,
      chat: NOTHING_SAID,
    });
  });

  it('an RSVP sent again unchanged records no audit entry and leaves the row unwritten, and a notes edit records one (#903)', async () => {
    const [host, seated] = await Promise.all([actors.user(), actors.user()]);
    const eventId = await createdEventId(host);
    // Accepting left them Attending (#742).
    const attendeeId = await seatByInvite(host, eventId, seated);
    const updatedAt = async () =>
      (await db.client.eventAttendee.findUniqueOrThrow({ where: { id: attendeeId }, select: { updatedAt: true } }))
        .updatedAt;
    const answeredAt = await updatedAt();

    const resent = await auditRowsDuring(baseUrl, db.client, seated, () =>
      rsvp(seated, eventId, attendeeId, EventParticipationStatus.Attending),
    );
    expect(resent.auditRows).toBe(0);
    expect(await updatedAt()).toEqual(answeredAt);

    const noted = await auditRowsDuring(baseUrl, db.client, seated, () =>
      request(baseUrl)
        .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
        .set(seated.headers)
        .send({ status: EventParticipationStatus.Attending, notes: 'bringing snacks' })
        .expect(200),
    );
    expect(noted.auditRows).toBe(1);
  });

  it('gives each attendee their own row of the same event, never the other one', async () => {
    const [host, seated] = await Promise.all([actors.user(), actors.user()]);
    const eventId = await createdEventId(host);
    const seatedRowId = await seatByInvite(host, eventId, seated);
    const hostRowId = await attendeeIdOf(host, eventId, host);

    const asHost = await attendanceOnList(host, eventId);
    const asSeated = await attendanceOnList(seated, eventId);

    expect(hostRowId).not.toBe(seatedRowId);
    expect(asHost?.attendeeId).toBe(hostRowId);
    expect(asSeated?.attendeeId).toBe(seatedRowId);
  });

  describe('GET /api/events/:id', () => {
    it("gives an attendee their row, and a friend who doesn't attend null", async () => {
      const [host, seated, friend] = await Promise.all([actors.user(), actors.user(), actors.user()]);
      await befriend(db.client, host, friend);
      const eventId = await createdEventId(host, { reach: Reach.Friends });
      const attendeeId = await seatByInvite(host, eventId, seated);

      expect((await readDetail(seated, eventId)).attendance).toEqual<EventAttendanceWire>({
        attendeeId,
        status: EventParticipationStatus.Attending,
        role: SystemRole.EventParticipant,
        rsvpDate: expect.any(String),
        chat: NOTHING_SAID,
      });

      expect((await readDetail(friend, eventId)).attendance).toBeNull();
    });

    // A removal keeps the row, so the read has to filter it out. Accepting a
    // new invite clears `removedAt`, so the same row comes back (#551, #742).
    it('gives a removed attendee of a Public event null, and their row again once re-added', async () => {
      const [host, attendee] = await Promise.all([actors.user(), actors.user()]);
      const eventId = await createdEventId(host, { reach: Reach.Public });
      const attendeeId = await seatByInvite(host, eventId, attendee);
      expect((await readDetail(attendee, eventId)).attendance?.attendeeId).toBe(attendeeId);

      await request(baseUrl)
        .delete(`${attendeesPath(eventId)}/${attendeeId}`)
        .set(host.headers)
        .expect(200);

      expect((await readDetail(attendee, eventId)).attendance).toBeNull();

      await seatByInvite(host, eventId, attendee);

      expect((await readDetail(attendee, eventId)).attendance?.attendeeId).toBe(attendeeId);
    });
  });

  // Its scope leaves out every event the acting user has a row on, so the read finds
  // nothing. The key stays, so the row is still a `GET /events` row.
  it('serves `attendance` as null on GET /api/events/browse', async () => {
    const [host, viewer] = await Promise.all([actors.user(), actors.user()]);
    const startDate = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const eventId = await createdEventId(host, { reach: Reach.Public, occurrences: [{ startDate }] });

    const row = await listedRow(viewer, BROWSE_PATH, eventId);

    expect(row).toHaveProperty('attendance', null);
  });

  /**
   * The ceiling is what keeps a key with no read on attendees from reading the
   * key owner's row, and a deny-all ceiling is enforced only by the real extension,
   * in a top-level `where` (#559). A key scope keeps its permission's
   * conditions, rendered where the key's owner holds the permission (#266), so
   * the key reads the event through `read:event:participant`, which its owner
   * holds as the event's host. `read:event` is a staff grant a user doesn't
   * hold, and would give the key nothing.
   */
  describe('an API key', () => {
    const READ_EVENT = { slugs: ['read:event:participant'], resourceType: ResourceType.Event };
    const READ_ATTENDEE = { slugs: ['read:event_attendee'], resourceType: ResourceType.EventAttendee };

    it('with no read on attendees lists the event with null attendance, where the key owner gets the row', async () => {
      const owner = await actors.user();
      const eventId = await createdEventId(owner);
      const key = await mintApiKey(baseUrl, db.client, owner, READ_EVENT);

      // The control: the key owner's session gets the row the key doesn't.
      expect((await attendanceOnList(owner, eventId))?.attendeeId).toBe(await attendeeIdOf(owner, eventId, owner));

      expect(await attendanceOnList(key, eventId)).toBeNull();
    });

    // The by-id read is a batch of its own, so it needs its own proof.
    it('with no read on attendees reads the event by id with null attendance, where the key owner gets the row', async () => {
      const owner = await actors.user();
      const eventId = await createdEventId(owner);
      const key = await mintApiKey(baseUrl, db.client, owner, READ_EVENT);

      expect((await readDetail(owner, eventId)).attendance?.attendeeId).toBe(await attendeeIdOf(owner, eventId, owner));

      expect((await readDetail(key, eventId)).attendance).toBeNull();
    });

    it('with a read on attendees gets the row', async () => {
      const owner = await actors.user();
      const eventId = await createdEventId(owner);
      const key = await mintApiKey(baseUrl, db.client, owner, [READ_EVENT, READ_ATTENDEE]);

      expect(await attendanceOnList(key, eventId)).toEqual<EventAttendanceWire>({
        attendeeId: await attendeeIdOf(owner, eventId, owner),
        status: EventParticipationStatus.Attending,
        role: SystemRole.EventHost,
        rsvpDate: expect.any(String),
        // A key is no user signed in as themself, so it has no count (#1550).
        chat: null,
      });
    });
  });
});
