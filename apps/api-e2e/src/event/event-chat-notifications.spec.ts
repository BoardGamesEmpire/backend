import { ResourceType } from '@bge/database';
import type { Actors, AuthenticatedActor, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import type { UnreadNotificationWire } from '../notification/notification-wire';
import { unreadWhen } from '../notification/unread-poll';
import type { Caller } from '../support/api-key';
import { mintApiKeyWithArrangedScopes } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { Barrier } from '../support/lock-barrier';
import { expectLockWaiter, withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { barrierPids, REQUEST_REACHES_LOCK_MS } from './event-chat-queue';
import { createEventChatClient, freshMarker } from './event-chat-request';
import type { ChatMessageWire } from './event-chat-wire';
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

  /** A third person on the event, who joined before anything was said. */
  const joined = async (host: AuthenticatedActor, eventId: string) => {
    const person = await actors.user();
    const { attendeeId } = await inviteAndAccept(baseUrl, host, person, eventId);

    return { person, attendeeId };
  };

  /** A mention of the user, as a client writes one. */
  const mention = ({ user }: AuthenticatedActor) => `<@${user.id}>`;

  /** The chat notifications among a user's unread ones, oldest first. */
  const chatNotificationsIn = (unread: readonly UnreadNotificationWire[]) =>
    unread.filter(({ type }) => type === 'EventChatMention' || type === 'EventChatReply').reverse();

  /** The chat messages a list of chat notifications are about. */
  const messagesOf = (unread: readonly UnreadNotificationWire[]) =>
    chatNotificationsIn(unread).map(({ target }) => target?.['chatMessageId']);

  /** Polls until the user holds `count` unread chat notifications or more, and answers them. */
  const toldOf = async (actor: SessionActor, count: number) =>
    chatNotificationsIn(await unreadWhen(baseUrl, actor, (unread) => chatNotificationsIn(unread).length >= count));

  /** The chat notifications the user holds now. */
  const heldBy = async (actor: SessionActor) => chatNotificationsIn(await unreadWhen(baseUrl, actor, () => true));

  /**
   * Writes while a barrier holds the recipient's user row, which the listener
   * locks before it writes their notification. So it stops with their read
   * position looked at and nothing committed, and the test goes on once the
   * database says it is waiting.
   */
  const whileTheNotificationWaits = async <T>(
    recipient: AuthenticatedActor,
    write: () => Promise<T>,
    meanwhile: (written: T, barrier: Barrier) => Promise<void>,
  ): Promise<T> =>
    withBarrier(async (barrier) => {
      const { holder } = barrier;
      await holder.begin();
      await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [recipient.user.id]);

      const written = await write();
      await expectLockWaiter(barrier, {
        heldBy: holder.pid,
        description: "the notification's write",
        exclude: barrierPids(barrier),
        timeoutMs: REQUEST_REACHES_LOCK_MS,
      });
      await meanwhile(written, barrier);

      return written;
    });

  /*
   * Nothing here waits out an absence. To show that someone was not told, a
   * spec names a second person in the same message, or edit, and waits for
   * theirs: both are written, or left unwritten, in one transaction.
   */
  describe('a mention or a reply', () => {
    /** The name a chat message's author is shown by. */
    const shownNameOf = ({ author }: ChatMessageWire) => author?.displayName || author?.username;

    const titleOf = async (eventId: string) =>
      (await db.client.event.findUniqueOrThrow({ where: { id: eventId }, select: { title: true } })).title;

    it('tells the person mentioned and the author replied to, and opens the message', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const { person: third } = await joined(host, eventId);
      const first = await chat.sent(host, eventId, 'Who brings the dice?');

      const reply = await chat.sent(participant, eventId, {
        body: `I do, with ${mention(third)}`,
        replyToId: first.id,
      });

      const eventTitle = await titleOf(eventId);
      const target = { kind: 'event', eventId, chatMessageId: reply.id, chatMessageSequence: reply.sequence };
      const [toHost] = await toldOf(host, 1);
      const [toThird] = await toldOf(third, 1);

      expect(toHost).toMatchObject({
        type: 'EventChatReply',
        message: { title: `${shownNameOf(reply)} replied to you in ${eventTitle}` },
      });
      expect(toHost.target).toEqual(target);
      expect(toThird).toMatchObject({
        type: 'EventChatMention',
        message: { title: `${shownNameOf(reply)} mentioned you in ${eventTitle}` },
      });
      expect(toThird.target).toEqual(target);
      expect(toThird.payload).toEqual({
        authorId: participant.user.id,
        authorName: shownNameOf(reply),
        chatMessageId: reply.id,
        chatMessageSequence: reply.sequence,
        eventId,
        eventTitle,
      });
    });

    it('holds no message text', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const marker = freshMarker();

      await chat.sent(host, eventId, `${marker} ${mention(participant)}`);
      await toldOf(participant, 1);

      const rows = await db.client.notification.findMany({ where: { userId: participant.user.id } });
      // Control: the chat notification is among the rows searched.
      expect(rows.map(({ type }) => type)).toContain('EventChatMention');
      expect(JSON.stringify(rows)).not.toContain(marker);
    });

    // A mention of someone who can't read is stored as text, so the reply is
    // what reaches the listener for someone who has left.
    it("tells nobody for a mention of someone who can't read the chat, or a reply to them", async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const [{ person: third }, stranger] = await Promise.all([joined(host, eventId), actors.user()]);
      const theirs = await chat.sent(participant, eventId, 'I may not make it');
      await chat.removeAttendee(host, eventId, attendeeId).expect(200);

      const reply = await chat.sent(host, eventId, {
        body: `Shame. ${mention(stranger)} ${mention(third)}`,
        replyToId: theirs.id,
      });

      expect(messagesOf(await toldOf(third, 1))).toEqual([reply.id]);
      expect(await heldBy(stranger)).toEqual([]);
      expect(await heldBy(participant)).toEqual([]);
    });

    // The notification's foreign key would fail the whole write, and nobody
    // would be told.
    it("tells the others when a recipient's account is deleted as they are told", async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const { person: third } = await joined(host, eventId);

      const message = await whileTheNotificationWaits(
        participant,
        () => chat.sent(host, eventId, `${mention(participant)} ${mention(third)}`),
        async (_written, { holder }) => {
          await holder.query('DELETE FROM users WHERE id = $1', [participant.user.id]);
          await holder.commit();
        },
      );

      expect(messagesOf(await toldOf(third, 1))).toEqual([message.id]);
    });

    it('tells someone once, though the mention is taken out and put back', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const { person: third } = await joined(host, eventId);
      const message = await chat.sent(host, eventId, `Bring chips ${mention(participant)}`);
      await toldOf(participant, 1);

      await chat.edited(host, eventId, message.id, 'Bring chips');
      await chat.edited(host, eventId, message.id, `Bring chips ${mention(participant)} ${mention(third)}`);

      await toldOf(third, 1);
      expect(messagesOf(await heldBy(participant))).toEqual([message.id]);
    });

    it('tells only the person an edit adds', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const { person: third } = await joined(host, eventId);
      const message = await chat.sent(host, eventId, `Bring chips ${mention(participant)}`);
      await toldOf(participant, 1);

      await chat.edited(host, eventId, message.id, `Bring chips ${mention(participant)} ${mention(third)}`);

      expect(messagesOf(await toldOf(third, 1))).toEqual([message.id]);
      expect(messagesOf(await heldBy(participant))).toEqual([message.id]);
    });

    it('tells nobody in a muted chat, nor after it is unmuted when the message is edited', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const [{ person: third }, { person: fourth }] = await Promise.all([joined(host, eventId), joined(host, eventId)]);
      await chat.mutedChat(participant, eventId);
      const message = await chat.sent(host, eventId, `Dice? ${mention(participant)} ${mention(third)}`);
      await toldOf(third, 1);
      expect(await heldBy(participant)).toEqual([]);

      await chat.unmutedChat(participant, eventId);
      await chat.edited(host, eventId, message.id, `Dice! ${mention(participant)} ${mention(fourth)}`);

      await toldOf(fourth, 1);
      expect(await heldBy(participant)).toEqual([]);
    });

    // The next message is theirs to hear of: the chat mute was for what was
    // said under it.
    it('tells again of a new message once the chat is unmuted', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      await chat.mutedChat(participant, eventId);
      await chat.unmutedChat(participant, eventId);

      const message = await chat.sent(host, eventId, mention(participant));

      expect(messagesOf(await toldOf(participant, 1))).toEqual([message.id]);
    });
  });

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
