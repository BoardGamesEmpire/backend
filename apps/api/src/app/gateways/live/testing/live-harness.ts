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
import type { LiveAuthorization, LivePublisher, LiveSubscriber, LiveTopicAffectedBy, LiveTopicType } from '@bge/live';
import { LIVE_PUBLISHER, RegisterLiveTopicType } from '@bge/live';
import type { UserWithRoles } from '@bge/permissions';
import { PERMISSIONS_CACHE, PermissionsModule, PermissionsService } from '@bge/permissions';
import type { INestApplication } from '@nestjs/common';
import { Inject, Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorageService } from '@nestjs/throttler';
import { ClsModule } from 'nestjs-cls';
import { I18nModule } from 'nestjs-i18n';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { Namespace } from 'socket.io';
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
 * The app's defaults. The live handlers carry a limit of their own, sized to
 * the cap, so the cap tests' 201 subscribes pass where the app's 20 would
 * refuse the 21st (#1533). The counts are cleared after each test.
 */
export const THROTTLE_CONFIG: Record<string, number> = {
  'throttle.ttlMs': 60_000,
  'throttle.limit': 20,
  'throttle.trustedProxyHops': 0,
};

export const tokenOf = (userId: string): string => `token-${userId}`;

/** The id of `userId`'s session, which shares nothing with its token. */
export const sessionIdOf = (userId: string): string => `sid-${userId}`;

/** Each bearer token names the user of the same name, and their one session. */
export class StubAuthService {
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
export const noteTopic = (owner: string, name: string): string => `note:${owner}~${name}`;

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
 * to the user its id names; a note named `locked` refuses even its owner with
 * a code of its own, and an id naming no owner is a note that doesn't exist.
 *
 * The knobs are for the specs that check a live topic again (#1534). All are
 * inert until a spec sets one, and {@link LiveHarness.reset} clears them.
 */
@Injectable()
@RegisterLiveTopicType()
export class NoteTopicType implements LiveTopicType<NoteParams, NoteState> {
  /** The domain events that make a spec's subscribers check this type again. */
  affectedBy: LiveTopicAffectedBy[] = [];

  /** `userId~name` pairs refused `not-found`, as when a subscriber has lost access. */
  readonly deny = new Set<string>();

  /** Note names whose check throws, standing in for an outage. */
  readonly fail = new Set<string>();

  readonly name = 'note';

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

    if (!name || owner !== subscriber.userId || this.deny.has(`${subscriber.userId}~${name}`)) {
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

export interface LiveHarness {
  app: INestApplication;

  /** The publisher the gateway attached the namespace to, which `LIVE_PUBLISHER` resolves to. */
  attachedPublisher: unknown;

  baseUrl: string;

  /** Closes the app, and any socket a spec left open. Call it in `afterAll`. */
  close(): Promise<void>;

  /** Connects a client to the `/live` namespace as `userId`. {@link LiveHarness.reset} disconnects it. */
  connectedAs(userId: string): Promise<ClientSocket>;

  /** Every frame `socket` receives from now on, in order. */
  framesOf(socket: ClientSocket): Frame[];

  namespace: Namespace;
  note: NoteTopicType;
  publisher: LivePublisher;

  /**
   * Puts the app back as a spec found it: disconnects every client, waits for
   * the server to let them go, clears the throttle counts, the note type's
   * recorded subscribers and knobs, and restores every mock. Call it in
   * `afterEach`.
   */
  reset(): Promise<void>;
}

/**
 * Boots the live namespace over a real socket.io server and client. A spec
 * may set `note.affectedBy` and the other knobs per test, then call `reset`.
 * `overrides.permissions` replaces members of the stubbed `PermissionsService`.
 */
export async function startLiveHarness(overrides?: {
  permissions?: Partial<PermissionsService>;
}): Promise<LiveHarness> {
  const throttlerStorage = new ThrottlerStorageService();
  const sockets: ClientSocket[] = [];

  // The publisher is attached the namespace the gateway initialised, which
  // the specs read through to inspect a room's members.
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
    .useValue({
      getUserRoleGraph: async (userId: string) => roleGraph(userId),
      loadUserRoleGraphs: async (userIds: readonly string[]) =>
        new Map(userIds.map((userId) => [userId, roleGraph(userId)])),
      ...overrides?.permissions,
    })
    .overrideProvider(PERMISSIONS_CACHE)
    .useValue({})
    .compile();

  const app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  const namespace: Namespace = attach.mock.calls[0][0];
  const attachedPublisher = attach.mock.contexts[0];
  attach.mockRestore();
  const note = app.get(NoteTopicType);
  const publisher = app.get<LivePublisher>(LIVE_PUBLISHER);

  const disconnectAll = (): void => {
    for (const socket of sockets.splice(0)) {
      socket.disconnect();
    }
  };

  return {
    app,
    attachedPublisher,
    baseUrl,
    namespace,
    note,
    publisher,

    async close() {
      disconnectAll();
      await app.close();
    },

    async connectedAs(userId) {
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
    },

    framesOf(socket) {
      const frames: Frame[] = [];
      socket.onAny((event: string, ...args: unknown[]) => frames.push({ event, args }));

      return frames;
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
      note.affectedBy = [];
      note.deny.clear();
      note.fail.clear();
      note.stateOf = undefined;
      jest.restoreAllMocks();
    },
  };
}
