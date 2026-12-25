import { EventChatAccess, EventParticipationStatus, ResourceType, SystemRole } from '@bge/database';
import { ChatLiveFrames, eventChatTopic } from '@bge/event';
import type { LiveFrame, LiveRevoked, LiveState, LiveSubscribed } from '@bge/live';
import { LIVE_NAMESPACE, LIVE_TOPIC_NOT_FOUND, LiveEvents } from '@bge/live';
import type { WsErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { auditRowsDuring } from '../event/event-audit';
import { createEventChatClient, freshMarker } from '../event/event-chat-request';
import type { ChatMessageWire } from '../event/event-chat-wire';
import { chatMessageEnvelope } from '../event/event-chat-wire';
import { hoursFromNow } from '../event/event-fixtures';
import { inviteAndAccept } from '../event/event-join';
import { attendeesPath, createEventClient, EVENTS_PATH } from '../event/event-request';
import { requireBaseUrl } from '../support/e2e-env';
import { connect, nextEvent, openSocket } from '../support/socket';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

const { Attending, Invited, Maybe, NotAttending } = EventParticipationStatus;

/**
 * The RSVPs each read level admits, written out by hand rather than read from
 * the api's own table, so the parity below can't agree on a wrong answer.
 */
const ADMITTED: Readonly<Record<EventChatAccess, readonly EventParticipationStatus[]>> = {
  [EventChatAccess.AllAttendees]: [Attending, Invited, Maybe, NotAttending],
  [EventChatAccess.Responded]: [Attending, Maybe, NotAttending],
  [EventChatAccess.MaybeOrAttending]: [Attending, Maybe],
  [EventChatAccess.Attending]: [Attending],
};

const CHAT_FRAMES: readonly string[] = Object.values(ChatLiveFrames);

/** What the event chat's live topic says of the subscriber, as far as these specs read it. */
interface ChatState {
  readonly post: { readonly allowed: boolean; readonly mutedUntil?: string | null; readonly refusal?: string };
}

/** A frame as a socket received it: its name and what it carried. */
interface Received {
  readonly event: string;
  readonly payload: unknown;
}

/**
 * The event chat's live topic, over the real routes, sockets and database
 * (#1546). A message reaches its subscribers as REST answers it, and whoever
 * may no longer read the chat is taken off the live topic as the change is
 * made, not at the next reconnect.
 *
 * Each test that looks for a frame not arriving sits beside a subscriber who
 * does get it, so finding none means something.
 */
describe("an event chat's live topic (#1546)", () => {
  const baseUrl = requireBaseUrl(process.env);
  const chat = createEventChatClient(baseUrl);
  const { createdEventId } = createEventClient(baseUrl);

  let db: TestDatabase;
  let actors: Actors;
  const sockets: Socket[] = [];

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterEach(() => {
    for (const socket of sockets.splice(0)) {
      socket.disconnect();
    }
  });

  afterAll(async () => {
    await db.close();
  });

  const connectedSocket = async (actor: SessionActor): Promise<Socket> => {
    const socket = openSocket(baseUrl, LIVE_NAMESPACE, actor.credentials);
    sockets.push(socket);
    await connect(socket);

    return socket;
  };

  /** What a subscribe is answered with: the subscription, or the refusal. */
  const answerTo = async (socket: Socket, topic: string) => {
    const correlationId = randomUUID();
    const answer = Promise.race([
      nextEvent<LiveSubscribed<ChatState>>(socket, LiveEvents.Subscribed).then((subscribed) => ({
        subscribed,
        refused: null,
      })),
      nextEvent<WsErrorPayload>(socket, WsErrorEvents.Exception).then((refused) => ({ subscribed: null, refused })),
    ]);
    socket.emit(LiveEvents.Subscribe, { topic, correlationId });
    const answered = await answer;

    expect(answered.subscribed?.correlationId ?? answered.refused?.correlationId).toBe(correlationId);

    return answered;
  };

  /** A socket of `actor`'s following the event's chat, failing the test unless it may. */
  const follower = async (actor: SessionActor, eventId: string): Promise<Socket> => {
    const socket = await connectedSocket(actor);
    const { refused } = await answerTo(socket, eventChatTopic(eventId));

    expect(refused).toBeNull();

    return socket;
  };

  /** Every frame `socket` receives from now on. */
  const framesOn = (socket: Socket): Received[] => {
    const received: Received[] = [];
    socket.onAny((event: string, payload: unknown) => received.push({ event, payload }));

    return received;
  };

  const chatFramesIn = (received: readonly Received[]): Received[] =>
    received.filter(({ event }) => CHAT_FRAMES.includes(event));

  const nextMessage = (socket: Socket, frame: ChatLiveFrames) => nextEvent<LiveFrame<ChatMessageWire>>(socket, frame);

  const revocation = (socket: Socket) => nextEvent<LiveRevoked>(socket, LiveEvents.Revoked);

  const stateChange = (socket: Socket) => nextEvent<LiveState<ChatState>>(socket, LiveEvents.State);

  const rsvp = (by: SessionActor, eventId: string, attendeeId: string, status: EventParticipationStatus) =>
    request(baseUrl)
      .patch(`${attendeesPath(eventId)}/${attendeeId}/status`)
      .set(by.headers)
      .send({ status })
      .expect(200);

  /** An event of a new host's, and someone who accepted an invite to it. */
  const hostAndParticipant = async (body: Record<string, unknown> = {}) => {
    const host = await actors.user();
    const participant = await actors.user();
    const eventId = await createdEventId(host, body);
    const { attendeeId } = await inviteAndAccept(baseUrl, host, participant, eventId);

    return { host, participant, eventId, attendeeId };
  };

  /**
   * Fails unless the next message reaches `control` and not `removed`, which
   * was taken off the live topic. The removed socket is given the time the
   * control took again, and a second.
   */
  const expectOnlyControlHears = async (
    host: SessionActor,
    eventId: string,
    control: Socket,
    removed: Socket,
  ): Promise<void> => {
    const received = framesOn(removed);
    const startedAt = Date.now();
    const heard = nextMessage(control, ChatLiveFrames.MessageCreated);
    const sent = await chat.sent(host, eventId, 'After the change');

    expect((await heard).data).toEqual(sent);
    await sleep(Date.now() - startedAt + 1_000);
    expect(chatFramesIn(received)).toEqual([]);
  };

  describe('delivery', () => {
    it('brings a send, an edit and a delete to a subscriber as REST answers them', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const socket = await follower(participant, eventId);
      const topic = eventChatTopic(eventId);

      const created = nextMessage(socket, ChatLiveFrames.MessageCreated);
      const sent = await chat.sent(host, eventId, 'Bring **snacks**');
      expect(await created).toEqual({ topic, data: sent });

      const edited = nextMessage(socket, ChatLiveFrames.MessageEdited);
      const changed = await chat.edited(host, eventId, sent.id, 'Bring drinks');
      expect(await edited).toEqual({ topic, data: changed });

      const deleted = nextMessage(socket, ChatLiveFrames.MessageDeleted);
      const response = await chat.delete(host, eventId, sent.id).expect(200);
      expect(await deleted).toEqual({ topic, data: response.body.chatMessage });
      expect(response.body.chatMessage).toMatchObject({ body: null, revision: 3 });
    });

    it("carries none of a deleted message's text, in its own frame or in a reply's", async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const marker = freshMarker();
      const original = await chat.sent(host, eventId, marker);
      const socket = await follower(participant, eventId);

      const deleted = nextMessage(socket, ChatLiveFrames.MessageDeleted);
      await chat.delete(host, eventId, original.id).expect(200);
      expect(JSON.stringify(await deleted)).not.toContain(marker);

      const created = nextMessage(socket, ChatLiveFrames.MessageCreated);
      await chat.sent(participant, eventId, { body: 'What was that?', replyToId: original.id });
      const reply = await created;
      expect(reply.data.replyTo).toMatchObject({ id: original.id, body: null });
      expect(JSON.stringify(reply)).not.toContain(marker);
    });

    it('brings a reaction change as REST answers it, and no frame for one repeated (#1548)', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const sent = await chat.sent(host, eventId, 'Which game?');
      const socket = await follower(participant, eventId);
      const received = framesOn(socket);
      const topic = eventChatTopic(eventId);
      const answered = (response: request.Response) =>
        chatMessageEnvelope(response, 'PUT or DELETE /api/events/:eventId/chat/messages/:messageId/reactions/:emoji');

      const added = nextMessage(socket, ChatLiveFrames.ReactionChanged);
      const reacted = answered(await chat.react(host, eventId, sent.id, '👍').expect(200));
      expect(await added).toEqual({ topic, data: reacted });
      expect(reacted).toMatchObject({ revision: 2, reactions: [{ emoji: '👍', userIds: [host.user.id] }] });

      await chat.react(host, eventId, sent.id, '👍').expect(200);

      // A later change's frame marks the end: the repeat came before it.
      const removed = nextMessage(socket, ChatLiveFrames.ReactionChanged);
      const unreacted = answered(await chat.unreact(host, eventId, sent.id, '👍').expect(200));
      expect(await removed).toEqual({ topic, data: unreacted });
      await sleep(1_000);

      expect(
        chatFramesIn(received).map(({ payload }) => (payload as LiveFrame<ChatMessageWire>).data.revision),
      ).toEqual([2, 3]);
    });

    // A read position is its owner's alone, so nothing tells anyone it moved,
    // and no message carries one (#1550).
    it('brings no frame when an attendee marks messages as read, and no read position with a send', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const socket = await follower(host, eventId);
      const received = framesOn(socket);

      const first = nextMessage(socket, ChatLiveFrames.MessageCreated);
      const sent = await chat.sent(host, eventId, 'Who is bringing what?');
      await first;

      await chat.markedRead(participant, eventId, sent.sequence);

      // Control: a frame sent after the mark arrives, so one the mark caused would have too.
      const second = nextMessage(socket, ChatLiveFrames.MessageCreated);
      await chat.sent(host, eventId, 'Snacks, anyone?');
      await second;
      await sleep(1_000);

      expect(received.map(({ event }) => event)).toEqual([
        ChatLiveFrames.MessageCreated,
        ChatLiveFrames.MessageCreated,
      ]);
      expect(JSON.stringify(received)).not.toContain('lastReadSequence');
    });

    it('brings no second frame for a send that is repeated', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const socket = await follower(participant, eventId);
      const received = framesOn(socket);
      const message = { body: 'Once', clientRequestId: `e2e-key-${randomUUID()}` };

      const first = await chat.sent(host, eventId, message);
      const repeat = await chat.sent(host, eventId, message);
      expect(repeat.id).toBe(first.id);

      // A later message's frame marks the end: the repeat came before it.
      const marked = nextMessage(socket, ChatLiveFrames.MessageCreated);
      await chat.sent(host, eventId, 'And then');
      await marked;
      await sleep(1_000);

      expect(chatFramesIn(received).map(({ payload }) => (payload as LiveFrame<ChatMessageWire>).data.body)).toEqual([
        'Once',
        'And then',
      ]);
    });
  });

  describe('taking access away', () => {
    it('revokes an attendee the host removes, who hears nothing after', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const [removed, control] = [await follower(participant, eventId), await follower(host, eventId)];

      const revoked = revocation(removed);
      await chat.removeAttendee(host, eventId, attendeeId).expect(200);

      expect(await revoked).toEqual({ topic: eventChatTopic(eventId), code: LIVE_TOPIC_NOT_FOUND });
      await expectOnlyControlHears(host, eventId, control, removed);
    });

    it('revokes a Maybe reader when the read level rises to Attending, and again when their RSVP drops', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const topic = eventChatTopic(eventId);
      await rsvp(participant, eventId, attendeeId, Maybe);
      const [maybe, control] = [await follower(participant, eventId), await follower(host, eventId)];

      const byLevel = revocation(maybe);
      await chat
        .setPolicy(host, eventId, {
          chatReadAccess: EventChatAccess.Attending,
          chatPostAccess: EventChatAccess.Attending,
        })
        .expect(200);
      expect(await byLevel).toEqual({ topic, code: 'EVENT_CHAT_READ_NOT_ALLOWED' });
      await expectOnlyControlHears(host, eventId, control, maybe);

      await rsvp(participant, eventId, attendeeId, Attending);
      const attending = await follower(participant, eventId);
      const byRsvp = revocation(attending);
      await rsvp(participant, eventId, attendeeId, Maybe);
      expect(await byRsvp).toEqual({ topic, code: 'EVENT_CHAT_READ_NOT_ALLOWED' });
      await expectOnlyControlHears(host, eventId, control, attending);
    });

    it('revokes all but those who moderate when the chat is turned off', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const [ordinary, moderating] = [await follower(participant, eventId), await follower(host, eventId)];

      const revoked = revocation(ordinary);
      await chat.setPolicy(host, eventId, { chatEnabled: false }).expect(200);

      expect(await revoked).toEqual({ topic: eventChatTopic(eventId), code: 'EVENT_CHAT_OFF' });
      await expectOnlyControlHears(host, eventId, moderating, ordinary);
    });

    it('revokes everyone when the event is deleted', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const followers = [await follower(host, eventId), await follower(participant, eventId)];

      const revoked = followers.map(revocation);
      await request(baseUrl).delete(`${EVENTS_PATH}/${eventId}`).set(host.headers).expect(200);

      const expected = { topic: eventChatTopic(eventId), code: LIVE_TOPIC_NOT_FOUND };
      expect(await Promise.all(revoked)).toEqual([expected, expected]);
    });
  });

  describe('a chat going read-only', () => {
    const readOnly = { post: expect.objectContaining({ allowed: false, refusal: 'EVENT_CHAT_READ_ONLY' }) };
    const writable = { post: expect.objectContaining({ allowed: true }) };

    it('tells its subscribers when the event is cancelled and reopened, and still brings them a delete', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const message = await chat.sent(participant, eventId, 'See you there');
      const socket = await follower(participant, eventId);
      const topic = eventChatTopic(eventId);

      const cancelled = stateChange(socket);
      await chat.transition(host, eventId, 'cancel').expect(200);
      expect(await cancelled).toEqual({ topic, state: expect.objectContaining(readOnly) });

      const deleted = nextMessage(socket, ChatLiveFrames.MessageDeleted);
      await chat.delete(participant, eventId, message.id).expect(200);
      expect((await deleted).data).toMatchObject({ id: message.id, body: null });

      const reopened = stateChange(socket);
      await chat.transition(host, eventId, 'reopen').expect(200);
      expect(await reopened).toEqual({ topic, state: expect.objectContaining(writable) });
    });

    it('tells its subscribers when a past event is archived and unarchived', async () => {
      const { host, participant, eventId } = await hostAndParticipant({
        occurrences: [{ startDate: hoursFromNow(-30), endDate: hoursFromNow(-26) }],
      });
      const socket = await follower(participant, eventId);
      const topic = eventChatTopic(eventId);

      const archived = stateChange(socket);
      await chat.transition(host, eventId, 'archive').expect(200);
      expect(await archived).toEqual({ topic, state: expect.objectContaining(readOnly) });

      const unarchived = stateChange(socket);
      await chat.transition(host, eventId, 'unarchive').expect(200);
      expect(await unarchived).toEqual({ topic, state: expect.objectContaining(writable) });
    });
  });

  // A host mute is told to the one attendee it is on, at once, and nobody
  // else is told anything (#1552).
  describe('a host mute', () => {
    it('tells the subscriber under a host mute when it is set and when it is lifted, and keeps their frames coming', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const topic = eventChatTopic(eventId);
      const [muted, control] = [await follower(participant, eventId), await follower(host, eventId)];
      const controlReceived = framesOn(control);
      const until = new Date(Date.now() + 3_600_000).toISOString();

      const [setOn] = await Promise.all([stateChange(muted), chat.muted(host, eventId, attendeeId, { until })]);
      expect(setOn).toEqual({
        topic,
        state: expect.objectContaining({
          post: { allowed: false, refusal: 'EVENT_CHAT_MUTED', mutedUntil: until },
        }),
      });

      // Still on the live topic: the subscriber under a host mute hears what others write.
      const [heard, sent] = await Promise.all([
        nextMessage(muted, ChatLiveFrames.MessageCreated),
        chat.sent(host, eventId, 'Still here'),
      ]);
      expect(heard.data).toEqual(sent);

      // A change of the end is told too.
      const later = new Date(Date.now() + 7_200_000).toISOString();
      const [changed] = await Promise.all([
        stateChange(muted),
        chat.muted(host, eventId, attendeeId, { until: later }),
      ]);
      expect(changed).toEqual({
        topic,
        state: expect.objectContaining({ post: expect.objectContaining({ allowed: false, mutedUntil: later }) }),
      });

      const [liftedOn] = await Promise.all([stateChange(muted), chat.unmuted(host, eventId, attendeeId)]);
      expect(liftedOn).toEqual({ topic, state: expect.objectContaining({ post: { allowed: true } }) });

      const [heardAgain, sentAgain] = await Promise.all([
        nextMessage(muted, ChatLiveFrames.MessageCreated),
        chat.sent(participant, eventId, 'Back'),
      ]);
      expect(heardAgain.data).toEqual(sentAgain);

      // The host's own socket was never told its state changed.
      expect(controlReceived.filter(({ event }) => event === LiveEvents.State)).toEqual([]);
    });

    it('tells a subscriber under a host mute with no end that none is known', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const socket = await follower(participant, eventId);

      const [setOn] = await Promise.all([stateChange(socket), chat.muted(host, eventId, attendeeId)]);

      expect(setOn).toEqual({
        topic: eventChatTopic(eventId),
        state: expect.objectContaining({
          post: { allowed: false, refusal: 'EVENT_CHAT_MUTED', mutedUntil: null },
        }),
      });
    });

    it('tells no other subscriber, in the event or beside it', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const bystander = await actors.user();
      await inviteAndAccept(baseUrl, host, bystander, eventId);
      const [muted, other] = [await follower(participant, eventId), await follower(bystander, eventId)];
      const received = framesOn(other);

      await Promise.all([stateChange(muted), chat.muted(host, eventId, attendeeId)]);

      // Their own change comes after the host mute's, so their frames have had the time.
      await Promise.all([
        nextMessage(other, ChatLiveFrames.MessageCreated),
        chat.sent(host, eventId, 'Nothing about them'),
      ]);
      await sleep(1_000);

      expect(received.filter(({ event }) => event === LiveEvents.State)).toEqual([]);
    });
  });

  describe('an event role', () => {
    it('tells the subscriber whose event role changed whether they may still post, and keeps their frames coming (#1547)', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      await chat.setPolicy(host, eventId, { chatSpectatorsMayPost: false }).expect(200);
      const topic = eventChatTopic(eventId);
      const [changed, control] = [await follower(participant, eventId), await follower(host, eventId)];
      const controlReceived = framesOn(control);

      const changeTo = (role: SystemRole) =>
        request(baseUrl)
          .patch(`${attendeesPath(eventId)}/${attendeeId}/role`)
          .set(host.headers)
          .send({ role })
          .expect(200);

      const [spectating] = await Promise.all([stateChange(changed), changeTo(SystemRole.EventSpectator)]);
      expect(spectating).toEqual({
        topic,
        state: expect.objectContaining({ post: expect.objectContaining({ allowed: false }) }),
      });

      // Still on the live topic: a spectator reads the chat.
      const [heard, sent] = await Promise.all([
        nextMessage(changed, ChatLiveFrames.MessageCreated),
        chat.sent(host, eventId, 'Still here'),
      ]);
      expect(heard.data).toEqual(sent);

      const [participating] = await Promise.all([stateChange(changed), changeTo(SystemRole.EventParticipant)]);
      expect(participating).toEqual({ topic, state: expect.objectContaining({ post: { allowed: true } }) });

      // The host's own socket was never told its state changed.
      expect(controlReceived.filter(({ event }) => event === LiveEvents.State)).toEqual([]);
    });
  });

  // Typing is relayed, never stored: the others hear who, and nothing is written (#1549).
  describe('typing', () => {
    const type = (socket: Socket, eventId: string): void => {
      socket.emit(LiveEvents.Signal, { topic: eventChatTopic(eventId), name: 'typing', correlationId: randomUUID() });
    };

    const nextTyping = (socket: Socket) => nextEvent<LiveFrame<{ userId: string }>>(socket, ChatLiveFrames.Typing);

    const typingIn = (received: readonly Received[]): unknown[] =>
      received.filter(({ event }) => event === ChatLiveFrames.Typing).map(({ payload }) => payload);

    const refusalsIn = (received: readonly Received[]): unknown[] =>
      received.filter(({ event }) => event === WsErrorEvents.Exception).map(({ payload }) => payload);

    /**
     * Sends a message and waits for each socket's frame of it, then the time that took again, and a second. A signal
     * that is dropped is answered nothing, so its decision may still be under way when the message arrives.
     */
    const afterAMessage = async (host: SessionActor, eventId: string, ...heardBy: Socket[]): Promise<void> => {
      const startedAt = Date.now();
      const frames = heardBy.map((socket) => nextMessage(socket, ChatLiveFrames.MessageCreated));
      await chat.sent(host, eventId, 'And then');
      await Promise.all(frames);
      await sleep(Date.now() - startedAt + 1_000);
    };

    /**
     * The rows typing could plausibly write: the chat's messages, chat states and counter, and the settings of those
     * in it. Whole rows, so that a change to one shows as a new one does. Nothing writes to them after a request has
     * answered, unlike the notification and audit tables.
     */
    const chatRows = async (eventId: string, userIds: string[]) => ({
      counters: await db.client.eventChatCounter.findMany({ where: { eventId } }),
      messages: await db.client.eventChatMessage.findMany({ where: { eventId }, orderBy: { id: 'asc' } }),
      settings: await db.client.userPreferences.findMany({
        where: { userId: { in: userIds } },
        orderBy: { userId: 'asc' },
      }),
      states: await db.client.eventChatState.findMany({ where: { attendee: { eventId } }, orderBy: { id: 'asc' } }),
    });

    it('tells the others who is typing, and no socket of the typist, and drops an immediate repeat (#1549)', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const topic = eventChatTopic(eventId);
      const typist = await follower(participant, eventId);
      const secondTab = await follower(participant, eventId);
      const reader = await follower(host, eventId);
      const [atTypist, atSecondTab, atReader] = [framesOn(typist), framesOn(secondTab), framesOn(reader)];

      const heard = nextTyping(reader);
      type(typist, eventId);
      expect(await heard).toEqual({ topic, data: { userId: participant.user.id } });

      type(typist, eventId);
      await afterAMessage(host, eventId, reader, typist, secondTab);

      expect(typingIn(atReader)).toHaveLength(1);
      expect(typingIn(atTypist)).toEqual([]);
      expect(typingIn(atSecondTab)).toEqual([]);
      expect(refusalsIn(atTypist)).toEqual([]);

      // The second tab does hear someone else type.
      const back = nextTyping(secondTab);
      type(reader, eventId);
      expect(await back).toEqual({ topic, data: { userId: host.user.id } });
    });

    it('refuses someone under a host mute, naming its end, and nobody hears it (#1549)', async () => {
      const { host, participant, eventId, attendeeId } = await hostAndParticipant();
      const bystander = await actors.user();
      await inviteAndAccept(baseUrl, host, bystander, eventId);
      const [muted, other, reader] = [
        await follower(participant, eventId),
        await follower(bystander, eventId),
        await follower(host, eventId),
      ];
      const until = new Date(Date.now() + 3_600_000).toISOString();
      await Promise.all([stateChange(muted), chat.muted(host, eventId, attendeeId, { until })]);
      const atReader = framesOn(reader);

      const refusal = nextEvent<WsErrorPayload>(muted, WsErrorEvents.Exception);
      type(muted, eventId);
      expect(await refusal).toMatchObject({
        statusCode: 403,
        code: 'EVENT_CHAT_MUTED',
        mutedUntil: until,
        pattern: LiveEvents.Signal,
      });

      // Someone else's typing does arrive.
      const heard = nextTyping(reader);
      type(other, eventId);
      await heard;
      await afterAMessage(host, eventId, reader);

      expect(typingIn(atReader)).toEqual([{ topic: eventChatTopic(eventId), data: { userId: bystander.user.id } }]);
    });

    it('relays nothing, and answers nothing, for someone who turned sharing typing off (#1549)', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const bystander = await actors.user();
      await inviteAndAccept(baseUrl, host, bystander, eventId);
      await request(baseUrl)
        .patch('/api/users/me/settings')
        .set(participant.headers)
        .send({ shareTyping: false })
        .expect(200);
      const [quiet, other, reader] = [
        await follower(participant, eventId),
        await follower(bystander, eventId),
        await follower(host, eventId),
      ];
      const [atQuiet, atReader] = [framesOn(quiet), framesOn(reader)];

      type(quiet, eventId);
      // Sent after, and it asks more of the server than a signal that is dropped on the setting.
      const heard = nextTyping(reader);
      type(other, eventId);
      await heard;
      await afterAMessage(host, eventId, reader, quiet);

      expect(typingIn(atReader)).toEqual([{ topic: eventChatTopic(eventId), data: { userId: bystander.user.id } }]);
      expect(refusalsIn(atQuiet)).toEqual([]);
    });

    it('writes no row and no audit entry (#1549)', async () => {
      const { host, participant, eventId } = await hostAndParticipant();
      const typist = await follower(participant, eventId);
      const reader = await follower(host, eventId);
      const rows = () => chatRows(eventId, [host.user.id, participant.user.id]);
      const before = await rows();

      // Audit rows are written after what caused them was answered, so they are counted once the listener has caught up.
      const { auditRows } = await auditRowsDuring(baseUrl, db.client, participant, async () => {
        const heard = nextTyping(reader);
        type(typist, eventId);
        await heard;
      });

      expect(auditRows).toBe(0);
      expect(await rows()).toEqual(before);

      // The comparison does see a write.
      await chat.sent(host, eventId, 'Written');
      expect(await rows()).not.toEqual(before);
    });
  });

  describe('who may subscribe, as REST reads', () => {
    /** Fails unless a subscribe is answered as the history read is: both admit, or both refuse with one code. */
    const expectParity = async (actor: SessionActor, eventId: string) => {
      const history = await chat.history(actor, eventId);
      const { refused, subscribed } = await answerTo(await connectedSocket(actor), eventChatTopic(eventId));

      if (history.status === 200) {
        expect(refused).toBeNull();
        expect(subscribed?.topic).toBe(eventChatTopic(eventId));

        return true;
      }

      // A chat the caller has no part in is every live topic's not-found.
      const code = history.body.code === 'EVENT_CHAT_NOT_FOUND' ? LIVE_TOPIC_NOT_FOUND : history.body.code;
      expect(refused).toMatchObject({ statusCode: history.status, code });

      return false;
    };

    it.each([
      ['the Owner', () => actors.owner()],
      ['an Admin', () => actors.admin()],
      ['a Moderator', () => actors.moderator()],
    ])('refuses %s who does not attend', async (_who, elevatedUser) => {
      // First: the Owner is minted only while no one holds a role.
      const elevated = await elevatedUser();
      const host = await actors.user();
      const eventId = await createdEventId(host);

      await expect(expectParity(elevated, eventId)).resolves.toBe(false);
      await expect(expectParity(host, eventId)).resolves.toBe(true);
    });

    it('refuses a household member who does not attend', async () => {
      const host = await actors.user();
      const member = await actors.user();
      const { household } = await actors.householdWithMembers({
        owner: host,
        members: [{ actor: member, role: SystemRole.HouseholdMember }],
      });
      const eventId = await createdEventId(host, { householdId: household.id });

      await expect(expectParity(member, eventId)).resolves.toBe(false);
      await expect(expectParity(host, eventId)).resolves.toBe(true);
    });

    it('admits each RSVP at each read level exactly as the history does', async () => {
      const host = await actors.user();
      const eventId = await createdEventId(host);
      const attendees: { actor: SessionActor; status: EventParticipationStatus }[] = [];

      for (const status of [Attending, Invited, Maybe, NotAttending]) {
        const actor = await actors.user();
        const { attendeeId } = await inviteAndAccept(baseUrl, host, actor, eventId);
        // Accepting seats them Attending; the host moves them from there.
        if (status !== Attending) {
          await rsvp(host, eventId, attendeeId, status);
        }

        attendees.push({ actor, status });
      }

      for (const level of Object.values(EventChatAccess)) {
        await chat.setPolicy(host, eventId, { chatReadAccess: level, chatPostAccess: level }).expect(200);

        for (const { actor, status } of attendees) {
          expect({ level, status, admitted: await expectParity(actor, eventId) }).toEqual({
            level,
            status,
            admitted: ADMITTED[level].includes(status),
          });
        }
      }
    });

    /**
     * A frame goes to every subscriber, so it can't leave a message out for one
     * of them. A reader denied one message keeps the REST read, clipped, and is
     * refused the live topic. No route writes such a denial today.
     */
    it('refuses a reader denied one message of the chat, whom the history still serves the rest', async () => {
      const host = await actors.user();
      const admin = await actors.admin();
      const denied = await actors.user();
      const attendee = await actors.user();
      const eventId = await createdEventId(host);
      const hidden = await chat.sent(host, eventId, 'Not for them');
      const shown = await chat.sent(host, eventId, 'For everyone');
      // A read with no condition of its own, pinned to the one message, before
      // the user's first request, so no ability of theirs is kept from before it.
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
      await inviteAndAccept(baseUrl, host, denied, eventId);
      await inviteAndAccept(baseUrl, host, attendee, eventId);

      const page = await chat.page(denied, eventId);
      expect(page.messages.map(({ id }) => id)).toEqual([shown.id]);

      const { refused } = await answerTo(await connectedSocket(denied), eventChatTopic(eventId));
      expect(refused).toMatchObject({ statusCode: 403, code: 'EVENT_CHAT_READ_NOT_ALLOWED' });

      // Control: an attendee like them in every other way follows it.
      await follower(attendee, eventId);
    });
  });
});
