import { AuditContextModule } from '@bge/actor-context';
import { ActorContextTransportModule, WsActorScope } from '@bge/actor-context-transport';
import { AuthModule, AuthService } from '@bge/auth';
import { DatabaseModule, DatabaseService } from '@bge/database';
import {
  ClsLocaleResolver,
  CodedHttpException,
  FALLBACK_LOCALE,
  I18N_CATALOG_DIR,
  I18nConfigModule,
  LocaleResolutionService,
  t,
} from '@bge/i18n';
import type {
  LiveAuthorization,
  LivePublisher,
  LiveSignal,
  LiveSubscribed,
  LiveSubscriber,
  LiveTopicAffectedBy,
  LiveTopicSignals,
  LiveTopicType,
} from '@bge/live';
import { LIVE_NAMESPACE, LIVE_PUBLISHER, LiveEvents, liveTopicRoom, RegisterLiveTopicType, userRoom } from '@bge/live';
import type { UserWithRoles } from '@bge/permissions';
import { PERMISSIONS_CACHE, PermissionsModule, PermissionsService } from '@bge/permissions';
import { SOCKETS_REDIS_CLIENT } from '@bge/redis';
import type { WsErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import type { DynamicModule, INestApplication, ModuleMetadata } from '@nestjs/common';
import { Inject, Injectable, Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorageService } from '@nestjs/throttler';
import { Http } from '@status/codes';
import { ClsModule } from 'nestjs-cls';
import { I18nModule } from 'nestjs-i18n';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Namespace, Socket } from 'socket.io';
import type { Socket as ClientSocket } from 'socket.io-client';
import { io } from 'socket.io-client';
import { createThrottlers } from '../../../lib/throttlers';
import { LiveModule } from '../live.module';
import { SocketLivePublisher } from '../socket-live.publisher';

/**
 * The live namespace's spec harness (#1534): the app the integration specs
 * boot over a real socket.io server and client, shared so the re-check and
 * sweep specs start the same app the delivery specs do. It lives apart from
 * the specs, and `tsconfig.app.json` leaves it out of the build.
 */

/**
 * The app's defaults. The live handlers carry limits of their own, so the
 * app's 20 applies to none of them: the subscribe and unsubscribe limit is
 * sized to the cap, so the cap tests' 201 subscribes pass where 20 would
 * refuse the 21st (#1533), and the signal limit is its own (#1549). The counts
 * are cleared after each test.
 */
export const THROTTLE_CONFIG: Record<string, number> = {
  'throttle.ttlMs': 60_000,
  'throttle.limit': 20,
  'throttle.trustedProxyHops': 0,
};

export const tokenOf = (userId: string): string => `token-${userId}`;

/** The id of `userId`'s session, which shares nothing with its token. */
export const sessionIdOf = (userId: string): string => `sid-${userId}`;

/**
 * Each bearer token names the user of the same name, and their one session.
 *
 * The sweep's specs end a session, or make the session store fail, with no
 * hook announcing it (#1537). {@link LiveHarness.reset} clears both.
 */
export class StubAuthService {
  /** The ids of sessions a lookup no longer finds, as when one expired or was revoked with no hook. */
  readonly ended = new Set<string>();

  /** When set, every lookup throws the 503 `AuthService` answers when the session store can't be read. */
  failing = false;

  async getSessionFromHeaders(headers: IncomingHttpHeaders) {
    if (this.failing) {
      throw new CodedHttpException(
        Http.ServiceUnavailable,
        'SESSION_UNAVAILABLE',
        t('errors.auth.session_unavailable'),
      );
    }

    const userId = headers.authorization?.replace(/^Bearer token-/, '');
    if (!userId || this.ended.has(sessionIdOf(userId))) {
      return null;
    }

    return {
      user: { id: userId, isAnonymous: false },
      session: { id: sessionIdOf(userId), createdAt: new Date(0), expiresAt: new Date(Date.now() + 60_000) },
    };
  }

  isValidSession(session: unknown): boolean {
    return session !== null && session !== undefined;
  }
}

/** A note's live topic: `note:<owner>~<name>`, owned by `<owner>`. */
export const noteTopic = (owner: string, name: string): string => `note:${owner}~${name}`;

/**
 * The owner of a note every user may follow, so a spec can put two users on
 * one live topic and withdraw one's access (#1534).
 */
export const SHARED = 'shared';

export interface NoteParams {
  readonly id: string;
}

/** What a subscriber is told of a note. A spec that checks again marks the fresh answer. */
export interface NoteState {
  readonly checkedAgain?: true;
  readonly owner: true;
}

