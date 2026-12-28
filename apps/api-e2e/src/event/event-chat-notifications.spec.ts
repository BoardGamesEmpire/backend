import { ResourceType } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKeyWithArrangedScopes } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { createEventChatClient } from './event-chat-request';
import { inviteAndAccept } from './event-join';
import { attendeesPath, createEventClient, EVENTS_PATH } from './event-request';
import { eventDetailEnvelope } from './event-wire';

/**
 * The chat notifications and the chat mute over the real routes and a real
 * database (#1551).
 */
describe('event chat notifications (#1551)', () => {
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
    const [host, participant] = await Promise.all([actors.user(), actors.user()]);
    const eventId = await createdEventId(host);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    return { host, participant, eventId, attendeeId };
  };

  const read = (caller: Caller, path: string) => request(baseUrl).get(path).set(caller.headers).expect(200);

  /** Where the caller stands, read by marking nothing as read. */
  const standingOf = (caller: AuthenticatedActor, eventId: string) => chat.markedRead(caller, eventId, 0);

  describe('the chat mute', () => {
    /** When the event serves the caller's chat mute. */
    const chatMutedAtOnEvent = async (caller: Caller, eventId: string): Promise<string | null | undefined> =>
      eventDetailEnvelope(await read(caller, `${EVENTS_PATH}/${eventId}`), 'GET /api/events/:id').attendance?.chat
        ?.chatMutedAt;

    /** When the list of event chats serves the caller's chat mute, failing the test if the chat isn't listed. */
    const chatMutedAtOnList = async (caller: Caller, eventId: string): Promise<string | null> => {
      const { chats } = await chat.listedChats(caller, { limit: 100 });
      const entry = chats.find(({ event }) => event.id === eventId);

      if (entry === undefined) {
        throw new Error(`the chat of event ${eventId} is not on the caller's list`);
      }

      return entry.chat.chatMutedAt;
    };

    /** Every place in `value` that holds a chat mute, with what it holds. */
    const chatMutesIn = (value: unknown): unknown[] => {
      if (typeof value !== 'object' || value === null) {
        return [];
      }

      return Object.entries(value).flatMap(([key, child]) => (key === 'chatMutedAt' ? [child] : chatMutesIn(child)));
    };

    it('mutes and unmutes, and shows the caller when', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      await chat.sent(host, eventId, 'So that the chat is listed');

      expect((await standingOf(participant, eventId)).chatMutedAt).toBeNull();

      const { chatMutedAt } = await chat.mutedChat(participant, eventId);

      expect(chatMutedAt).not.toBeNull();
      expect(await chatMutedAtOnEvent(participant, eventId)).toBe(chatMutedAt);
      expect(await chatMutedAtOnList(participant, eventId)).toBe(chatMutedAt);
      // Muting again keeps the time it was first muted.
      expect((await chat.mutedChat(participant, eventId)).chatMutedAt).toBe(chatMutedAt);

      expect((await chat.unmutedChat(participant, eventId)).chatMutedAt).toBeNull();
      expect(await chatMutedAtOnEvent(participant, eventId)).toBeNull();
      // Unmuting a chat that isn't muted changes nothing.
      expect((await chat.unmutedChat(participant, eventId)).chatMutedAt).toBeNull();
    });

    it('makes no chat state for an unmute with none to lift', async () => {
      const { participant, eventId, attendeeId } = await hostAndParticipant();

      await chat.unmutedChat(participant, eventId);

      expect(await db.client.eventChatState.count({ where: { attendeeId } })).toBe(0);
    });

    it('is shown to nobody else, a host included', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await chat.sent(host, eventId, 'So that the chat is listed');
      // So the list of host mutes names the participant.
      await chat.muted(host, eventId, attendeeId);

      const { chatMutedAt } = await chat.mutedChat(participant, eventId);
      // Control: the attendee themself is served it.
      expect(await chatMutedAtOnEvent(participant, eventId)).toBe(chatMutedAt);

      const answers = await Promise.all([
        read(host, `${EVENTS_PATH}/${eventId}`),
        read(host, `${EVENTS_PATH}?limit=100`),
        read(host, `${attendeesPath(eventId)}?limit=100`),
        read(host, `${attendeesPath(eventId)}/${attendeeId}`),
        chat.history(host, eventId).expect(200),
        chat.mutes(host, eventId).expect(200),
        chat.listChats(host).expect(200),
      ]);
      const served = answers.flatMap(({ body }) => chatMutesIn(body));

      // The host's own, on the event, its list and their list of chats.
      expect(served.length).toBeGreaterThanOrEqual(3);
      expect(served.filter((value) => value !== null)).toEqual([]);
    });

    it('leaves the unread count and posting alone', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      await chat.sent(host, eventId, 'One');
      await chat.sent(host, eventId, 'Two');

      expect(await chat.mutedChat(participant, eventId)).toMatchObject({ lastReadSequence: 0, unreadCount: 2 });
      await chat.sent(participant, eventId, 'Still here');
    });

    it('works in a cancelled event and under a host mute, and survives being removed and added back', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await chat.muted(host, eventId, attendeeId);

      const { chatMutedAt } = await chat.mutedChat(participant, eventId);
      expect(chatMutedAt).not.toBeNull();

      await chat.removeAttendee(host, eventId, attendeeId).expect(200);
      await inviteAndAccept(baseUrl, host, participant, eventId);

      expect((await standingOf(participant, eventId)).chatMutedAt).toBe(chatMutedAt);

      await chat.transition(host, eventId, 'cancel').expect(200);

      expect((await chat.unmutedChat(participant, eventId)).chatMutedAt).toBeNull();
      expect((await chat.mutedChat(participant, eventId)).chatMutedAt).not.toBeNull();
    });

    it("refuses an API key, a stranger and an elevated user who doesn't attend", async () => {
      const { participant, eventId, attendeeId } = await hostAndParticipant();
      const [stranger, admin] = await Promise.all([actors.user(), actors.admin()]);
      // Written to the key directly, past the mint route's checks, so the
      // refusal is the key's kind and not a scope it lacks.
      const key = await mintApiKeyWithArrangedScopes(baseUrl, db.client, participant, {
        resourceType: ResourceType.EventChatMessage,
        slugs: ['read:event_chat_message'],
      });

      for (const route of [chat.muteChat, chat.unmuteChat]) {
        expectErrorEnvelope(await route(key, eventId), { status: 403, code: 'EVENT_CHAT_USER_REQUIRED' });

        for (const caller of [stranger, admin]) {
          expectErrorEnvelope(await route(caller, eventId), { status: 404, code: 'EVENT_CHAT_NOT_FOUND' });
        }
      }

      expect(await db.client.eventChatState.count({ where: { attendeeId } })).toBe(0);
      // Control: the attendee signed in as themself may.
      expect((await chat.mutedChat(participant, eventId)).chatMutedAt).not.toBeNull();
    });
  });
});
