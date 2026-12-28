import { EventChatAccess, EventParticipationStatus, ResourceType } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { mintApiKeyWithArrangedScopes } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { createEventChatClient, freshMarker } from './event-chat-request';
import type { ChatListWire } from './event-chat-wire';
import { inviteAndAccept } from './event-join';
import { attendeesPath, createEventClient, EVENTS_PATH } from './event-request';

/**
 * `GET /api/event-chats` over the real routes and a real database (#1874): the
 * chats a user takes part in, latest message first. Access, the order, the
 * page and the total are worked out over the rows the routes wrote.
 *
 * Every caller here is the test's own, so each assertion pins the whole list
 * and its total.
 */
describe('the list of event chats (#1874)', () => {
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

  const hostAndParticipant = () => Promise.all([actors.user(), actors.user()]);

  /** An event of `host`'s that `participant` has joined, with nothing said in it. */
  const joinedEvent = async (host: AuthenticatedActor, participant: AuthenticatedActor) => {
    const eventId = await createdEventId(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    return { eventId, attendeeId };
  };

  /** {@link joinedEvent}, with one message of the host's in its chat. */
  const joinedChat = async (host: AuthenticatedActor, participant: AuthenticatedActor) => {
    const joined = await joinedEvent(host, participant);
    const message = await chat.sent(host, joined.eventId, 'See you there');

    return { ...joined, message };
  };

  const idsOf = ({ chats }: ChatListWire) => chats.map(({ event }) => event.id);

  const rsvp = (by: AuthenticatedActor, eventId: string, attendeeId: string, status: EventParticipationStatus) =>
    request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(by.headers)
      .send({ status })
      .expect(200);

  it("lists the caller's chats, latest message first, and moves one up when a message is sent, but not for an edit, a reaction or a delete", async () => {
    const [host, participant] = await hostAndParticipant();
    const first = await joinedChat(host, participant);
    const second = await joinedChat(host, participant);

    expect(idsOf(await chat.listedChats(participant))).toEqual([second.eventId, first.eventId]);

    const sent = await chat.sent(host, first.eventId, 'Bring snacks');
    const event = await db.client.event.findUniqueOrThrow({
      where: { id: first.eventId },
      select: { title: true },
    });

    const listed = await chat.listedChats(participant);

    expect(idsOf(listed)).toEqual([first.eventId, second.eventId]);
    expect(listed.chats[0]).toEqual({
      event: { id: first.eventId, title: event.title, image: null, cancelledAt: null, archivedAt: null },
      lastMessageAt: sent.createdAt,
      chat: { lastReadSequence: 0, unreadCount: 2, chatMutedAt: null },
    });
    expect(listed.chats[1].lastMessageAt).toBe(second.message.createdAt);

    // Each of these touches the older chat's only message, and none of them
    // is a message sent.
    await chat.edit(host, second.eventId, second.message.id, 'See you all there').expect(200);
    await chat.react(participant, second.eventId, second.message.id, '👍').expect(200);
    await chat.delete(host, second.eventId, second.message.id).expect(200);

    const after = await chat.listedChats(participant);

    expect(idsOf(after)).toEqual([first.eventId, second.eventId]);
    // Every message of this chat is deleted, and it is still listed.
    expect(after.chats[1]).toMatchObject({
      lastMessageAt: second.message.createdAt,
      chat: { lastReadSequence: 0, unreadCount: 0, chatMutedAt: null },
    });
  });

  it("leaves out a chat with no messages, one turned off, one the RSVP may not read, a removed attendee's and a deleted event's", async () => {
    const [host, participant] = await hostAndParticipant();
    const kept = await joinedChat(host, participant);
    // Never written in, so the control below doesn't list it either.
    await joinedEvent(host, participant);
    const off = await joinedChat(host, participant);
    const narrowed = await joinedChat(host, participant);
    const removed = await joinedChat(host, participant);
    const deleted = await joinedChat(host, participant);

    // Control: each chat with a message is listed until something takes it off.
    expect(idsOf(await chat.listedChats(participant))).toEqual(
      [deleted, removed, narrowed, off, kept].map(({ eventId }) => eventId),
    );

    await chat.setPolicy(host, off.eventId, { chatEnabled: false }).expect(200);
    // Post access may be no wider than read access (#1544), so both rise.
    await chat
      .setPolicy(host, narrowed.eventId, {
        chatReadAccess: EventChatAccess.Attending,
        chatPostAccess: EventChatAccess.Attending,
      })
      .expect(200);
    await rsvp(participant, narrowed.eventId, narrowed.attendeeId, EventParticipationStatus.Maybe);
    await chat.removeAttendee(host, removed.eventId, removed.attendeeId).expect(200);
    await request(baseUrl).delete(`${EVENTS_PATH}/${deleted.eventId}`).set(host.headers).expect(200);

    const listed = await chat.listedChats(participant);

    expect(idsOf(listed)).toEqual([kept.eventId]);
    expect(listed.pagination).toMatchObject({ total: 1, totalPages: 1, hasMore: false });
  });

  it('keeps a chat turned off for its host', async () => {
    const [host, participant] = await hostAndParticipant();
    const { eventId } = await joinedChat(host, participant);
    await chat.setPolicy(host, eventId, { chatEnabled: false }).expect(200);

    expect(idsOf(await chat.listedChats(host))).toEqual([eventId]);
    expect(idsOf(await chat.listedChats(participant))).toEqual([]);
  });

  it("lists a cancelled event's chat, and an archived one's only when asked", async () => {
    const [host, participant] = await hostAndParticipant();
    const cancelled = await joinedChat(host, participant);
    const archived = await joinedChat(host, participant);
    await chat.transition(host, cancelled.eventId, 'cancel').expect(200);
    await chat.transition(host, archived.eventId, 'cancel').expect(200);
    await chat.transition(host, archived.eventId, 'archive').expect(200);

    for (const query of [{}, { includeArchived: false }]) {
      const listed = await chat.listedChats(participant, query);

      expect(idsOf(listed)).toEqual([cancelled.eventId]);
      expect(listed.pagination.total).toBe(1);
      expect(listed.chats[0].event).toMatchObject({ cancelledAt: expect.any(String), archivedAt: null });
    }

    const all = await chat.listedChats(participant, { includeArchived: true });

    expect(idsOf(all)).toEqual([archived.eventId, cancelled.eventId]);
    expect(all.pagination.total).toBe(2);
    expect(all.chats[0].event.archivedAt).toEqual(expect.any(String));
  });

  it('gives an Admin only the chats they attend', async () => {
    const [host, participant] = await hostAndParticipant();
    const admin = await actors.admin();
    const attended = await joinedChat(host, admin);
    const other = await joinedChat(host, participant);
    // Control: their server role reads the event they don't attend.
    await request(baseUrl).get(`${EVENTS_PATH}/${other.eventId}`).set(admin.headers).expect(200);

    const listed = await chat.listedChats(admin);

    expect(idsOf(listed)).toEqual([attended.eventId]);
    expect(listed.pagination.total).toBe(1);
  });

  it('carries no message text', async () => {
    const [host, participant] = await hostAndParticipant();
    const { eventId } = await joinedEvent(host, participant);
    const marker = freshMarker();
    const { id: messageId } = await chat.sent(host, eventId, marker);

    const standing = await chat.listChats(participant).expect(200);
    // Control: there is a chat listed for the text to be missing from.
    expect(standing.body.chats).toHaveLength(1);
    expect(standing.text).not.toContain(marker);

    await chat.delete(host, eventId, messageId).expect(200);

    const deleted = await chat.listChats(participant).expect(200);
    expect(deleted.body.chats).toHaveLength(1);
    expect(deleted.text).not.toContain(marker);
  });

  it('pages without repeating or skipping', async () => {
    const [host, participant] = await hostAndParticipant();
    const oldest = await joinedChat(host, participant);
    const middle = await joinedChat(host, participant);
    const newest = await joinedChat(host, participant);

    const first = await chat.listedChats(participant, { limit: 2 });
    const second = await chat.listedChats(participant, { limit: 2, page: 2 });

    expect(idsOf(first)).toEqual([newest.eventId, middle.eventId]);
    expect(idsOf(second)).toEqual([oldest.eventId]);
    expect(first.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2, hasMore: true });
    expect(second.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2, hasMore: false });
  });

  it("refuses the attendee's API key", async () => {
    const [host, participant] = await hostAndParticipant();
    const { eventId } = await joinedChat(host, participant);
    // Written to the key past the mint route's checks, so the refusal is the
    // key's kind and not a scope it lacks.
    const key = await mintApiKeyWithArrangedScopes(baseUrl, db.client, participant, [
      { resourceType: ResourceType.Event, slugs: ['read:event:participant'] },
      { resourceType: ResourceType.EventChatMessage, slugs: ['read:event_chat_message'] },
    ]);

    expectErrorEnvelope(await chat.listChats(key), { status: 403, code: 'EVENT_CHAT_USER_REQUIRED' });
    // Control: the attendee signed in as themself has the chat to list.
    expect(idsOf(await chat.listedChats(participant))).toEqual([eventId]);
  });
});
