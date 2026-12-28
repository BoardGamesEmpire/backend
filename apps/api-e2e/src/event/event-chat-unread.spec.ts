import { EventChatAccess, EventParticipationStatus, Reach, ResourceType, SystemRole } from '@bge/database';
import { PermissionsService } from '@bge/permissions';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { permissionsCacheHas } from '../support/api-cache';
import type { Caller } from '../support/api-key';
import { mintApiKeyWithArrangedScopes } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { auditRowsDuring } from './event-audit';
import { createEventChatClient } from './event-chat-request';
import type { ChatStandingWire } from './event-chat-wire';
import { hoursFromNow } from './event-fixtures';
import { inviteAndAccept } from './event-join';
import { attendeesPath, createEventClient, EVENTS_PATH, householdEventsPath } from './event-request';
import type { EventAttendanceWire } from './event-wire';
import { eventDetailEnvelope, listEventsEnvelope } from './event-wire';

/**
 * The read position and the unread count over the real routes and a real
 * database (#1550). The count is one grouped query under the caller's ceiling,
 * and the read position is raised by a guarded write, so only a real database
 * shows that a lower number loses to a higher one however the two arrive.
 */
describe('unread counts in an event chat (#1550)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const chat = createEventChatClient(baseUrl);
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

  /** An event of a new host's, with a participant who joined before anything was said. */
  const hostAndParticipant = async () => {
    const host = await actors.user();
    const participant = await actors.user();
    const eventId = await createdEventId(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    return { host, participant, eventId, attendeeId };
  };

  /** Sends `count` messages as `author`, one after another, and answers them in order. */
  const sendAs = async (author: AuthenticatedActor, eventId: string, count: number) => {
    const messages = [];

    for (let n = 1; n <= count; n += 1) {
      messages.push(await chat.sent(author, eventId, `Message ${n}`));
    }

    return messages;
  };

  /** Where the caller stands, read by marking nothing as read. */
  const standingOf = (caller: AuthenticatedActor, eventId: string) => chat.markedRead(caller, eventId, 0);

  const storedReadPosition = async (attendeeId: string) => {
    const state = await db.client.eventChatState.findUnique({
      where: { attendeeId },
      select: { lastReadSequence: true },
    });

    return state?.lastReadSequence ?? null;
  };

  const read = (caller: Caller, path: string) => request(baseUrl).get(path).set(caller.headers).expect(200);

  /** The caller's attendance on the event, as the event serves it. */
  const attendanceOnEvent = async (caller: Caller, eventId: string): Promise<EventAttendanceWire | null> =>
    eventDetailEnvelope(await read(caller, `${EVENTS_PATH}/${eventId}`), 'GET /api/events/:id').attendance;

  /** The caller's attendance on the event, as the list at `path` serves it, failing the test if it isn't listed. */
  const attendanceOnList = async (
    caller: Caller,
    path: string,
    eventId: string,
  ): Promise<EventAttendanceWire | null> => {
    const { events } = listEventsEnvelope(await read(caller, `${path}?limit=100`), `GET ${path}?limit=100`);
    const row = events.find(({ id }) => id === eventId);

    if (row === undefined) {
      throw new Error(`event ${eventId} is not on the page ${path} served`);
    }

    return row.attendance;
  };

  const rsvp = (by: AuthenticatedActor, eventId: string, attendeeId: string, status: EventParticipationStatus) =>
    request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(by.headers)
      .send({ status })
      .expect(200);

  /** Every place in `value` that holds a read position, by its path, with the number held. */
  const readPositionsIn = (value: unknown, path: string): [string, unknown][] => {
    if (typeof value !== 'object' || value === null) {
      return [];
    }

    return Object.entries(value).flatMap(([key, child]) => {
      const at = `${path}.${key}`;

      return key === 'lastReadSequence' ? [[at, child]] : readPositionsIn(child, at);
    });
  };

  it('counts what others sent, and never your own', async () => {
    const { host, participant, eventId } = await hostAndParticipant();
    await sendAs(host, eventId, 2);

    expect(await standingOf(participant, eventId)).toEqual<ChatStandingWire>({
      lastReadSequence: 0,
      unreadCount: 2,
      chatMutedAt: null,
    });

    await chat.sent(participant, eventId, 'Read, and answered');

    expect(await standingOf(participant, eventId)).toEqual<ChatStandingWire>({
      lastReadSequence: 3,
      unreadCount: 0,
      chatMutedAt: null,
    });
    expect(await standingOf(host, eventId)).toEqual<ChatStandingWire>({
      lastReadSequence: 2,
      unreadCount: 1,
      chatMutedAt: null,
    });
  });

  // Stands in for a send that commits while the count is being read: the read
  // position is loaded before it moves, and the author's message is counted
  // after. A deleted account's message has no author, and still counts.
  it('leaves your own message out even past your read position, and counts a deleted account’s', async () => {
    const { host, participant, eventId, attendeeId } = await hostAndParticipant();
    const [, orphaned] = await sendAs(host, eventId, 2);
    await chat.sent(participant, eventId, 'Mine');
    await db.client.eventChatMessage.update({ where: { id: orphaned.id }, data: { authorId: null } });
    await db.client.eventChatState.update({ where: { attendeeId }, data: { lastReadSequence: 1 } });

    expect(await standingOf(participant, eventId)).toEqual<ChatStandingWire>({
      lastReadSequence: 1,
      unreadCount: 1,
      chatMutedAt: null,
    });
  });

  it('never moves back', async () => {
    const { host, participant, eventId, attendeeId } = await hostAndParticipant();
    await sendAs(host, eventId, 6);

    expect(await chat.markedRead(participant, eventId, 5)).toEqual<ChatStandingWire>({
      lastReadSequence: 5,
      unreadCount: 1,
      chatMutedAt: null,
    });
    expect(await chat.markedRead(participant, eventId, 2)).toEqual<ChatStandingWire>({
      lastReadSequence: 5,
      unreadCount: 1,
      chatMutedAt: null,
    });

    await Promise.all([3, 6, 4].map((sequence) => chat.markedRead(participant, eventId, sequence)));

    expect(await storedReadPosition(attendeeId)).toBe(6);
  });

  // With no chat state yet, the requests race to insert it, and the two that
  // lose the insert must still raise the one that won.
  it('keeps the highest of requests that race to make the first read position', async () => {
    const { host, participant, eventId, attendeeId } = await hostAndParticipant();
    await sendAs(host, eventId, 6);

    await Promise.all([3, 6, 4].map((sequence) => chat.markedRead(participant, eventId, sequence)));

    expect(await storedReadPosition(attendeeId)).toBe(6);
  });

  it('stops at the latest message, so the next one still counts', async () => {
    const { host, participant, eventId } = await hostAndParticipant();
    await sendAs(host, eventId, 3);

    expect(await chat.markedRead(participant, eventId, 1000)).toEqual<ChatStandingWire>({
      lastReadSequence: 3,
      unreadCount: 0,
      chatMutedAt: null,
    });

    await chat.sent(host, eventId, 'One more');

    expect(await standingOf(participant, eventId)).toEqual<ChatStandingWire>({
      lastReadSequence: 3,
      unreadCount: 1,
      chatMutedAt: null,
    });
  });

  // No route writes a denial pinned to one message today. It leaves the message
  // off their history page (ADR 0009), so it is not in their count either.
  it('leaves a message denied to an attendee directly out of their count, and no one else’s', async () => {
    const [host, denied, attendee] = await Promise.all([actors.user(), actors.user(), actors.user()]);
    const admin = await actors.admin();
    const eventId = await createdEventId(host);
    await inviteAndAccept(baseUrl, host, denied, eventId);
    await inviteAndAccept(baseUrl, host, attendee, eventId);
    const [, hidden] = await sendAs(host, eventId, 3);
    // A read with no condition of its own, pinned to the one message.
    const { id: permissionId } = await db.client.permission.findUniqueOrThrow({
      where: { slug: 'read:event' },
      select: { id: true },
    });
    await db.client.userPermission.create({
      data: {
        userId: denied.user.id,
        permissionId,
        resourceType: ResourceType.EventChatMessage,
        resourceId: hidden.id,
        inverted: true,
        grantedById: admin.user.id,
      },
    });
    // Accepting evicted their permission graph, and they have asked for nothing
    // since, so their next request loads it with the denial in it.
    expect(await permissionsCacheHas(PermissionsService.userGraphCacheKey(denied.user.id))).toBe(false);

    expect(await standingOf(denied, eventId)).toEqual<ChatStandingWire>({
      lastReadSequence: 0,
      unreadCount: 2,
      chatMutedAt: null,
    });
    // Control: an attendee like them in every other way has all three to read.
    expect(await standingOf(attendee, eventId)).toEqual<ChatStandingWire>({
      lastReadSequence: 0,
      unreadCount: 3,
      chatMutedAt: null,
    });

    const { messages } = await chat.page(denied, eventId);
    expect(messages.map(({ sequence }) => sequence).sort()).toEqual([1, 3]);
  });

  it('leaves a deleted message out of the count', async () => {
    const { host, participant, eventId } = await hostAndParticipant();
    const [, second] = await sendAs(host, eventId, 3);

    await chat.delete(host, eventId, second.id).expect(200);

    expect(await standingOf(participant, eventId)).toEqual<ChatStandingWire>({
      lastReadSequence: 0,
      unreadCount: 2,
      chatMutedAt: null,
    });
  });

  it('works under a host mute, and in a cancelled and an archived event', async () => {
    const { host, participant, eventId, attendeeId } = await hostAndParticipant();
    await sendAs(host, eventId, 3);
    await chat.muted(host, eventId, attendeeId);

    expect(await chat.markedRead(participant, eventId, 1)).toEqual<ChatStandingWire>({
      lastReadSequence: 1,
      unreadCount: 2,
      chatMutedAt: null,
    });

    await chat.transition(host, eventId, 'cancel').expect(200);

    expect(await chat.markedRead(participant, eventId, 2)).toEqual<ChatStandingWire>({
      lastReadSequence: 2,
      unreadCount: 1,
      chatMutedAt: null,
    });

    await chat.transition(host, eventId, 'archive').expect(200);

    expect(await chat.markedRead(participant, eventId, 3)).toEqual<ChatStandingWire>({
      lastReadSequence: 3,
      unreadCount: 0,
      chatMutedAt: null,
    });
  });

  it('refuses a participant while the chat is off, and not the host, who moderates it', async () => {
    const { host, participant, eventId, attendeeId } = await hostAndParticipant();
    await sendAs(host, eventId, 1);
    await chat.setPolicy(host, eventId, { chatEnabled: false }).expect(200);

    expectErrorEnvelope(await chat.markRead(participant, eventId, 1), { status: 403, code: 'EVENT_CHAT_OFF' });
    expect(await storedReadPosition(attendeeId)).toBeNull();
    expect(await chat.markedRead(host, eventId, 1)).toEqual<ChatStandingWire>({
      lastReadSequence: 1,
      unreadCount: 0,
      chatMutedAt: null,
    });
  });

  it("refuses an API key, a stranger, a removed attendee and an elevated user who doesn't attend", async () => {
    const { host, participant, eventId } = await hostAndParticipant();
    const [stranger, removed, admin] = await Promise.all([actors.user(), actors.user(), actors.admin()]);
    const { attendeeId: removedId } = await inviteAndAccept(baseUrl, host, removed, eventId);
    await chat.removeAttendee(host, eventId, removedId).expect(200);
    await sendAs(host, eventId, 1);

    // Written to the key directly, past the mint route's checks, so the
    // refusal is the key's kind and not a scope it lacks.
    const key = await mintApiKeyWithArrangedScopes(baseUrl, db.client, participant, {
      resourceType: ResourceType.EventChatMessage,
      slugs: ['read:event_chat_message'],
    });

    expectErrorEnvelope(await chat.markRead(key, eventId, 1), { status: 403, code: 'EVENT_CHAT_USER_REQUIRED' });

    for (const caller of [stranger, removed, admin]) {
      expectErrorEnvelope(await chat.markRead(caller, eventId, 1), { status: 404, code: 'EVENT_CHAT_NOT_FOUND' });
    }

    // Nothing was written for any of them, and the removed attendee's row
    // keeps no read position.
    expect(await db.client.eventChatState.count({ where: { attendee: { eventId }, lastReadSequence: 1 } })).toBe(1);

    // Control: the same number, from the attendee signed in as themself.
    expect(await chat.markedRead(participant, eventId, 1)).toEqual<ChatStandingWire>({
      lastReadSequence: 1,
      unreadCount: 0,
      chatMutedAt: null,
    });
  });

  describe('on event reads', () => {
    it('is on the event and on each list', async () => {
      const host = await actors.user();
      const participant = await actors.user();
      const { household } = await actors.householdWithMembers({
        owner: host,
        members: [{ actor: participant, role: SystemRole.HouseholdMember }],
      });
      const eventId = await createdEventId(host, {
        householdId: household.id,
        reach: Reach.Private,
        occurrences: [{ startDate: hoursFromNow(2) }],
      });
      await inviteAndAccept(baseUrl, host, participant, eventId);
      await sendAs(host, eventId, 2);
      await chat.markedRead(participant, eventId, 1);

      const standing: ChatStandingWire = { lastReadSequence: 1, unreadCount: 1, chatMutedAt: null };
      expect((await attendanceOnEvent(participant, eventId))?.chat).toEqual(standing);

      for (const path of [EVENTS_PATH, householdEventsPath(household.id), `/api/users/${host.user.id}/events`]) {
        expect((await attendanceOnList(participant, path, eventId))?.chat).toEqual(standing);
      }

      // Each is served their own.
      expect((await attendanceOnEvent(host, eventId))?.chat).toEqual<ChatStandingWire>({
        lastReadSequence: 2,
        unreadCount: 0,
        chatMutedAt: null,
      });
    });

    it('is null for a participant while the chat is off, and stays for those who moderate it', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const [coHost, moderator] = await Promise.all([actors.user(), actors.user()]);
      await inviteAndAccept(baseUrl, host, coHost, eventId, SystemRole.EventCoHost);
      await inviteAndAccept(baseUrl, host, moderator, eventId, SystemRole.EventModerator);
      await sendAs(host, eventId, 1);

      await chat.setPolicy(host, eventId, { chatEnabled: false }).expect(200);

      expect((await attendanceOnEvent(participant, eventId))?.chat).toBeNull();
      expect((await attendanceOnList(participant, EVENTS_PATH, eventId))?.chat).toBeNull();

      for (const caller of [host, coHost, moderator]) {
        expect((await attendanceOnEvent(caller, eventId))?.chat).toEqual(expect.any(Object));
        expect((await attendanceOnList(caller, EVENTS_PATH, eventId))?.chat).toEqual(expect.any(Object));
      }
    });

    it('is null for a participant whose RSVP the read access leaves out, until they answer attending', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await sendAs(host, eventId, 1);
      // Post access may be no wider than read access (#1544), so both rise.
      await chat
        .setPolicy(host, eventId, {
          chatReadAccess: EventChatAccess.Attending,
          chatPostAccess: EventChatAccess.Attending,
        })
        .expect(200);

      await rsvp(participant, eventId, attendeeId, EventParticipationStatus.Maybe);

      expect((await attendanceOnEvent(participant, eventId))?.chat).toBeNull();

      await rsvp(participant, eventId, attendeeId, EventParticipationStatus.Attending);

      expect((await attendanceOnEvent(participant, eventId))?.chat).toEqual<ChatStandingWire>({
        lastReadSequence: 0,
        unreadCount: 1,
        chatMutedAt: null,
      });
    });

    it("is null for the attendee's API key, which is still served the attendance", async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await sendAs(host, eventId, 1);
      // The chat's read is written to the key past the mint route's checks, so
      // the null is the key's kind and not a scope it lacks: a key's own
      // ability is denied the chat (#1543), and the read takes a session alone.
      const key = await mintApiKeyWithArrangedScopes(baseUrl, db.client, participant, [
        { resourceType: ResourceType.Event, slugs: ['read:event:participant'] },
        { resourceType: ResourceType.EventAttendee, slugs: ['read:event_attendee'] },
        { resourceType: ResourceType.EventChatMessage, slugs: ['read:event_chat_message'] },
      ]);

      // Control: the attendee signed in as themself has a count.
      expect((await attendanceOnEvent(participant, eventId))?.chat).toEqual<ChatStandingWire>({
        lastReadSequence: 0,
        unreadCount: 1,
        chatMutedAt: null,
      });

      for (const attendance of [
        await attendanceOnEvent(key, eventId),
        await attendanceOnList(key, EVENTS_PATH, eventId),
      ]) {
        expect(attendance).toMatchObject({ attendeeId, chat: null });
      }
    });

    it("gives an Admin who doesn't attend no attendance and no count", async () => {
      const { host, eventId } = await hostAndParticipant();
      const admin = await actors.admin();
      await sendAs(host, eventId, 1);

      expect(await attendanceOnEvent(admin, eventId)).toBeNull();
    });

    it('serves nobody anyone else’s read position', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await sendAs(host, eventId, 3);
      await chat.markedRead(participant, eventId, 1);
      // So the list of host mutes names the participant.
      await chat.muted(host, eventId, attendeeId);

      const answers = {
        event: await read(host, `${EVENTS_PATH}/${eventId}`),
        events: await read(host, `${EVENTS_PATH}?limit=100`),
        attendees: await read(host, `${attendeesPath(eventId)}?limit=100`),
        attendee: await read(host, `${attendeesPath(eventId)}/${attendeeId}`),
        history: await chat.history(host, eventId).expect(200),
        mutes: await chat.mutes(host, eventId).expect(200),
      };
      const row = answers.events.body.events.findIndex(({ id }: { id: string }) => id === eventId);

      expect(Object.entries(answers).flatMap(([name, { body }]) => readPositionsIn(body, name))).toEqual([
        ['event.event.attendance.chat.lastReadSequence', 3],
        [`events.events.${row}.attendance.chat.lastReadSequence`, 3],
      ]);
    });
  });

  describe('someone who joins a chat already under way', () => {
    /** An event of a new host's who has sent 3 messages, with nobody else on it yet. */
    const chatUnderWay = async () => {
      const [host, joiner] = await Promise.all([actors.user(), actors.user()]);
      const eventId = await createdEventId(host);
      await sendAs(host, eventId, 3);

      return { host, joiner, eventId };
    };

    it('starts them with nothing unread, and the whole history to read', async () => {
      const { host, joiner, eventId } = await chatUnderWay();

      await inviteAndAccept(baseUrl, host, joiner, eventId);

      expect(await standingOf(joiner, eventId)).toEqual<ChatStandingWire>({
        lastReadSequence: 3,
        unreadCount: 0,
        chatMutedAt: null,
      });
      const { messages } = await chat.page(joiner, eventId);
      expect(messages.map(({ sequence }) => sequence).sort()).toEqual([1, 2, 3]);

      await sendAs(host, eventId, 1);

      expect(await standingOf(joiner, eventId)).toEqual<ChatStandingWire>({
        lastReadSequence: 3,
        unreadCount: 1,
        chatMutedAt: null,
      });
    });

    it('starts someone removed and added back with nothing unread, whatever was sent meanwhile', async () => {
      const { host, joiner, eventId } = await chatUnderWay();
      const { attendeeId } = await inviteAndAccept(baseUrl, host, joiner, eventId);
      await request(baseUrl)
        .delete(`${attendeesPath(eventId)}/${attendeeId}`)
        .set(host.headers)
        .expect(200);
      await sendAs(host, eventId, 2);
      // Control: their read position stayed where it was while they were gone.
      expect(await storedReadPosition(attendeeId)).toBe(3);

      await inviteAndAccept(baseUrl, host, joiner, eventId);

      expect(await standingOf(joiner, eventId)).toEqual<ChatStandingWire>({
        lastReadSequence: 5,
        unreadCount: 0,
        chatMutedAt: null,
      });

      await sendAs(host, eventId, 1);

      expect(await standingOf(joiner, eventId)).toEqual<ChatStandingWire>({
        lastReadSequence: 5,
        unreadCount: 1,
        chatMutedAt: null,
      });
    });
  });

  it('writes no audit entry', async () => {
    const { host, participant, eventId } = await hostAndParticipant();
    await sendAs(host, eventId, 2);

    const { auditRows, result } = await auditRowsDuring(baseUrl, db.client, participant, async () => {
      await chat.markedRead(participant, eventId, 1);

      return chat.markedRead(participant, eventId, 2);
    });

    expect(auditRows).toBe(0);
    expect(result).toEqual<ChatStandingWire>({ lastReadSequence: 2, unreadCount: 0, chatMutedAt: null });
  });
});