/**
 * A live topic type that exists only in the specs (#1533), so the gateway's
 * delivery and refusals are shown without a production type. A note belongs
 * to the user its id names, or to everyone when that is {@link SHARED}; a note
 * named `locked` refuses even its owner with a code of its own, and an id
 * naming no owner is a note that doesn't exist.
 *
 * The knobs are for the specs that check a live topic again (#1534). All are
 * inert until a spec sets one. {@link LiveHarness.reset} clears those a spec
 * sets per test: `deny`, `fail`, `permits` and `stateOf`. `affectedBy` is set
 * once, before the app boots, and stays for the harness's life.
 *
 * It takes one signal, `ping`, which it relays as `note:pinged` with its
 * sender's id (#1549). A spec that wants another answer spies on
 * `signals.decide`, which `reset` restores.
 */
@Injectable()
@RegisterLiveTopicType()
export class NoteTopicType implements LiveTopicType<NoteParams, NoteState> {
  /**
   * The domain events that make a spec's subscribers check this type again.
   * Set only through `startLiveHarness({ affectedBy })`: the live namespace
   * reads it once, at boot, so setting it later would register nothing.
   */
  affectedBy: LiveTopicAffectedBy[] = [];

  /** `userId~name` pairs refused `not-found`, as when a subscriber has lost access. */
  readonly deny = new Set<string>();

  /** Note names whose check throws, standing in for an outage. */
  readonly fail = new Set<string>();

  readonly name = 'note';

  /** Every signal `signals.decide` was given, in order, cleared by `reset` (#1549). */
  readonly signalled: LiveSignal<NoteParams>[] = [];

  readonly signals: LiveTopicSignals<NoteParams> = {
    decide: async (signal) => {
      this.signalled.push(signal);

      return { data: { userId: signal.subscriber.userId }, frame: 'note:pinged', outcome: 'relay' };
    },
    names: ['ping'],
  };

  /**
   * When set, a subscriber must also pass it. It runs inside `authorize`, so
   * a spec can judge the subscriber on what their scope holds, such as the
   * abilities primed for it, as a production type does (#1534).
   */
  permits?: (subscriber: LiveSubscriber, params: NoteParams) => boolean;

  /** When set, the state an allowed subscriber is given in place of the default. */
  stateOf?: (subscriber: LiveSubscriber, params: NoteParams) => NoteState;

  /** Every subscriber `authorize` was given, in order. */
  readonly subscribers: LiveSubscriber[] = [];

  async authorize(subscriber: LiveSubscriber, params: NoteParams): Promise<LiveAuthorization<NoteState>> {
    this.subscribers.push(subscriber);
    const [owner, name] = params.id.split('~');

    if (name && this.fail.has(name)) {
      throw new Error('boom');
    }

    const theirs = owner === SHARED || owner === subscriber.userId;
    if (
      !name ||
      !theirs ||
      this.deny.has(`${subscriber.userId}~${name}`) ||
      this.permits?.(subscriber, params) === false
    ) {
      return { allowed: false, refusal: 'not-found' };
    }

    if (name === 'locked') {
      return {
        allowed: false,
        refusal: new CodedHttpException(403, 'NOTE_LOCKED', t('common.forbidden.action')),
      };
    }

    return { allowed: true, state: this.stateOf ? this.stateOf(subscriber, params) : { owner: true } };
  }

  parse(topic: string): NoteParams | null {
    const match = /^note:([\w~-]+)$/.exec(topic);

    return match ? { id: match[1] } : null;
  }
}

@Module({ providers: [{ provide: DatabaseService, useValue: {} }], exports: [DatabaseService] })
class StubDatabaseModule {}

/** One write of live presence, as the fake sockets client received it (#1538). */
export interface PresenceWrite {
  readonly command: 'zadd' | 'zrem';
  readonly key: string;
  readonly member: string;
}

/**
 * The connection the server logs relay subscribes on (#876). A spec hands the
 * relay a message with `emit('message', channel, message)`, as the driver does.
 */
export class FakeSubscriber extends EventEmitter {
  readonly channels: string[] = [];
  readonly disconnect = jest.fn();

  async subscribe(channel: string): Promise<number> {
    return this.channels.push(channel);
  }
}

/**
 * The sockets database's client for the specs (#1538): just the calls live
 * presence makes, kept in memory, so a spec reads what the api wrote and what
 * `LIVE_PRESENCE` answers from it. `pipeline()` applies its commands when
 * `exec` is called, in order, as Redis would.
 *
 * Presence reads and writes run as Lua scripts. This fake doesn't run Lua: it
 * tells them apart by their arguments, as the two scripts take them. A write
 * names the instance and how long its entry lasts; a count names only the key.
 * Like the scripts, it takes "now" from one clock, here this process's, and a
 * write first drops the entries that have expired.
 */
