import { AuthService } from '@bge/auth';
import { databaseUnreachable } from '@bge/database/testing';
import { CodedHttpException, DatabaseUnavailableException, t } from '@bge/i18n';
import type { LiveAuthorization, LivePublisher, LiveSignalVerdict, LiveSubscribed } from '@bge/live';
import {
  LiveEvents,
  liveTopicRoom,
  MAX_LIVE_SIGNAL_NAME_LENGTH,
  MAX_LIVE_TOPIC_LENGTH,
  MAX_LIVE_TOPICS_PER_SOCKET,
} from '@bge/live';
import { PoliciesGuard } from '@bge/permissions';
import type { WsErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Namespace } from 'socket.io';
import type { Socket as ClientSocket } from 'socket.io-client';
import { endSessionOnEveryNamespace } from '../base/authenticated.gateway';
import { LiveFrameOrder } from './live-frame-order';
import { LiveRecheck } from './live-recheck.service';
import { LiveSignalInterval } from './live-signal-interval';
import { SocketLivePublisher } from './socket-live.publisher';
import type { Frame, LiveHarness, NoteState, NoteTopicType, SubscribeAnswer } from './testing/live-harness';
import { noteTopic, PublishingFeature, sessionIdOf, SHARED, startLiveHarness, until } from './testing/live-harness';

const OWNER = 'user-owner';
const OTHER = 'user-other';
const IDLE = 'user-idle';

/** The catalog's copy for a 500, which a frame's answer carries (#527). */
const FAILED =
  "Something went wrong on the server, so your request wasn't completed. Try again, and if it keeps happening, tell the server's admin";

/** The catalog's copy for a database outage (#1172). */
const DATABASE_UNAVAILABLE =
  "The server can't reach its database right now, so your request wasn't completed. Try again in a little while.";

/** The catalog's copy for LIVE_TOPIC_NOT_FOUND (#1533). */
const NOT_FOUND = "This live topic can't be found.";

/** The catalog's copy for LIVE_TOPIC_INVALID (#1533). */
const INVALID = "This isn't a live topic the server offers.";

/**
 * The live namespace over a real socket.io server and client (#1533). A live
 * topic type decides who may follow its live topics, as the subscriber, and
 * the gateway is the boundary that enforces it: only a socket the type allowed
 * is ever in a live topic's room, so only it hears a publish.
 */
