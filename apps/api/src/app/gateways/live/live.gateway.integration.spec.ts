import { AuditContextModule } from '@bge/actor-context';
import { ActorContextTransportModule, WsActorScope } from '@bge/actor-context-transport';
import { AuthModule, AuthService } from '@bge/auth';
import { DatabaseModule, DatabaseService } from '@bge/database';
import { databaseUnreachable } from '@bge/database/testing';
import {
  ClsLocaleResolver,
  CodedHttpException,
  DatabaseUnavailableException,
  FALLBACK_LOCALE,
  I18N_CATALOG_DIR,
  I18nConfigModule,
  LocaleResolutionService,
  t,
} from '@bge/i18n';
import type {
  LiveAuthorization,
  LivePublisher,
  LiveSubscribed,
  LiveSubscriber,
  LiveTopicAffectedBy,
  LiveTopicType,
} from '@bge/live';
import {
  LIVE_PUBLISHER,
  LiveEvents,
  liveTopicRoom,
  MAX_LIVE_TOPIC_LENGTH,
  MAX_LIVE_TOPICS_PER_SOCKET,
  RegisterLiveTopicType,
  userRoom,
} from '@bge/live';
import type { UserWithRoles } from '@bge/permissions';
import { PERMISSIONS_CACHE, PermissionsModule, PermissionsService, PoliciesGuard } from '@bge/permissions';
import type { WsErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import type { ExecutionContext, INestApplication } from '@nestjs/common';
import { Inject, Injectable, Logger, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorageService } from '@nestjs/throttler';
import { ClsModule } from 'nestjs-cls';
import { I18nModule } from 'nestjs-i18n';
import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Namespace } from 'socket.io';
import type { Socket as ClientSocket } from 'socket.io-client';
import { io } from 'socket.io-client';
import { createThrottlers } from '../../lib/throttlers';
import { LiveFrameOrder } from './live-frame-order';
import { LiveModule } from './live.module';
import { SocketLivePublisher } from './socket-live.publisher';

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
 * The app's defaults. The live handlers carry a limit of their own, sized to
 * the cap, so the cap tests' 201 subscribes pass where the app's 20 would
 * refuse the 21st (#1533). The counts are cleared after each test.
 */
const THROTTLE_CONFIG: Record<string, number> = {
  'throttle.ttlMs': 60_000,
  'throttle.limit': 20,
  'throttle.trustedProxyHops': 0,
};

const tokenOf = (userId: string): string => `token-${userId}`;

/** The id of `userId`'s session, which shares nothing with its token. */
const sessionIdOf = (userId: string): string => `sid-${userId}`;

/** Each bearer token names the user of the same name, and their one session. */
class StubAuthService {
  async getSessionFromHeaders(headers: IncomingHttpHeaders) {
    const userId = headers.authorization?.replace(/^Bearer token-/, '');
    if (!userId) {
      return null;
    }

    return {
      user: { id: userId, isAnonymous: false },
      session: { id: sessionIdOf(userId), expiresAt: new Date(Date.now() + 60_000) },
    };
  }

  isValidSession(session: unknown): boolean {
    return session !== null && session !== undefined;
  }
}

/** A note's live topic: `note:<owner>~<name>`, owned by `<owner>`. */
const noteTopic = (owner: string, name: string): string => `note:${owner}~${name}`;

interface NoteParams {
  readonly id: string;
}

/** What a subscriber is told of a note. A spec that checks again marks the fresh answer. */
interface NoteState {
  readonly checkedAgain?: true;
  readonly owner: true;
}

/**
 * A live topic type that exists only in this spec (#1533), so the gateway's
 * delivery and refusals are shown without a production type. A note belongs
 * to the user its id names; a note named `locked` refuses even its owner with
 * a code of its own, and an id naming no owner is a note that doesn't exist.
 */
@Injectable()
@RegisterLiveTopicType()
class NoteTopicType implements LiveTopicType<NoteParams, NoteState> {
  readonly affectedBy: readonly LiveTopicAffectedBy[] = [];
  readonly name = 'note';

  /** Every subscriber `authorize` was given, in order. */
  readonly subscribers: LiveSubscriber[] = [];

  async authorize(subscriber: LiveSubscriber, { id }: NoteParams): Promise<LiveAuthorization<NoteState>> {
    this.subscribers.push(subscriber);
    const [owner, name] = id.split('~');

    if (!name || owner !== subscriber.userId) {
      return { allowed: false, refusal: 'not-found' };
    }

    if (name === 'locked') {
      return {
        allowed: false,
        refusal: new CodedHttpException(403, 'NOTE_LOCKED', t('common.forbidden.action')),
      };
    }

    return { allowed: true, state: { owner: true } };
  }

  parse(topic: string): NoteParams | null {
    const match = /^note:([\w~-]+)$/.exec(topic);

    return match ? { id: match[1] } : null;
  }
}

@Module({ providers: [{ provide: DatabaseService, useValue: {} }], exports: [DatabaseService] })
class StubDatabaseModule {}

/** Stands in for AuthModule, which LiveModule imports, with the stub session lookup. */
@Module({ providers: [{ provide: AuthService, useValue: new StubAuthService() }], exports: [AuthService] })
class StubAuthModule {}

/** Stands in for ActorContextTransportModule, which LiveModule imports, with the real frame scope alone. */
@Module({ imports: [AuditContextModule], providers: [WsActorScope], exports: [WsActorScope] })
class StubActorContextTransportModule {}

/** Stands in for I18nConfigModule, which LiveModule imports: every connection reads in the fallback locale. */
@Module({
  providers: [
    { provide: LocaleResolutionService, useValue: { resolve: async (): Promise<string> => FALLBACK_LOCALE } },
  ],
  exports: [LocaleResolutionService],
})
class StubI18nConfigModule {}

/**
 * A feature that publishes, as a provider in a `libs/api/*` feature lib would:
 * it knows only `@bge/live`'s token, and its module imports nothing of the
 * live namespace's (#1533).
 */
@Injectable()
class PublishingFeature {
  constructor(@Inject(LIVE_PUBLISHER) readonly publisher: LivePublisher) {}
}

/** Not global, and imports nothing, so `LIVE_PUBLISHER` reaches it only if LiveModule is global. */
@Module({ providers: [PublishingFeature] })
class PublishingFeatureModule {}

/** A role graph with no grants: no live handler asks `PoliciesGuard` for one (#1533). */
const roleGraph = (userId: string): UserWithRoles =>
  ({ id: userId, householdMember: [], eventsAttended: [], permissions: [], roles: [] }) as unknown as UserWithRoles;

interface Frame {
  readonly args: unknown[];
  readonly event: string;
}

/**
 * The live namespace over a real socket.io server and client (#1533). A live
 * topic type decides who may follow its live topics, as the subscriber, and
 * the gateway is the boundary that enforces it: only a socket the type allowed
 * is ever in a live topic's room, so only it hears a publish.
 */
describe('LiveGateway (over a real socket) (#1533)', () => {
  let app: INestApplication;
  let baseUrl: string;
  let namespace: Namespace;
  let note: NoteTopicType;
  let publisher: LivePublisher;
  let attachedPublisher: unknown;
  const sockets: ClientSocket[] = [];
  const throttlerStorage = new ThrottlerStorageService();

  beforeAll(async () => {
    // The publisher is attached the namespace the gateway initialised, which
    // the spec reads through to inspect a room's members.
    const attach = jest.spyOn(SocketLivePublisher.prototype, 'attach');

    const moduleRef = await Test.createTestingModule({
      imports: [
        ClsModule.forRoot({ global: true }),
        AuditContextModule,
        PermissionsModule,
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
          resolvers: [ClsLocaleResolver],
        }),
        ThrottlerModule.forRoot({
          throttlers: createThrottlers({ getOrThrow: <T>(key: string) => THROTTLE_CONFIG[key] as T }),
          storage: throttlerStorage,
        }),
        // As AppModule mounts it.
        LiveModule,
        PublishingFeatureModule,
      ],
      providers: [NoteTopicType],
    })
      .overrideModule(DatabaseModule)
      .useModule(StubDatabaseModule)
      .overrideModule(AuthModule)
      .useModule(StubAuthModule)
      .overrideModule(ActorContextTransportModule)
      .useModule(StubActorContextTransportModule)
      .overrideModule(I18nConfigModule)
      .useModule(StubI18nConfigModule)
      .overrideProvider(PermissionsService)
      .useValue({ getUserRoleGraph: async (userId: string) => roleGraph(userId) })
      .overrideProvider(PERMISSIONS_CACHE)
      .useValue({})
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    namespace = attach.mock.calls[0][0];
    attachedPublisher = attach.mock.contexts[0];
    attach.mockRestore();
    note = app.get(NoteTopicType);
    publisher = app.get<LivePublisher>(LIVE_PUBLISHER);
  });

  afterEach(async () => {
    for (const socket of sockets.splice(0)) {
      socket.disconnect();
    }

    // Tests reuse live topics, so each starts once the server has let every
    // earlier socket go and no room still holds one.
    for (let attempt = 0; attempt < 100 && namespace.sockets.size > 0; attempt++) {
      await delay(10);
    }

    expect(namespace.sockets.size).toBe(0);
    throttlerStorage.onApplicationShutdown();
    throttlerStorage.storage.clear();
    note.subscribers.length = 0;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await app.close();
  });

  const connectedAs = async (userId: string): Promise<ClientSocket> => {
    const socket = io(`${baseUrl}/live`, {
      autoConnect: false,
      forceNew: true,
      reconnection: false,
      transports: ['websocket'],
      auth: { token: tokenOf(userId) },
    });
    sockets.push(socket);

    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
      socket.connect();
    });

    return socket;
  };

  /** Every frame `socket` receives from now on, in order. */
  const framesOf = (socket: ClientSocket): Frame[] => {
    const frames: Frame[] = [];
    socket.onAny((event: string, ...args: unknown[]) => frames.push({ event, args }));

    return frames;
  };

  /**
   * Sends a subscribe and resolves with its answer: `topic:subscribed` or the
   * refusal on `exception`, told apart by the frame's correlation id.
   */
  const subscribe = (
    socket: ClientSocket,
    frame: Record<string, unknown>,
  ): Promise<{ refused: WsErrorPayload } | { subscribed: LiveSubscribed<unknown> }> =>
    new Promise((resolve) => {
      const ours = (payload: { correlationId?: unknown }) => payload.correlationId === frame['correlationId'];
      const onSubscribed = (payload: LiveSubscribed<unknown>) => {
        if (ours(payload)) {
          stop();
          resolve({ subscribed: payload });
        }
      };

      const onRefused = (payload: WsErrorPayload) => {
        if (ours(payload)) {
          stop();
          resolve({ refused: payload });
        }
      };

      const stop = () => {
        socket.off(LiveEvents.Subscribed, onSubscribed);
        socket.off(WsErrorEvents.Exception, onRefused);
      };

      socket.on(LiveEvents.Subscribed, onSubscribed);
      socket.on(WsErrorEvents.Exception, onRefused);
      socket.emit(LiveEvents.Subscribe, frame);
    });

  const subscribeTo = (socket: ClientSocket, topic: string) =>
    subscribe(socket, { correlationId: randomUUID(), topic });

  /** Subscribes and fails the test unless it is answered `topic:subscribed`. */
  const subscribed = async (socket: ClientSocket, topic: string): Promise<LiveSubscribed<unknown>> => {
    const answer = await subscribeTo(socket, topic);
    if (!('subscribed' in answer)) {
      throw new Error(`Subscribe to ${topic} refused: ${JSON.stringify(answer.refused)}`);
    }

    return answer.subscribed;
  };

  /** Subscribes and fails the test unless it is refused. */
  const refused = async (socket: ClientSocket, frame: Record<string, unknown>): Promise<WsErrorPayload> => {
    const answer = await subscribe(socket, frame);
    if (!('refused' in answer)) {
      throw new Error(`Subscribe ${JSON.stringify(frame)} was answered topic:subscribed`);
    }

    return answer.refused;
  };

  /**
   * Sends `socket`'s user a sentinel through their own `user:` room and waits
   * for it. A socket hears its frames in order, so anything published before
   * it has arrived by the time it does.
   */
  const sentinel = async (socket: ClientSocket, userId: string): Promise<void> => {
    const arrived = new Promise<void>((resolve) => socket.once('sentinel', () => resolve()));
    namespace.to(userRoom(userId)).emit('sentinel', {});
    await arrived;
  };

  /** The socket ids in a live topic's room, as the adapter holds them, whether or not they are connected. */
  const membersOf = (topic: string): string[] => [...(namespace.adapter.rooms.get(liveTopicRoom(topic)) ?? [])];

  /** Resolves once `predicate` holds, polling briefly. */
  const until = async (predicate: () => boolean): Promise<void> => {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
      await delay(10);
    }

    expect(predicate()).toBe(true);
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
  describe('every way a live frame ends (#1533)', () => {
    /**
     * Fails unless every live frame the socket has sent has ended. A frame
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
    ])('ends %s (#1533)', async (_path, send) => {
      const socket = await connectedAs(OWNER);

      send(socket);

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
});