export class FakeSocketsClient {
  /** What the relay reads the database's number from (#876). */
  readonly options = { db: 1 };

  /** Key, then member, then the score: when the entry expires. */
  readonly sets = new Map<string, Map<string, number>>();

  /** The duplicate the server logs relay asked for (#876). */
  readonly subscriber = new FakeSubscriber();

  /** Every presence write, in the order it was sent. */
  readonly writes: PresenceWrite[] = [];

  duplicate(): FakeSubscriber {
    return this.subscriber;
  }

  pipeline() {
    const commands: Array<() => unknown> = [];
    const chain = {
      eval: (script: string, keyCount: number, key: string, ...argv: Array<string | number>) => {
        commands.push(() => this.evaluate(key, argv));
        return chain;
      },
      exec: async (): Promise<unknown[]> => commands.map((run) => [null, run()]),
      zrem: (key: string, member: string) => {
        commands.push(() => this.remove(key, member));
        return chain;
      },
    };

    return chain;
  }

  async eval(script: string, keyCount: number, key: string, ...argv: Array<string | number>): Promise<number> {
    return this.evaluate(key, argv);
  }

  async zrem(key: string, member: string): Promise<number> {
    return this.remove(key, member);
  }

  /** Forgets every entry and write, between specs. */
  clear(): void {
    this.sets.clear();
    this.writes.length = 0;
  }

  /** A presence script: a write when it names an instance and a TTL, a count when it names only the key. */
  private evaluate(key: string, argv: ReadonlyArray<string | number>): number {
    const now = Date.now();
    const entries = this.sets.get(key) ?? new Map<string, number>();
    if (argv.length === 0) {
      return [...entries.values()].filter((expiresAt) => expiresAt >= now).length;
    }

    const [member, ttl] = argv;
    for (const [held, expiresAt] of entries) {
      if (expiresAt < now) {
        entries.delete(held);
      }
    }

    this.writes.push({ command: 'zadd', key, member: String(member) });
    this.sets.set(key, entries.set(String(member), now + Number(ttl)));

    return 1;
  }

  private remove(key: string, member: string): number {
    this.writes.push({ command: 'zrem', key, member });

    return this.sets.get(key)?.delete(member) ? 1 : 0;
  }
}

/** Stands in for the sockets connection `RedisModule` provides in the app, which LiveModule's presence needs. */
@Module({})
class StubSocketsRedisModule {
  static of(client: FakeSocketsClient): DynamicModule {
    return {
      exports: [SOCKETS_REDIS_CLIENT],
      global: true,
      module: StubSocketsRedisModule,
      providers: [{ provide: SOCKETS_REDIS_CLIENT, useValue: client }],
    };
  }
}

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
export class PublishingFeature {
  constructor(@Inject(LIVE_PUBLISHER) readonly publisher: LivePublisher) {}
}

/** Not global, and imports nothing, so `LIVE_PUBLISHER` reaches it only if LiveModule is global. */
@Module({ providers: [PublishingFeature] })
class PublishingFeatureModule {}

/** A role graph with no grants: no live handler asks `PoliciesGuard` for one (#1533). */
export const roleGraph = (userId: string): UserWithRoles =>
  ({ id: userId, householdMember: [], eventsAttended: [], permissions: [], roles: [] }) as unknown as UserWithRoles;

export interface Frame {
  readonly args: unknown[];
  readonly event: string;
}

/** A subscribe's answer: `topic:subscribed`, or the refusal on `exception`. */
export type SubscribeAnswer = { refused: WsErrorPayload } | { subscribed: LiveSubscribed<unknown> };

/** An `authorize` held by {@link LiveHarness.holdNextAuthorize}. */
export interface HeldAuthorize {
  /** Lets the held call answer. */
  release(): void;

  /** Resolves once the call is held. */
  readonly started: Promise<void>;
}

/** Resolves once `predicate` holds, polling briefly, and fails the test if it never does. */
export async function until(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt++) {
    await delay(10);
  }

  expect(predicate()).toBe(true);
}

export interface LiveHarness {
  app: INestApplication;

  /** The publisher the gateway attached the namespace to, which `LIVE_PUBLISHER` resolves to. */
  attachedPublisher: unknown;

  /** The stub every session lookup goes to, whose `ended` and `failing` a spec sets per test (#1537). */
  auth: StubAuthService;

  baseUrl: string;

  /** Closes the app, and any socket a spec left open. Call it in `afterAll`. */
  close(): Promise<void>;