describe('LiveGateway (over a real socket) (#1533)', () => {
  let harness: LiveHarness;
  let app: INestApplication;
  let namespace: Namespace;
  let note: NoteTopicType;
  let publisher: LivePublisher;
  let attachedPublisher: unknown;

  beforeAll(async () => {
    harness = await startLiveHarness();
    ({ app, attachedPublisher, namespace, note, publisher } = harness);
  });

  afterEach(async () => {
    await harness.reset();
  });

  afterAll(async () => {
    await harness.close();
  });

  const connectedAs = (userId: string): Promise<ClientSocket> => harness.connectedAs(userId);
  const framesOf = (socket: ClientSocket): Frame[] => harness.framesOf(socket);

  const membersOf = (topic: string): string[] => harness.membersOf(topic);
  const sentinel = (socket: ClientSocket, userId: string): Promise<void> => harness.sentinel(socket, userId);
  const subscribe = (socket: ClientSocket, frame: Record<string, unknown>): Promise<SubscribeAnswer> =>
    harness.subscribe(socket, frame);
  const subscribed = (socket: ClientSocket, topic: string): Promise<LiveSubscribed<unknown>> =>
    harness.subscribed(socket, topic);

  /** Subscribes and fails the test unless it is refused. */
  const refused = async (socket: ClientSocket, frame: Record<string, unknown>): Promise<WsErrorPayload> => {
    const answer = await subscribe(socket, frame);
    if (!('refused' in answer)) {
      throw new Error(`Subscribe ${JSON.stringify(frame)} was answered topic:subscribed`);
    }

    return answer.refused;
  };

  /**
   * Holds the next `authorize` until `release` is called, then answers with
   * `answer`, the type's own answer by default. `started` resolves once it is
   * held, and `answered` once it has answered or thrown and the handler has
   * had a turn to act on it.
   */
  const holdNextAuthorize = (answer?: () => Promise<LiveAuthorization<NoteState>>) => {
    let release: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    let markAnswered: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const answered = new Promise<void>((resolve) => (markAnswered = resolve));
    const authorize = note.authorize.bind(note);

    const spy = jest.spyOn(note, 'authorize').mockImplementationOnce(async (subscriber, params) => {
      markStarted();
      await gate;

      try {
        return await (answer ? answer() : authorize(subscriber, params));
      } finally {
        // The handler resumes on the next microtasks; give it a turn first.
        setImmediate(markAnswered);
      }
    });

    return { answered: answered.then(() => delay(20)), release: () => release(), spy, started };
  };

  /**
   * Holds the next frame in `WsSessionGuard`, which looks the session up on
   * every frame, until `release` is called. `started` resolves once it is
   * held. The frames after it pass, so they can reach their handlers first.
   */
  const holdNextSessionLookup = () => {
    let release: () => void = () => undefined;
    let markStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const auth = app.get(AuthService);
    const lookup = auth.getSessionFromHeaders.bind(auth);

    jest.spyOn(auth, 'getSessionFromHeaders').mockImplementationOnce(async (...args) => {
      markStarted();
      await gate;

      return lookup(...args);
    });

    return { release: () => release(), started };
  };

  /**
   * Whether the gateway has dropped a `frame` overtaken by a later frame about
   * the same live topic. Such a frame is never answered, so the log is the
   * only sign it was handled.
   */
  const overtakenLog = () => {
    const debug = jest.spyOn(Logger.prototype, 'debug');

    return (frame: 'subscribe' | 'unsubscribe'): boolean =>
      debug.mock.calls.some(([message]) => String(message).startsWith(`Live ${frame} overtaken by a later frame`));
  };

  describe('wiring (#1533)', () => {
    // A feature lib's provider injects the token and nothing else, so LiveModule
    // must be global for it to resolve at all (#1533).
    it('gives a feature module that imports nothing of the live namespace the publisher the gateway attached (#1533)', () => {
      const { publisher: injected } = app.get(PublishingFeature);

      expect(injected).toBeInstanceOf(SocketLivePublisher);
      expect(injected).toBe(attachedPublisher);
    });
  });

  describe('delivery (#1533)', () => {
    it('delivers a published frame to a subscribed socket, as { topic, data } (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      await subscribed(socket, topic);
      const delivered = new Promise<unknown>((resolve) => socket.once('note:changed', resolve));

      publisher.publish(topic, 'note:changed', { body: 'milk' });

      expect(await delivered).toEqual({ topic, data: { body: 'milk' } });
    });

    it('a socket subscribed to nothing receives nothing from any publish (#1533)', async () => {
      const [owner, idle] = await Promise.all([connectedAs(OWNER), connectedAs(IDLE)]);
      const [first, second] = [noteTopic(OWNER, 'first'), noteTopic(OWNER, 'second')];
      await subscribed(owner, first);
      await subscribed(owner, second);
      const frames = framesOf(idle);

      publisher.publish(first, 'note:changed', { body: 'one' });
      publisher.publish(second, 'note:changed', { body: 'two' });
      await sentinel(idle, IDLE);

      expect(frames.map(({ event }) => event)).toEqual(['sentinel']);
    });
  });

  describe('a subscribe (#1533)', () => {
    it('answers a subscribe with topic:subscribed, carrying its correlation id and state (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const frame = { correlationId: randomUUID(), topic: noteTopic(OWNER, 'groceries') };

      expect(await subscribe(socket, frame)).toEqual({
        subscribed: { topic: frame.topic, correlationId: frame.correlationId, state: { owner: true } },
      });
    });

    it('refuses a live topic that does not exist and one the subscriber cannot read with the same code and copy (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const missing = { correlationId: randomUUID(), topic: 'note:missing' };
      const theirs = { correlationId: randomUUID(), topic: noteTopic(OTHER, 'diary') };

      const answers = [await refused(socket, missing), await refused(socket, theirs)];

      expect(answers).toEqual(
        [missing, theirs].map(({ correlationId }) => ({
          statusCode: 404,
          error: 'Not Found',
          code: 'LIVE_TOPIC_NOT_FOUND',
          message: NOT_FOUND,
          pattern: 'subscribe',
          correlationId,
        })),
      );
    });

    it('refuses a live topic no type offers, and a malformed one, as LIVE_TOPIC_INVALID (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const unoffered = { correlationId: randomUUID(), topic: 'chess:1' };
      const malformed = { correlationId: randomUUID(), topic: 'note:has spaces' };

      const answers = [await refused(socket, unoffered), await refused(socket, malformed)];

      expect(answers).toEqual(
        [unoffered, malformed].map(({ correlationId }) => ({
          statusCode: 400,
          error: 'Bad Request',
          code: 'LIVE_TOPIC_INVALID',
          message: INVALID,
          pattern: 'subscribe',
          correlationId,
        })),
      );
      expect(note.subscribers).toEqual([]);
    });

    it("passes a type's own code through to someone who can read the resource (#1533)", async () => {
      const socket = await connectedAs(OWNER);
      const frame = { correlationId: randomUUID(), topic: noteTopic(OWNER, 'locked') };

      expect(await refused(socket, frame)).toMatchObject({
        statusCode: 403,
        code: 'NOTE_LOCKED',
        pattern: 'subscribe',
        correlationId: frame.correlationId,
      });
      // Someone who can't read it learns only that it isn't there.
      const other = await connectedAs(OTHER);
      expect(await refused(other, { correlationId: randomUUID(), topic: frame.topic })).toMatchObject({
        statusCode: 404,
        code: 'LIVE_TOPIC_NOT_FOUND',
      });
    });

    it('a refused socket is never joined: a later publish does not reach it (#1533)', async () => {
      const [owner, other] = await Promise.all([connectedAs(OWNER), connectedAs(OTHER)]);
      const topic = noteTopic(OWNER, 'groceries');
      await refused(other, { correlationId: randomUUID(), topic });
      await subscribed(owner, topic);
      const frames = framesOf(other);

      publisher.publish(topic, 'note:changed', { body: 'milk' });
      await sentinel(other, OTHER);

      expect(frames.map(({ event }) => event)).toEqual(['sentinel']);
      expect(membersOf(topic)).toEqual([owner.id]);
    });

    it('gives authorize the subscriber, from the connection (#1533)', async () => {
      const socket = await connectedAs(OWNER);

      await subscribed(socket, noteTopic(OWNER, 'groceries'));

      expect(note.subscribers).toEqual([
        { actor: { kind: 'user', userId: OWNER }, sessionId: sessionIdOf(OWNER), userId: OWNER },
      ]);
    });
  });

  describe('an unsubscribe (#1533)', () => {
    it('stops delivering after unsubscribe, and ignores an unsubscribe of a live topic never subscribed (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      await subscribed(socket, topic);
      const frames = framesOf(socket);

      socket.emit(LiveEvents.Unsubscribe, { topic: noteTopic(OWNER, 'never-subscribed') });
      // A correlation id is accepted, though a valid unsubscribe is never answered.
      socket.emit(LiveEvents.Unsubscribe, { correlationId: randomUUID(), topic });
      await until(() => membersOf(topic).length === 0);
      publisher.publish(topic, 'note:changed', { body: 'milk' });
      await sentinel(socket, OWNER);

      // No answer to either unsubscribe, no refusal, and no frame after it.
      expect(frames.map(({ event }) => event)).toEqual(['sentinel']);
      expect(socket.connected).toBe(true);
    });

    // A refusal echoes the correlation id a client tags its frames with, and
    // the refused unsubscribe leaves the socket where it was (#1533).
    it('refuses an unsubscribe whose correlation id is not a UUID, echoing it, and stays subscribed (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      await subscribed(socket, topic);
      const refusal = new Promise<WsErrorPayload>((resolve) => socket.once(WsErrorEvents.Exception, resolve));

      socket.emit(LiveEvents.Unsubscribe, { correlationId: 'not-a-uuid', topic });

      expect(await refusal).toMatchObject({ statusCode: 400, pattern: 'unsubscribe', correlationId: 'not-a-uuid' });
      expect(membersOf(topic)).toEqual([socket.id]);
    });
  });

  describe('the cap of live topics per socket (#1533)', () => {
    /** Subscribes `socket` to its owner's `count` distinct notes. */
    const subscribeMany = async (socket: ClientSocket, count: number): Promise<string[]> => {
      const topics = Array.from({ length: count }, (_, index) => noteTopic(OWNER, `note-${index}`));
      await Promise.all(topics.map((topic) => subscribed(socket, topic)));

      return topics;
    };

    it('refuses the 201st live topic on one socket with LIVE_TOPIC_LIMIT_REACHED and max 200 (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      await subscribeMany(socket, MAX_LIVE_TOPICS_PER_SOCKET);
      const frame = { correlationId: randomUUID(), topic: noteTopic(OWNER, 'one-too-many') };

      expect(await refused(socket, frame)).toEqual({
        statusCode: 409,
        error: 'Conflict',
        code: 'LIVE_TOPIC_LIMIT_REACHED',
        message: 'One connection can follow at most 200 live topics. Stop following one before adding another.',
        max: 200,
        pattern: 'subscribe',
        correlationId: frame.correlationId,
      });
      // Refused before any type was asked.
      expect(note.subscribers).toHaveLength(MAX_LIVE_TOPICS_PER_SOCKET);
      expect(membersOf(frame.topic)).toEqual([]);
    });

    it('answers a second subscribe to the same live topic again, counted once at the cap (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      const fresh: NoteState = { owner: true, checkedAgain: true };

      await subscribed(socket, topic);
      jest.spyOn(note, 'authorize').mockResolvedValueOnce({ allowed: true, state: fresh });

      // Asked again, with the state as it is now.
      expect(await subscribed(socket, topic)).toMatchObject({ topic, state: fresh });
      expect(membersOf(topic)).toEqual([socket.id]);

      // At the cap, the live topics it already follows are still answered.
      const topics = await subscribeMany(socket, MAX_LIVE_TOPICS_PER_SOCKET - 1);
      expect(await subscribed(socket, topic)).toMatchObject({ topic, state: { owner: true } });
      expect(await subscribed(socket, topics[0])).toMatchObject({ topic: topics[0] });
      expect(
        await refused(socket, { correlationId: randomUUID(), topic: noteTopic(OWNER, 'past-the-cap') }),
      ).toMatchObject({ code: 'LIVE_TOPIC_LIMIT_REACHED' });
    });

    // A subscribe waits on its type before it joins, so the cap counts the
    // live topics still being subscribed too, or subscribes sent together
    // would all pass before any joined (#1533).
    it('counts a subscribe still in flight toward the cap (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      await subscribeMany(socket, MAX_LIVE_TOPICS_PER_SOCKET - 1);
      const held = holdNextAuthorize();
      const last = { correlationId: randomUUID(), topic: noteTopic(OWNER, 'the-last-one') };
      const lastAnswer = subscribe(socket, last);
      await held.started;

      const pastTheCap = noteTopic(OWNER, 'past-the-cap');
      expect(await refused(socket, { correlationId: randomUUID(), topic: pastTheCap })).toMatchObject({
        code: 'LIVE_TOPIC_LIMIT_REACHED',
      });

      // Subscribing again to the live topic in flight is never refused for the cap.
      expect(await subscribed(socket, last.topic)).toMatchObject({ topic: last.topic });
      held.release();
      await held.answered;

      expect(membersOf(pastTheCap)).toEqual([]);
      expect(membersOf(last.topic)).toEqual([socket.id]);
      // The overtaken subscribe is never answered; the later one settled it.
      await expect(Promise.race([lastAnswer, delay(50).then(() => 'unanswered')])).resolves.toBe('unanswered');
    });
  });

  describe('a re-subscribe that fails (#1533)', () => {
    it('leaves the room when a re-subscribe is refused (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      await subscribed(socket, topic);
      jest.spyOn(note, 'authorize').mockResolvedValueOnce({ allowed: false, refusal: 'not-found' });

      expect(await refused(socket, { correlationId: randomUUID(), topic })).toMatchObject({
        statusCode: 404,
        code: 'LIVE_TOPIC_NOT_FOUND',
      });
      expect(membersOf(topic)).toEqual([]);
    });

    it('leaves the room when authorize throws unexpectedly on a re-subscribe, and stays connected (#1533)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      await subscribed(socket, topic);
      jest.spyOn(note, 'authorize').mockRejectedValueOnce(new Error('a bug in the type'));
      const frames = framesOf(socket);

      expect(await refused(socket, { correlationId: randomUUID(), topic })).toMatchObject({ statusCode: 500 });
      expect(membersOf(topic)).toEqual([]);

      publisher.publish(topic, 'note:changed', { body: 'milk' });
      await sentinel(socket, OWNER);
      expect(frames.map(({ event }) => event)).toEqual([WsErrorEvents.Exception, 'sentinel']);
      expect(socket.connected).toBe(true);
    });
  });

  describe('races (#1533)', () => {
    it('never joins a socket that disconnected while authorize ran (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const socketId = String(socket.id);
      const topic = noteTopic(OWNER, 'groceries');
      const held = holdNextAuthorize();

      socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic });
      await held.started;
      socket.disconnect();
      await until(() => !namespace.sockets.has(socketId));
      held.release();
      await held.answered;

      expect(membersOf(topic)).toEqual([]);
      expect(await namespace.in(liveTopicRoom(topic)).fetchSockets()).toEqual([]);
    });

    // A socket being refused stays connected while its auth:error flushes, so
    // checking only `connected` would join it to a room it would hear until
    // the disconnect (#1535).
    it('never joins a socket whose session ended while authorize ran (#1535)', async () => {
      // A user of its own: each namespace remembers the end, and would refuse the user's next socket.
      const user = 'user-ending-mid-subscribe';
      const socket = await connectedAs(user);
      const topic = noteTopic(user, 'groceries');
      const held = holdNextAuthorize();
      const told = new Promise<WsErrorPayload>((resolve) => socket.once(WsErrorEvents.AuthError, resolve));

      socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic });
      await held.started;
      endSessionOnEveryNamespace({ kind: 'session', sessionId: sessionIdOf(user), userId: user });
      expect(await told).toMatchObject({ statusCode: 401 });
      held.release();
      await held.answered;

      expect(socket.connected).toBe(true);
      expect(membersOf(topic)).toEqual([]);
    });

    // A later frame about the same live topic decides, so an older allow that
    // answers after it can't put the socket back in the room (#1533).
    it('never joins on an older allow that answers after a later subscribe to the same live topic was refused (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      const held = holdNextAuthorize();
      held.spy.mockResolvedValueOnce({ allowed: false, refusal: 'not-found' });
      const frames = framesOf(socket);
      const first = { correlationId: randomUUID(), topic };

      socket.emit(LiveEvents.Subscribe, first);
      await held.started;
      expect(await refused(socket, { correlationId: randomUUID(), topic })).toMatchObject({
        code: 'LIVE_TOPIC_NOT_FOUND',
      });
      held.release();
      await held.answered;

      expect(membersOf(topic)).toEqual([]);
      publisher.publish(topic, 'note:changed', { body: 'milk' });
      await sentinel(socket, OWNER);
      // The older subscribe is not answered: the refusal is the last word.
      expect(frames.map(({ event }) => event)).toEqual([WsErrorEvents.Exception, 'sentinel']);
    });

    // The later subscribe's allow stands, so an older answer that fails after
    // it neither takes the socket out of the room nor is answered. A refusal
    // is expected and stays quiet; anything else, such as a bug or an outage,
    // is logged at error level, since nothing else will report it (#1533).
    it.each([
      ['refused', async (): Promise<LiveAuthorization<NoteState>> => ({ allowed: false, refusal: 'not-found' }), []],
      [
        'thrown',
        async (): Promise<LiveAuthorization<NoteState>> => {
          throw new Error('a bug in the type');
        },
        [
          [
            expect.stringMatching(/overtaken.*: a bug in the type$/),
            expect.stringMatching(/^Error: a bug in the type\n\s+at /),
          ],
        ],
      ],
      // An HTTP exception is a refusal only below 500: a 5xx is an outage the
      // type answered, which is as unreported as a bug once overtaken (#1533).
      [
        'thrown as a 5xx HTTP exception',
        async (): Promise<LiveAuthorization<NoteState>> => {
          throw new DatabaseUnavailableException(new Error('connection refused'));
        },
        [
          [
            expect.stringMatching(/overtaken.*: errors\.database\.unavailable$/),
            expect.stringMatching(/^DatabaseUnavailableException: errors\.database\.unavailable\n\s+at /),
          ],
        ],
      ],
    ])(
      'keeps a later allowed subscribe in the room when an older one to the same live topic is then %s (#1533)',
      async (_outcome, answer, loggedErrors) => {
        const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        const socket = await connectedAs(OWNER);
        const topic = noteTopic(OWNER, 'groceries');
        const held = holdNextAuthorize(answer);
        const frames = framesOf(socket);
        const older = { correlationId: randomUUID(), topic };

        socket.emit(LiveEvents.Subscribe, older);
        await held.started;
        await subscribed(socket, topic);
        held.release();
        await held.answered;

        expect(membersOf(topic)).toEqual([socket.id]);
        publisher.publish(topic, 'note:changed', { body: 'milk' });
        await sentinel(socket, OWNER);
        expect(frames.map(({ event }) => event)).toEqual([LiveEvents.Subscribed, 'note:changed', 'sentinel']);
        expect(frames.filter(({ args }) => JSON.stringify(args).includes(older.correlationId))).toEqual([]);
        expect(logged.mock.calls).toEqual(loggedErrors);
      },
    );

    it('never joins on an older allow that answers after an unsubscribe of the same live topic (#1533)', async () => {
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      const held = holdNextAuthorize();
      const frames = framesOf(socket);

      socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic });
      await held.started;

      // The unsubscribe is never answered, so its leave shows it was handled.
      const serverSocket = namespace.sockets.get(String(socket.id));
      const leave = jest.spyOn(serverSocket as NonNullable<typeof serverSocket>, 'leave');
      socket.emit(LiveEvents.Unsubscribe, { topic });
      await until(() => leave.mock.calls.some(([room]) => room === liveTopicRoom(topic)));
      held.release();
      await held.answered;

      expect(membersOf(topic)).toEqual([]);
      publisher.publish(topic, 'note:changed', { body: 'milk' });
      await sentinel(socket, OWNER);
      expect(frames.map(({ event }) => event)).toEqual(['sentinel']);
    });

    // Every frame's guards await, so a frame can reach its handler after one
    // the socket sent later. The order that counts is the order the socket
    // sent them, however long each frame's guards took (#1533).
    describe('frames whose guards finish out of order (#1533)', () => {
      it('never joins on a subscribe held in a guard while a later unsubscribe of the same live topic was handled (#1533)', async () => {
        const overtaken = overtakenLog();
        const socket = await connectedAs(OWNER);
        const topic = noteTopic(OWNER, 'groceries');
        const frames = framesOf(socket);
        const authorize = jest.spyOn(note, 'authorize');
        const held = holdNextSessionLookup();

        socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic });
        await held.started;

        // The unsubscribe is never answered, so its leave shows it was handled.
        const serverSocket = namespace.sockets.get(String(socket.id));
        const leave = jest.spyOn(serverSocket as NonNullable<typeof serverSocket>, 'leave');
        socket.emit(LiveEvents.Unsubscribe, { topic });
        await until(() => leave.mock.calls.some(([room]) => room === liveTopicRoom(topic)));
        held.release();
        await until(() => overtaken('subscribe'));

        expect(authorize).not.toHaveBeenCalled();
        expect(membersOf(topic)).toEqual([]);
        publisher.publish(topic, 'note:changed', { body: 'milk' });
        await sentinel(socket, OWNER);
        expect(frames.map(({ event }) => event)).toEqual(['sentinel']);
      });

      it('keeps a later subscribe in the room when an unsubscribe of the same live topic sent before it was held in a guard (#1533)', async () => {
        const overtaken = overtakenLog();
        const socket = await connectedAs(OWNER);
        const topic = noteTopic(OWNER, 'groceries');
        const held = holdNextSessionLookup();

        socket.emit(LiveEvents.Unsubscribe, { topic });
        await held.started;
        const frames = framesOf(socket);
        await subscribed(socket, topic);
        held.release();
        await until(() => overtaken('unsubscribe'));

        expect(membersOf(topic)).toEqual([socket.id]);
        publisher.publish(topic, 'note:changed', { body: 'milk' });
        await sentinel(socket, OWNER);
        expect(frames.map(({ event }) => event)).toEqual([LiveEvents.Subscribed, 'note:changed', 'sentinel']);
      });

      it('never answers a subscribe held in a guard while a later subscribe to the same live topic was answered (#1533)', async () => {
        const overtaken = overtakenLog();
        const socket = await connectedAs(OWNER);
        const topic = noteTopic(OWNER, 'groceries');
        const frames = framesOf(socket);
        const authorize = jest.spyOn(note, 'authorize');
        const held = holdNextSessionLookup();
        const older = { correlationId: randomUUID(), topic };

        socket.emit(LiveEvents.Subscribe, older);
        await held.started;
        await subscribed(socket, topic);
        held.release();
        await until(() => overtaken('subscribe'));

        expect(authorize).toHaveBeenCalledTimes(1);
        expect(membersOf(topic)).toEqual([socket.id]);
        await sentinel(socket, OWNER);
        expect(frames.map(({ event }) => event)).toEqual([LiveEvents.Subscribed, 'sentinel']);
        expect(frames.filter(({ args }) => JSON.stringify(args).includes(older.correlationId))).toEqual([]);
      });

      // A frame refused before its handler ends only in the gateway's filter.
      // Left in flight, it would keep every later frame's live topic held for
      // the socket's life (#1533).
      it('lets a later live topic go once a frame held in a guard before it is refused by the pipe (#1533)', async () => {
        const socket = await connectedAs(OWNER);
        const order = app.get(LiveFrameOrder);
        const topic = noteTopic(OWNER, 'groceries');
        const held = holdNextSessionLookup();
        const invalid = { correlationId: randomUUID(), topic: 42 };

        const refusal = subscribe(socket, invalid);
        await held.started;

        const serverSocket = namespace.sockets.get(String(socket.id)) as NonNullable<
          ReturnType<typeof namespace.sockets.get>
        >;
        const leave = jest.spyOn(serverSocket, 'leave');
        socket.emit(LiveEvents.Unsubscribe, { topic });
        await until(() => leave.mock.calls.some(([room]) => room === liveTopicRoom(topic)));

        expect(order.heldTopicCount(serverSocket)).toBe(1);

        held.release();

        expect(await refusal).toMatchObject({ refused: { statusCode: 400, correlationId: invalid.correlationId } });
        expect(order.heldTopicCount(serverSocket)).toBe(0);
      });
    });
  });

  // LiveFrameOrder holds a live topic's latest frame only while a frame sent
  // before it is in flight, so every frame must end: in its handler, or in
  // LiveFrameFilter when it is refused first. A filter bound after
  // LiveFrameFilter is tried before it, and an interceptor that swallows the
  // pipe's refusal keeps it from any filter; either leaves the frame in
  // flight, and the socket holds every later live topic for good (#1533).
  describe('every way a subscribe or unsubscribe ends (#1533)', () => {
    /**
     * Fails unless every subscribe and unsubscribe the socket has sent has ended. A frame
     * still in flight keeps the live topic of any frame sent after it held,
     * so once a probe unsubscribe sent now is handled, the socket must come
     * to hold nothing. Waits on the probe alone, never on the frame's answer,
     * so a frame that is never answered fails here rather than timing out.
     */
    const expectEveryFrameEnded = async (socket: ClientSocket): Promise<void> => {
      const serverSocket = namespace.sockets.get(String(socket.id)) as NonNullable<
        ReturnType<typeof namespace.sockets.get>
      >;
      const order = app.get(LiveFrameOrder);
      const probe = noteTopic(OWNER, `probe-${randomUUID()}`);
      const leave = jest.spyOn(serverSocket, 'leave');

      socket.emit(LiveEvents.Unsubscribe, { topic: probe });
      await until(() => leave.mock.calls.some(([room]) => room === liveTopicRoom(probe)));
      for (let attempt = 0; attempt < 100 && order.heldTopicCount(serverSocket) > 0; attempt++) {
        await delay(10);
      }

      expect(order.heldTopicCount(serverSocket)).toBe(0);
    };

    it.each<[string, (socket: ClientSocket) => void]>([
      [
        'a subscribe its handler answers',
        (socket) => socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic: noteTopic(OWNER, 'a') }),
      ],
      [
        'a subscribe its handler refuses, thrown for the filter to answer',
        (socket) => socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic: noteTopic(OTHER, 'b') }),
      ],
      ['an unsubscribe its handler handles', (socket) => socket.emit(LiveEvents.Unsubscribe, { topic: 'note:c' })],
      [
        'a subscribe the pipe refuses',
        (socket) => socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic: 42 }),
      ],
      [
        'an unsubscribe a guard refuses',
        (socket) => {
          const refusedTopic = noteTopic(OWNER, 'refused-by-a-guard');
          const canActivate = PoliciesGuard.prototype.canActivate;
          jest.spyOn(PoliciesGuard.prototype, 'canActivate').mockImplementation(function (
            this: PoliciesGuard,
            context: ExecutionContext,
          ) {
            const { topic } = context.switchToWs().getData<{ topic?: unknown }>();

            return topic === refusedTopic ? false : canActivate.call(this, context);
          });
          socket.emit(LiveEvents.Unsubscribe, { topic: refusedTopic });
        },
      ],
      // Nest hands a handler the arguments as an array once there are two,
      // so the filter never sees the first argument the middleware would
      // have numbered (#1965).
      [
        'a subscribe sent with two arguments',
        (socket) =>
          socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic: noteTopic(OWNER, 'd') }, {}),
      ],
      [
        'an unsubscribe sent with two arguments',
        (socket) => socket.emit(LiveEvents.Unsubscribe, { topic: noteTopic(OWNER, 'e') }, {}),
      ],
    ])('ends %s (#1533)', async (_path, send) => {
      const socket = await connectedAs(OWNER);

      send(socket);

      await expectEveryFrameEnded(socket);
    });

    it('ends a subscribe sent with two arguments that the throttle refuses (#1965)', async () => {
      const socket = await connectedAs(OWNER);
      const exceptions: WsErrorPayload[] = [];
      socket.on(WsErrorEvents.Exception, (payload: WsErrorPayload) => exceptions.push(payload));

      // The pipe refuses each, after the throttle has counted it.
      for (let sent = 0; sent < 2 * MAX_LIVE_TOPICS_PER_SOCKET; sent++) {
        socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic: 42 });
      }

      socket.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic: noteTopic(OWNER, 'f') }, {});
      await until(() => exceptions.length > 2 * MAX_LIVE_TOPICS_PER_SOCKET);

      expect(exceptions.filter(({ statusCode }) => statusCode === 429)).toEqual([
        expect.objectContaining({ code: 'RATE_LIMITED' }),
      ]);
      await expectEveryFrameEnded(socket);
    });
  });

  describe('a frame the gateway cannot use (#1533)', () => {
    it('refuses a missing, non-string or over-long live topic, or a correlation id that is not a UUID, without asking any type, and keeps the socket open (#1533)', async () => {
      const parse = jest.spyOn(note, 'parse');
      const socket = await connectedAs(OWNER);
      const frames = [
        { correlationId: randomUUID() },
        { correlationId: randomUUID(), topic: 42 },
        { correlationId: randomUUID(), topic: { name: noteTopic(OWNER, 'groceries') } },
        { correlationId: randomUUID(), topic: '' },
        { correlationId: randomUUID(), topic: `note:${'x'.repeat(MAX_LIVE_TOPIC_LENGTH)}` },
        { correlationId: 'not-a-uuid', topic: noteTopic(OWNER, 'groceries') },
      ];

      for (const frame of frames) {
        expect(await refused(socket, frame)).toMatchObject({
          statusCode: 400,
          error: 'Bad Request',
          pattern: 'subscribe',
          correlationId: frame.correlationId,
        });
      }

      expect(parse).not.toHaveBeenCalled();
      expect(note.subscribers).toEqual([]);
      expect(socket.connected).toBe(true);
      expect(await subscribed(socket, noteTopic(OWNER, 'groceries'))).toMatchObject({ state: { owner: true } });
    });

    // The arrival number is read alongside the body's pipe, and Nest answers
    // whichever fails first, so a body the middleware could not number must
    // still reach the pipe's 400 rather than a 500 (#1533).
    it.each([
      [LiveEvents.Subscribe, null],
      [LiveEvents.Subscribe, noteTopic(OWNER, 'groceries')],
      [LiveEvents.Unsubscribe, null],
      [LiveEvents.Unsubscribe, 42],
    ])(
      'refuses a %s whose body is not an object, %p, as a 400, and keeps the socket open (#1533)',
      async (event, body) => {
        const socket = await connectedAs(OWNER);
        const answer = new Promise<WsErrorPayload>((resolve) => socket.once(WsErrorEvents.Exception, resolve));
        socket.emit(event, body);

        expect(await answer).toMatchObject({ statusCode: 400, error: 'Bad Request', pattern: event });
        expect(socket.connected).toBe(true);
      },
    );

    // With two arguments Nest hands the pipe and the arrival number an array of
    // them, which the middleware never numbers. The pipe must still be the one
    // to answer (#1965).
    it.each([
      [LiveEvents.Subscribe, { correlationId: randomUUID(), topic: noteTopic(OWNER, 'groceries') }],
      [LiveEvents.Unsubscribe, { topic: noteTopic(OWNER, 'groceries') }],
    ])('refuses a %s sent with two arguments as a 400, and keeps the socket open (#1965)', async (event, body) => {
      const socket = await connectedAs(OWNER);
      const answer = new Promise<WsErrorPayload>((resolve) => socket.once(WsErrorEvents.Exception, resolve));
      socket.emit(event, body, {});

      expect(await answer).toMatchObject({ statusCode: 400, error: 'Bad Request', pattern: event });
      expect(socket.connected).toBe(true);
    });

    it('answers an authorize that throws unexpectedly with the 500 envelope, joins nothing, and keeps the socket open (#1533)', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      const frame = { correlationId: randomUUID(), topic };
      jest.spyOn(note, 'authorize').mockRejectedValueOnce(new Error('a bug in the type'));

      expect(await refused(socket, frame)).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: FAILED,
        pattern: 'subscribe',
        correlationId: frame.correlationId,
      });
      expect(membersOf(topic)).toEqual([]);
      expect(logged).toHaveBeenCalledWith(
        expect.stringMatching(/^Unhandled exception on subscribe: socketId=.+: a bug in the type$/),
        expect.stringMatching(/^Error: a bug in the type\n\s+at /),
      );
      expect(socket.connected).toBe(true);
      expect(await subscribed(socket, topic)).toMatchObject({ topic });
    });

    it('answers an authorize that meets a database outage with 503 DATABASE_UNAVAILABLE, joins nothing, and keeps the socket open (#1172)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const socket = await connectedAs(OWNER);
      const topic = noteTopic(OWNER, 'groceries');
      const frame = { correlationId: randomUUID(), topic };
      jest.spyOn(note, 'authorize').mockRejectedValueOnce(databaseUnreachable());

      expect(await refused(socket, frame)).toEqual({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'DATABASE_UNAVAILABLE',
        message: DATABASE_UNAVAILABLE,
        pattern: 'subscribe',
        correlationId: frame.correlationId,
      });
      expect(membersOf(topic)).toEqual([]);
      expect(socket.connected).toBe(true);
    });
  });

  // A signal is relayed, never stored (#1549): the gateway checks the room and
  // drops repeats, the live topic's type decides, and everyone else following
  // the live topic hears it.
  describe('a signal (#1549)', () => {
    /**
     * A live topic of its own for each test, which everyone may follow. The
     * interval that drops repeats is kept per user, live topic and signal, and
     * lasts past a test.
     */
    const freshTopic = (): string => noteTopic(SHARED, `signal-${randomUUID()}`);

    const ping = (socket: ClientSocket, topic: string, correlationId?: string): void => {
      socket.emit(LiveEvents.Signal, { correlationId, name: 'ping', topic });
    };

    const nextRefusal = (socket: ClientSocket): Promise<WsErrorPayload> =>
      new Promise((resolve) => socket.once(WsErrorEvents.Exception, resolve));

    const nextPing = (socket: ClientSocket): Promise<unknown> =>
      new Promise((resolve) => socket.once('note:pinged', resolve));

    const pingsIn = (frames: readonly Frame[]): unknown[] =>
      frames.filter(({ event }) => event === 'note:pinged').map(({ args }) => args[0]);

    const exceptionsIn = (frames: readonly Frame[]): unknown[] =>
      frames.filter(({ event }) => event === WsErrorEvents.Exception).map(({ args }) => args[0]);

    /** The signaller and someone to hear it, both following `topic`. */
    const signallerAndListener = async (topic: string, userId = OWNER): Promise<[ClientSocket, ClientSocket]> => {
      const [signaller, listener] = await Promise.all([connectedAs(userId), connectedAs(OTHER)]);
      await subscribed(signaller, topic);
      await subscribed(listener, topic);

      return [signaller, listener];
    };

    /**
     * Holds the next `decide` until `release` is called, then answers with
     * `answer`, the type's own answer by default. `started` resolves once it
     * is held, and `decided` once it has answered or thrown and the handler
     * has had a turn to act on it.
     */
    const holdNextDecide = (answer?: () => Promise<LiveSignalVerdict>) => {
      let release: () => void = () => undefined;
      let markStarted: () => void = () => undefined;
      let markDecided: () => void = () => undefined;
      const started = new Promise<void>((resolve) => (markStarted = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const decided = new Promise<void>((resolve) => (markDecided = resolve));
      const signals = note.signals;
      const decide = signals.decide.bind(signals);

      const spy = jest.spyOn(signals, 'decide').mockImplementationOnce(async (signal) => {
        markStarted();
        await gate;

        try {
          return await (answer ? answer() : decide(signal));
        } finally {
          setImmediate(markDecided);
        }
      });

      return { decided, release: () => release(), spy, started };
    };

    it('relays a signal to everyone else on the live topic, as { topic, data }, and to no socket of the sender (#1549)', async () => {
      const topic = freshTopic();
      const [signaller, listener] = await signallerAndListener(topic);
      const secondTab = await connectedAs(OWNER);
      await subscribed(secondTab, topic);
      const [heard, own, second] = [framesOf(listener), framesOf(signaller), framesOf(secondTab)];

      const relayed = nextPing(listener);
      ping(signaller, topic);
      expect(await relayed).toEqual({ topic, data: { userId: OWNER } });
      await Promise.all([
        sentinel(listener, OTHER),
        new Promise<void>((resolve) => {
          secondTab.once('after', () => resolve());
          publisher.publish(topic, 'after', {});
        }),
      ]);

      expect(pingsIn(heard)).toHaveLength(1);
      // The second tab is following, as the publish shows, and still heard no ping.
      expect(second.map(({ event }) => event)).not.toContain('note:pinged');
      expect(own.map(({ event }) => event)).not.toContain('note:pinged');
      expect(exceptionsIn(own)).toEqual([]);
    });

    it('asks the type as the sender, with the live topic it parsed (#1549)', async () => {
      const topic = freshTopic();
      const [signaller, listener] = await signallerAndListener(topic);

      const relayed = nextPing(listener);
      ping(signaller, topic);
      await relayed;

      expect(note.signalled).toEqual([
        {
          name: 'ping',
          params: note.parse(topic),
          subscriber: { actor: { kind: 'user', userId: OWNER }, sessionId: sessionIdOf(OWNER), userId: OWNER },
        },
      ]);
    });

    it('refuses a signal to a live topic no type offers as LIVE_TOPIC_INVALID (#1549)', async () => {
      const socket = await connectedAs(OWNER);
      const correlationId = randomUUID();
      const refusal = nextRefusal(socket);

      ping(socket, 'chess:1', correlationId);

      expect(await refusal).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        code: 'LIVE_TOPIC_INVALID',
        message: INVALID,
        pattern: 'signal',
        correlationId,
      });
      expect(note.signalled).toEqual([]);
    });

    // Judged before the room, so it doesn't matter here that nothing was subscribed.
    it('refuses a signal the type does not take as LIVE_SIGNAL_INVALID (#1549)', async () => {
      const socket = await connectedAs(OWNER);
      const correlationId = randomUUID();
      const refusal = nextRefusal(socket);

      socket.emit(LiveEvents.Signal, { correlationId, name: 'wave', topic: freshTopic() });

      expect(await refusal).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        code: 'LIVE_SIGNAL_INVALID',
        message: "This live topic doesn't take that signal.",
        pattern: 'signal',
        correlationId,
      });
      expect(note.signalled).toEqual([]);
    });

    it('refuses every signal to a type that takes none (#1549)', async () => {
      const topic = freshTopic();
      const socket = await connectedAs(OWNER);
      await subscribed(socket, topic);
      jest.replaceProperty(note, 'signals', undefined as never);
      const refusal = nextRefusal(socket);

      ping(socket, topic);

      expect(await refusal).toMatchObject({ statusCode: 400, code: 'LIVE_SIGNAL_INVALID' });
    });

    it('refuses a signal to a live topic the socket does not follow as LIVE_TOPIC_NOT_FOLLOWED, whether or not it may (#1549)', async () => {
      const socket = await connectedAs(OWNER);
      const answers: WsErrorPayload[] = [];

      for (const topic of [freshTopic(), noteTopic(OTHER, 'diary')]) {
        const refusal = nextRefusal(socket);
        ping(socket, topic, randomUUID());
        answers.push(await refusal);
      }

      for (const answer of answers) {
        expect(answer).toMatchObject({
          statusCode: 409,
          code: 'LIVE_TOPIC_NOT_FOLLOWED',
          message: 'Follow this live topic before you send a signal to it.',
          pattern: 'signal',
        });
      }

      expect(note.signalled).toEqual([]);
    });

    // A signal that never got past the room holds nothing back.
    it('relays at once a signal sent after following, when one before it was not followed (#1549)', async () => {
      const topic = freshTopic();
      const [signaller, listener] = await Promise.all([connectedAs(OWNER), connectedAs(OTHER)]);
      await subscribed(listener, topic);
      const refusal = nextRefusal(signaller);
      ping(signaller, topic);
      await refusal;
      await subscribed(signaller, topic);

      const relayed = nextPing(listener);
      ping(signaller, topic);

      expect(await relayed).toEqual({ topic, data: { userId: OWNER } });
    });

    /** Waits until the interval has been asked `count` times, which is when a dropped signal is done with. */
    const claims = () => {
      const claim = jest.spyOn(app.get(LiveSignalInterval), 'claim');

      return async (count: number): Promise<unknown[]> => {
        await until(() => claim.mock.results.length === count);

        return claim.mock.results.map(({ value }) => value);
      };
    };

    it('drops a repeat sooner than the interval, with no answer and nothing asked (#1549)', async () => {
      const topic = freshTopic();
      const [signaller, listener] = await signallerAndListener(topic);
      const claimed = claims();
      const [own, heard] = [framesOf(signaller), framesOf(listener)];

      const relayed = nextPing(listener);
      ping(signaller, topic);
      await relayed;
      ping(signaller, topic, randomUUID());

      expect(await claimed(2)).toEqual([true, false]);
      await Promise.all([sentinel(signaller, OWNER), sentinel(listener, OTHER)]);
      expect(pingsIn(heard)).toHaveLength(1);
      expect(exceptionsIn(own)).toEqual([]);
      expect(note.signalled).toHaveLength(1);
    });

    // So a client typing under a host mute is told once an interval, not at every keystroke.
    it('tells the sender of a refused signal once an interval (#1549)', async () => {
      const topic = freshTopic();
      const [signaller] = await signallerAndListener(topic);
      const claimed = claims();
      const own = framesOf(signaller);
      const decide = jest.spyOn(note.signals, 'decide').mockResolvedValue({ outcome: 'refuse', refusal: 'not-found' });

      const refusal = nextRefusal(signaller);
      ping(signaller, topic);
      await refusal;
      ping(signaller, topic);

      expect(await claimed(2)).toEqual([true, false]);
      await sentinel(signaller, OWNER);
      expect(exceptionsIn(own)).toHaveLength(1);
      expect(decide).toHaveBeenCalledTimes(1);
    });

    // A check that couldn't decide, as when the database is down, waits out the interval too.
    it('answers a decide that throws, and drops the next try inside the interval (#1549)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const topic = freshTopic();
      const [signaller, listener] = await signallerAndListener(topic);
      const claimed = claims();
      const [own, heard] = [framesOf(signaller), framesOf(listener)];
      const decide = jest.spyOn(note.signals, 'decide').mockRejectedValueOnce(databaseUnreachable());

      const refusal = nextRefusal(signaller);
      const correlationId = randomUUID();
      ping(signaller, topic, correlationId);
      expect(await refusal).toEqual({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'DATABASE_UNAVAILABLE',
        message: DATABASE_UNAVAILABLE,
        pattern: 'signal',
        correlationId,
      });
      ping(signaller, topic);

      expect(await claimed(2)).toEqual([true, false]);
      await Promise.all([sentinel(signaller, OWNER), sentinel(listener, OTHER)]);
      expect(exceptionsIn(own)).toHaveLength(1);
      expect(pingsIn(heard)).toEqual([]);
      expect(decide).toHaveBeenCalledTimes(1);
      expect(signaller.connected).toBe(true);
    });

    it.each<[string, LiveSignalVerdict, object]>([
      [
        "a type's not-found",
        { outcome: 'refuse', refusal: 'not-found' },
        { statusCode: 404, code: 'LIVE_TOPIC_NOT_FOUND', message: NOT_FOUND },
      ],
      [
        "a type's own refusal, with its fields",
        {
          outcome: 'refuse',
          refusal: new CodedHttpException(403, 'NOTE_LOCKED', t('common.forbidden.action'), {
            fields: { lockedUntil: null },
          }),
        },
        { statusCode: 403, code: 'NOTE_LOCKED', lockedUntil: null },
      ],
    ])('answers %s to the sender alone, and relays nothing (#1549)', async (_what, verdict, expected) => {
      const topic = freshTopic();
      const [signaller, listener] = await signallerAndListener(topic);
      const heard = framesOf(listener);
      jest.spyOn(note.signals, 'decide').mockResolvedValueOnce(verdict);
      const correlationId = randomUUID();
      const refusal = nextRefusal(signaller);

      ping(signaller, topic, correlationId);

      expect(await refusal).toMatchObject({ ...expected, correlationId, pattern: 'signal' });
      await sentinel(listener, OTHER);
      expect(heard.map(({ event }) => event)).toEqual(['sentinel']);
    });

    it('sends nothing at all for a signal the type drops (#1549)', async () => {
      const topic = freshTopic();
      const [signaller, listener] = await signallerAndListener(topic);
      const third = await connectedAs(IDLE);
      await subscribed(third, topic);
      const [own, heard] = [framesOf(signaller), framesOf(listener)];
      const held = holdNextDecide(async () => ({ outcome: 'drop' }));

      ping(signaller, topic, randomUUID());
      await held.started;
      held.release();
      await held.decided;
      // Someone else's signal does arrive, so the listener is listening.
      const relayed = nextPing(listener);
      ping(third, topic);
      await relayed;
      await sentinel(signaller, OWNER);

      expect(pingsIn(heard)).toEqual([{ topic, data: { userId: IDLE } }]);
      expect(exceptionsIn(own)).toEqual([]);
    });

    // A user of its own for the ended session: each namespace remembers the end, and would refuse the user's next
    // socket.
    const ENDING = 'user-ending-mid-signal';

    it.each<[string, string, (signaller: ClientSocket, topic: string) => Promise<void>]>([
      [
        'unsubscribed',
        OWNER,
        async (signaller, topic) => {
          signaller.emit(LiveEvents.Unsubscribe, { topic });
          await until(() => !membersOf(topic).includes(String(signaller.id)));
        },
      ],
      [
        'disconnected',
        OWNER,
        async (signaller, topic) => {
          const serverSocket = harness.serverSocketOf(signaller);
          signaller.disconnect();
          await until(() => !serverSocket.connected && !membersOf(topic).includes(serverSocket.id));
        },
      ],
      [
        'was taken out by a re-check',
        OWNER,
        async (signaller, topic) => {
          note.deny.add(`${OWNER}~${topic.split('~')[1]}`);
          await app.get(LiveRecheck).recheck(note, [{ topic, userId: OWNER }]);
          await until(() => !membersOf(topic).includes(String(signaller.id)));
        },
      ],
      [
        'had its session ended',
        ENDING,
        async (signaller, topic) => {
          const id = String(signaller.id);
          endSessionOnEveryNamespace({ kind: 'session', sessionId: sessionIdOf(ENDING), userId: ENDING });
          await until(() => !membersOf(topic).includes(id));
        },
      ],
    ])('relays nothing for a socket that %s while the type decided (#1549)', async (_what, userId, leave) => {
      const topic = freshTopic();
      const [signaller, listener] = await signallerAndListener(topic, userId);
      const third = await connectedAs(IDLE);
      await subscribed(third, topic);
      const heard = framesOf(listener);
      const held = holdNextDecide();

      ping(signaller, topic);
      await held.started;
      await leave(signaller, topic);
      held.release();
      await held.decided;
      // Someone else's signal does arrive, so the listener is listening.
      const relayed = nextPing(listener);
      ping(third, topic);
      await relayed;

      expect(pingsIn(heard)).toEqual([{ topic, data: { userId: IDLE } }]);
    });

    // A subscribe is numbered so that later frames can overtake it; a signal isn't one of them.
    it("leaves a subscribe's outcome alone when a signal arrives before its answer (#1549)", async () => {
      const topic = freshTopic();
      const socket = await connectedAs(OWNER);
      const held = harness.holdNextAuthorize();
      const answer = subscribe(socket, { correlationId: randomUUID(), topic });
      await held.started;
      const refusal = nextRefusal(socket);

      ping(socket, topic);

      expect(await refusal).toMatchObject({ code: 'LIVE_TOPIC_NOT_FOLLOWED', pattern: 'signal' });
      held.release();
      expect(await answer).toMatchObject({ subscribed: { topic } });
      expect(membersOf(topic)).toEqual([socket.id]);
    });

    it('refuses a malformed signal with its correlation id, without asking any type, and keeps the socket open (#1549)', async () => {
      const parse = jest.spyOn(note, 'parse');
      const socket = await connectedAs(OWNER);
      const topic = freshTopic();
      const frames = [
        { correlationId: randomUUID(), topic },
        { correlationId: randomUUID(), name: 42, topic },
        { correlationId: randomUUID(), name: '', topic },
        { correlationId: randomUUID(), name: 'x'.repeat(MAX_LIVE_SIGNAL_NAME_LENGTH + 1), topic },
        { correlationId: randomUUID(), name: 'ping' },
        { correlationId: randomUUID(), name: 'ping', topic: 42 },
        { correlationId: randomUUID(), name: 'ping', topic: `note:${'x'.repeat(MAX_LIVE_TOPIC_LENGTH)}` },
        { correlationId: randomUUID(), name: 'ping', topic, extra: true },
        { correlationId: 'not-a-uuid', name: 'ping', topic },
      ];

      for (const frame of frames) {
        const refusal = nextRefusal(socket);
        socket.emit(LiveEvents.Signal, frame);

        expect(await refusal).toMatchObject({
          statusCode: 400,
          error: 'Bad Request',
          pattern: 'signal',
          correlationId: frame.correlationId,
        });
      }

      expect(parse).not.toHaveBeenCalled();
      expect(socket.connected).toBe(true);
    });

    it.each([null, 'note:a'])(
      'refuses a signal whose body is not an object, %p, as a 400, and keeps the socket open (#1549)',
      async (body) => {
        const socket = await connectedAs(OWNER);
        const refusal = nextRefusal(socket);

        socket.emit(LiveEvents.Signal, body);

        expect(await refusal).toMatchObject({ statusCode: 400, pattern: 'signal' });
        expect(socket.connected).toBe(true);
      },
    );

    // The app's default is 20 frames per handler, which a client typing in a few chats would pass.
    it('takes 120 signals from one user in a throttle window, and refuses the next (#1549)', async () => {
      const topic = freshTopic();
      const [signaller] = await signallerAndListener(topic);
      const own = framesOf(signaller);

      for (let sent = 0; sent < 120; sent++) {
        ping(signaller, topic);
      }

      const refusal = nextRefusal(signaller);
      const correlationId = randomUUID();
      ping(signaller, topic, correlationId);

      expect(await refusal).toMatchObject({ statusCode: 429, code: 'RATE_LIMITED', correlationId });
      await sentinel(signaller, OWNER);
      expect(exceptionsIn(own)).toHaveLength(1);
    });
  });
});