  /**
   * Connects a client to `namespace`, the live namespace by default, as
   * `userId`. {@link LiveHarness.reset} disconnects it, though it waits only
   * for the live namespace to let its sockets go. Another namespace is there
   * only if `startLiveHarness({ imports })` mounted it (#1537). It connects
   * over WebSocket unless `transports` names others (#876).
   */
  connectedAs(userId: string, namespace?: string, transports?: string[]): Promise<ClientSocket>;

  /** Every frame `socket` receives from now on, in order. */
  framesOf(socket: ClientSocket): Frame[];

  /**
   * Holds the note type's next `authorize` until `release` is called, then
   * answers with `answer`, the type's own answer by default (#1534).
   */
  holdNextAuthorize(answer?: () => Promise<LiveAuthorization<NoteState>>): HeldAuthorize;

  /** The socket ids in a live topic's room, as the adapter holds them, whether or not they are connected. */
  membersOf(topic: string): string[];

  namespace: Namespace;
  note: NoteTopicType;
  publisher: LivePublisher;

  /**
   * Puts the app back as a spec found it: disconnects every client, waits for
   * the server to let them go, clears the throttle counts, the note type's
   * recorded subscribers and per-test knobs, the sessions `auth` was told
   * have ended and its `failing`, and restores every mock. The note type's
   * `affectedBy` stays as the harness was started with. Call it in
   * `afterEach`.
   */
  reset(): Promise<void>;

  /**
   * Sends `socket`'s user a sentinel through their own `user:` room and waits
   * for it. A socket hears its frames in order, so anything the server sent
   * it before the sentinel has arrived by the time this resolves.
   */
  sentinel(socket: ClientSocket, userId: string): Promise<void>;

  /** The server's end of a connected client socket. */
  serverSocketOf(socket: ClientSocket): Socket;

  /** The sockets database's client the api's presence writes to, kept in memory (#1538). */
  sockets: FakeSocketsClient;

  /** Sends a subscribe and resolves with its answer, told apart by the frame's correlation id. */
  subscribe(socket: ClientSocket, frame: Record<string, unknown>): Promise<SubscribeAnswer>;

  /** Subscribes to `topic` and fails the test unless it is answered `topic:subscribed`. */
  subscribed(socket: ClientSocket, topic: string): Promise<LiveSubscribed<unknown>>;
}

/**
 * Boots the live namespace over a real socket.io server and client. A spec
 * may set the note type's knobs per test, then call `reset`.
 * `overrides.permissions` replaces members of the stubbed `PermissionsService`.
 *
 * `overrides.affectedBy` is the note type's `affectedBy` (#1534). It is given
 * here, before the app boots, because the live namespace reads every type's
 * `affectedBy` once, at boot, and listens for the domain events it names
 * from then on: one set on `note.affectedBy` later would register nothing.
 *
 * `overrides.imports` are mounted beside the live namespace, as another
 * authenticated namespace's module is in AppModule, for the sweep's specs,
 * which walk every authenticated namespace (#1537). The modules this
 * harness stubs are stubbed for them too.
 */
export async function startLiveHarness(overrides?: {
  affectedBy?: readonly LiveTopicAffectedBy[];
  imports?: NonNullable<ModuleMetadata['imports']>;
  permissions?: Partial<PermissionsService>;
}): Promise<LiveHarness> {
  const throttlerStorage = new ThrottlerStorageService();
  const socketsClient = new FakeSocketsClient();
  const sockets: ClientSocket[] = [];

  // The publisher is attached the namespace the gateway initialised, which
  // the specs read through to inspect a room's members.
  const attach = jest.spyOn(SocketLivePublisher.prototype, 'attach');

  const moduleRef = await Test.createTestingModule({
    imports: [
      ClsModule.forRoot({ global: true }),
      AuditContextModule,
      StubSocketsRedisModule.of(socketsClient),
      // The app's one emitter, global as AppModule mounts it: LiveModule
      // imports none of its own, so the re-check listens where services emit (#1534).
      EventEmitterModule.forRoot(),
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
      ...(overrides?.imports ?? []),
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
    .useValue({
      getUserRoleGraph: async (userId: string) => roleGraph(userId),
      loadUserRoleGraphs: async (userIds: readonly string[]) =>
        new Map(userIds.map((userId) => [userId, roleGraph(userId)])),
      ...overrides?.permissions,
    })
    .overrideProvider(PERMISSIONS_CACHE)
    .useValue({})
    .compile();

  if (overrides?.affectedBy) {
    moduleRef.get(NoteTopicType).affectedBy = [...overrides.affectedBy];
  }

  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  const namespace: Namespace = attach.mock.calls[0][0];
  const attachedPublisher = attach.mock.contexts[0];
  attach.mockRestore();
  // A re-check tells the other api processes through the adapter (#1534). The specs' in-memory adapter has no other
  // process and answers with a console warning, so it is told nothing. A plain assignment, not a spy: `reset`
  // restores every mock, and a spy would be undone after the first test. A spec may still spy on it for one test.
  namespace.adapter.serverSideEmit = (): void => undefined;
  const note = app.get(NoteTopicType);
  const publisher = app.get<LivePublisher>(LIVE_PUBLISHER);
  const auth = app.get<AuthService, StubAuthService>(AuthService);

  const disconnectAll = (): void => {
    for (const socket of sockets.splice(0)) {
      socket.disconnect();
    }
  };

  const subscribe = (socket: ClientSocket, frame: Record<string, unknown>): Promise<SubscribeAnswer> =>
    new Promise((resolve) => {
      const ours = (payload: { correlationId?: unknown }): boolean => payload.correlationId === frame['correlationId'];
      const onSubscribed = (payload: LiveSubscribed<unknown>): void => {
        if (ours(payload)) {
          stop();
          resolve({ subscribed: payload });
        }
      };

      const onRefused = (payload: WsErrorPayload): void => {
        if (ours(payload)) {
          stop();
          resolve({ refused: payload });
        }
      };

      const stop = (): void => {
        socket.off(LiveEvents.Subscribed, onSubscribed);
        socket.off(WsErrorEvents.Exception, onRefused);
      };

      socket.on(LiveEvents.Subscribed, onSubscribed);
      socket.on(WsErrorEvents.Exception, onRefused);
      socket.emit(LiveEvents.Subscribe, frame);
    });

  return {
    app,
    attachedPublisher,
    auth,
    baseUrl,
    namespace,
    note,
    publisher,
    sockets: socketsClient,
    subscribe,

    async close() {
      disconnectAll();
      await app.close();
    },

    async connectedAs(userId, namespaceName = LIVE_NAMESPACE, transports = ['websocket']) {
      const socket = io(`${baseUrl}/${namespaceName}`, {
        autoConnect: false,
        forceNew: true,
        reconnection: false,
        transports,
        auth: { token: tokenOf(userId) },
      });
      sockets.push(socket);

      await new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('connect_error', reject);
        socket.connect();
      });

      return socket;
    },

    framesOf(socket) {
      const frames: Frame[] = [];
      socket.onAny((event: string, ...args: unknown[]) => frames.push({ event, args }));

      return frames;
    },

    holdNextAuthorize(answer) {
      let release: () => void = () => undefined;
      let markStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => (markStarted = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const authorize = note.authorize.bind(note);

      // A per-test spy, which `reset` restores.
      jest.spyOn(note, 'authorize').mockImplementationOnce(async (subscriber, params) => {
        markStarted();
        await gate;

        return answer ? answer() : authorize(subscriber, params);
      });

      return { release: () => release(), started };
    },

    membersOf(topic) {
      return [...(namespace.adapter.rooms.get(liveTopicRoom(topic)) ?? [])];
    },

    async reset() {
      disconnectAll();

      // Tests reuse live topics, so each starts once the server has let every
      // earlier socket go and no room still holds one.
      for (let attempt = 0; attempt < 100 && namespace.sockets.size > 0; attempt++) {
        await delay(10);
      }

      expect(namespace.sockets.size).toBe(0);
      throttlerStorage.onApplicationShutdown();
      throttlerStorage.storage.clear();
      note.subscribers.length = 0;
      note.signalled.length = 0;
      note.deny.clear();
      note.fail.clear();
      note.permits = undefined;
      note.stateOf = undefined;
      auth.ended.clear();
      auth.failing = false;
      socketsClient.clear();
      jest.restoreAllMocks();
    },

    async sentinel(socket, userId) {
      const arrived = new Promise<void>((resolve) => socket.once('sentinel', () => resolve()));
      namespace.to(userRoom(userId)).emit('sentinel', {});
      await arrived;
    },

    serverSocketOf(socket) {
      const serverSocket = namespace.sockets.get(String(socket.id));
      if (!serverSocket) {
        throw new Error(`The server holds no socket ${socket.id}`);
      }

      return serverSocket;
    },

    async subscribed(socket, topic) {
      const answer = await subscribe(socket, { correlationId: randomUUID(), topic });
      if (!('subscribed' in answer)) {
        throw new Error(`Subscribe to ${topic} refused: ${JSON.stringify(answer.refused)}`);
      }

      return answer.subscribed;
    },
  };
}
