import type { Actor } from '@bge/actor-context';
import { AuditContextModule, getActorSnapshotFromCls } from '@bge/actor-context';
import { injectActorContextMetadata, WsActorScope } from '@bge/actor-context-transport';
import { AuthService } from '@bge/auth';
import { GatewayCoordinatorClientService } from '@bge/coordinator';
import { Action, DatabaseModule, DatabaseService, ResourceType } from '@bge/database';
import { gameListScope, GameService } from '@bge/game';
import { GameSearchService, SearchEvents } from '@bge/game-search';
import type { I18nTranslations, LocaleResolutionInput } from '@bge/i18n';
import {
  ClsLocaleResolver,
  FALLBACK_LOCALE,
  I18N_CATALOG_DIR,
  i18nValidationMessage,
  LocaleResolutionService,
} from '@bge/i18n';
import { sessionRoom, userRoom } from '@bge/live';
import type { UserWithRoles } from '@bge/permissions';
import {
  AbilityService,
  PERMISSIONS_CACHE,
  PermissionsModule,
  PermissionsService,
  PoliciesGuard,
} from '@bge/permissions';
import type { WsErrorPayload } from '@bge/shared';
import { BGE_ACTOR_HEADER, WsErrorEvents } from '@bge/shared';
import { Metadata } from '@grpc/grpc-js';
import type { INestApplication } from '@nestjs/common';
import { Logger, Module, UsePipes } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerModule, ThrottlerStorageService } from '@nestjs/throttler';
import { MessageBody, SubscribeMessage, WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import { IsString } from 'class-validator';
import { ClsModule } from 'nestjs-cls';
import { I18nModule, I18nService } from 'nestjs-i18n';
import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Observable } from 'rxjs';
import type { Namespace } from 'socket.io';
import { Socket as ServerSocket } from 'socket.io';
import type { Socket as ClientSocket } from 'socket.io-client';
import { io, Manager } from 'socket.io-client';
import { createThrottlers } from '../../lib/throttlers';
import { WsErrorFilter } from '../filters';
import { GameSearchGateway } from '../game/search.gateway';
import {
  AuthenticatedGateway,
  authenticatedNamespaces,
  endSessionOnEveryNamespace,
  MAX_TIMER_DELAY_MS,
} from './authenticated.gateway';
import { CONNECTING_REFUSAL_TTL_MS, SESSION_ENDED_EVENT } from './session-endings';
import { WsFrameScope } from './ws-frame-scope';
import { WsSessionGuard } from './ws-session';
import { WsTranslator } from './ws-translator';
import { WsValidationPipe } from './ws-validation.pipe';

const USER_A = 'user-a';
const USER_B = 'user-b';
const USER_WITHOUT_READ = 'user-without-read';
const USER_WITHOUT_ROLE_GRAPH = 'user-without-role-graph';

/** Connected only by the room tests, so no other test's closing socket is still in its rooms. */
const USER_WITH_TWO_SESSIONS = 'user-with-two-sessions';

/** Each token authenticates as the user of the same name; one fails its lookup. */
const OUTAGE_TOKEN = 'token-outage';

/**
 * The bearer token of one of `userId`'s sessions. A user's sessions are told
 * apart by name, after a `~`, and a token without one is the user's first.
 */
const tokenOf = (userId: string, session?: string): string => `token-${userId}${session ? `~${session}` : ''}`;

/**
 * The id of one of `userId`'s sessions, which shares nothing with its token,
 * so a room named by the token can't pass for one named by the id (#1533).
 */
const sessionIdOf = (userId: string, session = 'first'): string => `sid-${userId}-${session}`;

/** When a session the stub looks up was created, unless a test names another time (#1535). */
const SESSION_CREATED_AT = Date.parse('2026-12-01T00:00:00.000Z');

/**
 * How many frames one user may send one handler in the throttle window. Low
 * enough for a test to reach: no other test sends one handler more than two
 * frames as one user, and the counts are cleared after each test.
 */
const FRAME_LIMIT = 3;

/** The catalog's copy for a 500, which both a frame's and a handshake's carry (#527). */
const FAILED =
  "Something went wrong on the server, so your request wasn't completed. Try again, and if it keeps happening, tell the server's admin";

/** The app's own throttler tiers, at {@link FRAME_LIMIT}. */
const THROTTLE_CONFIG: Record<string, number> = {
  'throttle.ttlMs': 60_000,
  'throttle.limit': FRAME_LIMIT,
  'throttle.trustedProxyHops': 0,
};

/**
 * A role graph whose one game read is of the games its holder created, so the
 * conditions a query receives name the user whose abilities built them. It
 * also asks the DataGateways, as every `User` may (#1076).
 */
function roleGraph(userId: string, canRead: boolean): UserWithRoles {
  const readOwnGames = {
    action: Action.read,
    subject: ResourceType.Game,
    conditions: { createdById: '{{user.id}}' },
    fields: [],
    inverted: false,
  };
  const askDataGateways = {
    action: Action.read,
    subject: ResourceType.DataGatewaySearch,
    conditions: null,
    fields: [],
    inverted: false,
  };

  return {
    id: userId,
    householdMember: [],
    eventsAttended: [],
    permissions: [],
    roles: canRead
      ? [{ role: { name: 'User', permissions: [{ permission: readOwnGames }, { permission: askDataGateways }] } }]
      : [],
  } as unknown as UserWithRoles;
}

const userActor = (userId: string): Actor => ({ kind: 'user', userId });

/**
 * The scope a local search by `userId` reads within: that user's
 * {@link gameListScope}, clipped by the read conditions {@link roleGraph}
 * gives them, as CASL renders them for Prisma. The user is named twice, once
 * by the scope and once by the ceiling, so both halves are shown to come from
 * the frame's actor.
 */
const scopeOf = (userId: string) => ({
  ...gameListScope(userId),
  AND: [{ OR: [{ createdById: userId }] }],
});

/**
 * A session lookup that can be held open, so a client's first frame reaches
 * the server while its connection is still being authenticated. Each bearer
 * token names the user of the same name, and which of their sessions
 * ({@link tokenOf}), and a user's sessions are gone once the user is in
 * `endedSessions`.
 */
class GatedAuthService {
  private gate: Promise<void> = Promise.resolve();
  private release: () => void = () => undefined;
  private markLookupStarted: () => void = () => undefined;

  /** Resolves once a held lookup has begun. */
  lookupStarted: Promise<void> = Promise.resolve();

  /** The headers each lookup was given, in order. */
  readonly lookups: IncomingHttpHeaders[] = [];

  /** The options each lookup was given, in order (#1535). */
  readonly lookupOptions: unknown[] = [];

  /** Users whose every lookup throws, as when the session store can't be read (#1535). */
  readonly failing = new Set<string>();

  /** When each session was created, in epoch ms, by its id; {@link SESSION_CREATED_AT} for any not named (#1535). */
  readonly createdAt = new Map<string, number>();

  /**
   * When each session expires, in epoch ms, by its id: each lookup of the
   * session reads the next time named, and the last one named from then on.
   * An hour from the lookup for any not named (#1535).
   */
  readonly expiresAt = new Map<string, number[]>();

  /** The expiry this lookup of session `id` reads, taking it off the session's list unless it is the last. */
  private nextExpiry(id: string): number | undefined {
    const times = this.expiresAt.get(id);

    return times && times.length > 1 ? times.shift() : times?.[0];
  }

  constructor(private readonly endedSessions: ReadonlySet<string>) {}

  /** Holds every lookup until the returned function is called. */
  hold(): () => void {
    this.gate = new Promise<void>((settle) => (this.release = settle));
    this.lookupStarted = new Promise<void>((settle) => (this.markLookupStarted = settle));

    return () => this.release();
  }

  async getSessionFromHeaders(headers: IncomingHttpHeaders, options?: unknown) {
    this.lookups.push(headers);
    this.lookupOptions.push(options);
    this.markLookupStarted();
    await this.gate;

    const token = headers.authorization?.replace(/^Bearer /, '');
    if (token === OUTAGE_TOKEN) {
      throw new Error('connect ECONNREFUSED redis:6379');
    }

    const [userId, session] = token?.replace(/^token-/, '').split('~') ?? [];
    if (userId && this.failing.has(userId)) {
      throw new Error('connect ECONNREFUSED redis:6379');
    }

    if (!userId || this.endedSessions.has(userId)) {
      return null;
    }

    const id = sessionIdOf(userId, session);

    return {
      user: { id: userId, isAnonymous: false },
      session: {
        id,
        createdAt: new Date(this.createdAt.get(id) ?? SESSION_CREATED_AT),
        expiresAt: new Date(this.nextExpiry(id) ?? Date.now() + 60 * 60_000),
      },
    };
  }

  isValidSession(session: unknown): boolean {
    return session !== null && session !== undefined;
  }
}

let unscopedHandlerRan = false;

/**
 * A gateway that overrides `afterInit` without calling the base's, so none
 * of its connections is authenticated.
 */
@WebSocketGateway({ namespace: 'unauthenticated' })
class UnauthenticatedGateway extends AuthenticatedGateway {
  protected readonly logger = new Logger(UnauthenticatedGateway.name);

  override afterInit(): void {
    // Deliberately empty.
  }
}

/**
 * A gateway that overrides both `afterInit` and `handleConnection` without
 * calling the base's, so its connections stay open and none of their frames
 * runs inside an actor scope.
 */
@WebSocketGateway({ namespace: 'unscoped' })
class UnscopedGateway extends AuthenticatedGateway {
  protected readonly logger = new Logger(UnscopedGateway.name);

  override afterInit(): void {
    // Deliberately empty.
  }

  override handleConnection(): void {
    // Deliberately empty.
  }

  @SubscribeMessage('ping')
  ping() {
    unscopedHandlerRan = true;
    return { event: 'pong', data: {} };
  }
}

/** A frame whose validator names a catalog key, as the search DTOs' do (#503). */
class MarkedDto {
  @IsString({ message: i18nValidationMessage('validation.isString') })
  query!: string;
}

@WebSocketGateway({ namespace: 'marked' })
class MarkedGateway extends AuthenticatedGateway {
  protected readonly logger = new Logger(MarkedGateway.name);

  /** Its namespace, through which a test reaches the server and every other namespace. */
  @WebSocketServer()
  readonly namespace!: Namespace;

  @UsePipes(new WsValidationPipe())
  @SubscribeMessage('mark')
  mark(@MessageBody() dto: MarkedDto) {
    return { event: 'marked', data: dto };
  }
}

@Module({ providers: [{ provide: DatabaseService, useValue: {} }], exports: [DatabaseService] })
class StubDatabaseModule {}

/**
 * What a frame runs inside, over a real socket.io server and client (#427,
 * #498): the actor its connection authenticated as, and that actor's
 * abilities, in every guard, the handler, and the exception filter.
 *
 * Only an in-process test can hold the session lookup open while a client
 * sends its first frame, which is what exposes the window between the
 * connection and its actor. Over the shipped bundle the lookup nearly always
 * wins the race, so an e2e passes whether or not the window exists.
 */
describe('AuthenticatedGateway (over a real socket)', () => {
  let app: INestApplication;
  let baseUrl: string;
  let auth: GatedAuthService;
  let abilityService: AbilityService;
  const sockets: ClientSocket[] = [];

  /** Users whose read grant has been taken away since they connected. */
  const revoked = new Set<string>();
  const getUserRoleGraph = jest.fn(async (userId: string) => {
    if (userId === USER_WITHOUT_ROLE_GRAPH) {
      throw new Error('role graph unavailable');
    }

    return roleGraph(userId, userId !== USER_WITHOUT_READ && !revoked.has(userId));
  });

  /** Users whose session has ended since they connected. */
  const endedSessions = new Set<string>();

  const throttlerStorage = new ThrottlerStorageService();

  /** The actor each frame ran as when its session was checked. */
  const sessionGuardSaw: (Actor | null)[] = [];

  /** What `PoliciesGuard` read on each frame: the actor, and the rules of its abilities. */
  const policiesGuardSaw: { abilityRules: unknown[]; actor: Actor | null }[] = [];

  /** The rules of the abilities an explicit resolution gives `userId`. */
  const resolvedAbilityRules = async (userId: string) =>
    (await abilityService.resolveAbilitiesForActor(userActor(userId))).map((ability) => ability.rules);

  /**
   * The real search service's local query, answering nothing. The service
   * itself is real so the scope each frame reads within is the one it
   * composes from that frame's actor.
   */
  let queryLocalGames: jest.SpiedFunction<GameSearchService['queryLocalGames']>;

  /** The actor each coordinator call would carry on its `x-bge-actor` header. */
  const coordinatorSaw: (Actor | null)[] = [];
  const searchGames = jest.fn(
    () =>
      new Observable<never>((subscriber) => {
        // What the coordinator client's outbound interceptor sends, computed
        // where the call is made.
        const metadata = new Metadata();
        injectActorContextMetadata(metadata);
        const [header] = metadata.get(BGE_ACTOR_HEADER);
        coordinatorSaw.push(header ? JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')) : null);
        subscriber.complete();
      }),
  );

  /** The actor each call to the exception filter ran as. */
  const filterSaw: (Actor | null)[] = [];

  /** Each user's preferred language, for a search that names none (#39). */
  const storedLanguage = jest.fn<Promise<string | null>, [string]>(async () => 'de');

  /**
   * Stands in for the preference lookup, which needs the database. French is
   * treated as supported, so a French `Accept-Language` resolves to it.
   */
  const resolveLocale = jest.fn(async ({ acceptLanguage }: LocaleResolutionInput) =>
    acceptLanguage?.startsWith('fr') ? 'fr' : FALLBACK_LOCALE,
  );
  let i18n: I18nService<I18nTranslations>;

  beforeAll(async () => {
    const sessionCanActivate = WsSessionGuard.prototype.canActivate;
    jest.spyOn(WsSessionGuard.prototype, 'canActivate').mockImplementation(function (this: WsSessionGuard, ...args) {
      sessionGuardSaw.push(getActorSnapshotFromCls().actor ?? null);
      return sessionCanActivate.apply(this, args);
    });

    const filterCatch = WsErrorFilter.prototype.catch;
    jest.spyOn(WsErrorFilter.prototype, 'catch').mockImplementation(function (this: WsErrorFilter, ...args) {
      filterSaw.push(getActorSnapshotFromCls().actor ?? null);
      return filterCatch.apply(this, args);
    });

    const policiesCanActivate = PoliciesGuard.prototype.canActivate;
    jest.spyOn(PoliciesGuard.prototype, 'canActivate').mockImplementation(function (this: PoliciesGuard, ...args) {
      policiesGuardSaw.push({
        actor: getActorSnapshotFromCls().actor ?? null,
        abilityRules: abilityService.getCurrentAbilities().map((ability) => ability.rules),
      });
      return policiesCanActivate.apply(this, args);
    });

    auth = new GatedAuthService(endedSessions);

    const moduleRef = await Test.createTestingModule({
      imports: [
        ClsModule.forRoot({ global: true }),
        AuditContextModule,
        PermissionsModule,
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
          // The api's resolver (I18nConfigModule). Nest runs nestjs-i18n's global
          // interceptor on frames too, and it resolves a frame's locale from CLS.
          resolvers: [ClsLocaleResolver],
        }),
        ThrottlerModule.forRoot({
          throttlers: createThrottlers({ getOrThrow: <T>(key: string) => THROTTLE_CONFIG[key] as T }),
          storage: throttlerStorage,
        }),
      ],
      providers: [
        WsActorScope,
        WsFrameScope,
        WsTranslator,
        GameSearchGateway,
        UnauthenticatedGateway,
        UnscopedGateway,
        MarkedGateway,
        { provide: LocaleResolutionService, useValue: { resolve: resolveLocale, storedLanguage } },
        { provide: AuthService, useValue: auth },
        GameSearchService,
        // Never read: the search's one query is spied below.
        { provide: DatabaseService, useValue: {} },
        { provide: GatewayCoordinatorClientService, useValue: { searchGames } },
        // Never asked: a WebSocket search lists no expansions (#1067).
        { provide: GameService, useValue: {} },
      ],
    })
      .overrideModule(DatabaseModule)
      .useModule(StubDatabaseModule)
      .overrideProvider(PermissionsService)
      .useValue({ getUserRoleGraph })
      // Never read, since the service above is stubbed. The real one needs the
      // shared cache client, which this spec doesn't open (#786).
      .overrideProvider(PERMISSIONS_CACHE)
      .useValue({})
      .compile();

    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    abilityService = app.get(AbilityService);
    i18n = app.get(I18nService);
    queryLocalGames = jest.spyOn(app.get(GameSearchService), 'queryLocalGames').mockResolvedValue([]);
  });

  afterEach(() => {
    for (const socket of sockets.splice(0)) {
      socket.disconnect();
    }

    revoked.clear();
    endedSessions.clear();
    // Its pending expiry timers first, which would otherwise fire on keys cleared here.
    throttlerStorage.onApplicationShutdown();
    throttlerStorage.storage.clear();
    auth.lookups.length = 0;
    auth.lookupOptions.length = 0;
    auth.failing.clear();
    auth.createdAt.clear();
    auth.expiresAt.clear();
    sessionGuardSaw.length = 0;
    policiesGuardSaw.length = 0;
    filterSaw.length = 0;
    coordinatorSaw.length = 0;
    unscopedHandlerRan = false;
    jest.clearAllMocks();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  /**
   * A socket authenticating as `userId` on `namespace`, not yet connected, with
   * the token of the user's `session` (their first if none is named).
   * `headers` go on its handshake beside the token.
   */
  const socketAs = (
    userId: string,
    namespace = 'games/search',
    {
      acceptLanguage,
      headers = {},
      session,
    }: { acceptLanguage?: string; headers?: Record<string, string>; session?: string } = {},
  ): ClientSocket => {
    const socket = io(`${baseUrl}/${namespace}`, {
      autoConnect: false,
      forceNew: true,
      reconnection: false,
      transports: ['websocket'],
      auth: { token: tokenOf(userId, session) },
      extraHeaders: { ...(acceptLanguage && { 'accept-language': acceptLanguage }), ...headers },
    });
    sockets.push(socket);

    return socket;
  };

  const connected = async (socket: ClientSocket): Promise<ClientSocket> => {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
      socket.connect();
    });

    return socket;
  };

  const searchStart = (overrides: Record<string, unknown> = {}) => ({
    correlationId: randomUUID(),
    query: 'Gloomhaven',
    includeLocal: true,
    includeExternal: false,
    ...overrides,
  });

  /**
   * Resolves with the `search:error` frames a search sent, once its
   * `search:done` arrives. Rejects if the search is refused or the
   * connection fails, so a test fails naming what happened rather than
   * timing out.
   */
  const searchOutcome = (socket: ClientSocket, correlationId: string) =>
    new Promise<{ errors: unknown[] }>((resolve, reject) => {
      const errors: unknown[] = [];
      socket.on(SearchEvents.SearchError, (payload: { correlationId: string }) => {
        if (payload.correlationId === correlationId) {
          errors.push(payload);
        }
      });
      socket.on(SearchEvents.SearchDone, (payload: { correlationId: string }) => {
        if (payload.correlationId === correlationId) {
          resolve({ errors });
        }
      });
      socket.on(WsErrorEvents.Exception, (payload: WsErrorPayload) => {
        if (payload.correlationId === correlationId) {
          reject(new Error(`Search refused: ${JSON.stringify(payload)}`));
        }
      });
      socket.on('connect_error', (error: Error) => reject(error));
    });

  /**
   * Resolves with the refusal a frame is answered with, and rejects if it is
   * served instead. Given a correlation id, only that search's frames count.
   */
  const refusalOf = (socket: ClientSocket, correlationId?: string) =>
    new Promise<WsErrorPayload>((resolve, reject) => {
      const ours = (payload: { correlationId?: string }) =>
        correlationId === undefined || payload.correlationId === correlationId;
      const served = () => reject(new Error('The frame was served, not refused'));

      socket.on(WsErrorEvents.Exception, (payload: WsErrorPayload) => ours(payload) && resolve(payload));
      socket.on(SearchEvents.SearchDone, (payload: { correlationId: string }) => ours(payload) && served());
      socket.once('pong', served);
    });

  describe('frames sent before their connection is accepted', () => {
    it("run as the socket's user in every guard, the handler, the coordinator call and the filter", async () => {
      const release = auth.hold();
      const socket = socketAs(USER_A);
      const served = searchStart({ includeExternal: true, gatewayIds: ['bgg-gw-1'] });
      const refused = searchStart({ includeLocal: false });
      const outcome = searchOutcome(socket, served.correlationId);
      const refusal = refusalOf(socket, refused.correlationId);

      socket.connect();
      socket.emit(SearchEvents.SearchStart, served);
      socket.emit(SearchEvents.SearchStart, refused);

      // Long enough for the frames to be handled already, if the server lets
      // them through before the connection's lookup has finished.
      await auth.lookupStarted;
      await delay(100);
      release();

      expect(await outcome).toEqual({ errors: [] });
      expect(await refusal).toMatchObject({ statusCode: 400, correlationId: refused.correlationId });
      expect(sessionGuardSaw).toEqual([userActor(USER_A), userActor(USER_A)]);
      expect(policiesGuardSaw.map(({ actor }) => actor)).toEqual([userActor(USER_A), userActor(USER_A)]);
      expect(queryLocalGames.mock.calls.map(([, scope]) => scope)).toEqual([scopeOf(USER_A)]);
      expect(storedLanguage.mock.calls).toEqual([[USER_A]]);
      expect(coordinatorSaw).toEqual([userActor(USER_A)]);
      expect(filterSaw).toEqual([userActor(USER_A)]);
    });
  });

  describe('the rooms a connection joins', () => {
    /** The ids of the server's sockets in `room` on `namespace`, sorted. */
    const socketIdsIn = async (namespace: string, room: string): Promise<string[]> => {
      const members = await app.get(MarkedGateway).namespace.server.of(namespace).in(room).fetchSockets();

      return members.map(({ id }) => id).sort();
    };

    it("joins each connection to its user's and its session's rooms, on every namespace (#1533)", async () => {
      // games/search is a real gateway, which shows the rooms aren't the live
      // namespace's alone.
      for (const namespace of ['marked', 'games/search']) {
        const [first, second] = await Promise.all([
          connected(socketAs(USER_WITH_TWO_SESSIONS, namespace)),
          connected(socketAs(USER_WITH_TWO_SESSIONS, namespace, { session: 'second' })),
        ]);

        expect(await socketIdsIn(`/${namespace}`, userRoom(USER_WITH_TWO_SESSIONS))).toEqual(
          [first.id, second.id].sort(),
        );
        expect(await socketIdsIn(`/${namespace}`, sessionRoom(sessionIdOf(USER_WITH_TWO_SESSIONS)))).toEqual([
          first.id,
        ]);
        expect(await socketIdsIn(`/${namespace}`, sessionRoom(sessionIdOf(USER_WITH_TWO_SESSIONS, 'second')))).toEqual([
          second.id,
        ]);
      }
    });

    /**
     * Room names travel through the adapter's Redis stream, so a room named by
     * the token would hand a live credential to whatever reads it (#1533).
     */
    it('never names a room by the session token (#1533)', async () => {
      const socket = await connected(socketAs(USER_WITH_TWO_SESSIONS, 'marked'));
      const [joined] = await app.get(MarkedGateway).namespace.in(String(socket.id)).fetchSockets();
      const rooms = [...joined.rooms];

      expect(rooms.sort()).toEqual(
        [socket.id, userRoom(USER_WITH_TWO_SESSIONS), sessionRoom(sessionIdOf(USER_WITH_TWO_SESSIONS))].sort(),
      );
      expect(rooms.filter((room) => room.includes(tokenOf(USER_WITH_TWO_SESSIONS)))).toEqual([]);
    });
  });

  describe('the namespaces a gateway authenticates', () => {
    /**
     * The periodic session sweep walks this list (#1537). This server
     * registers several authenticated namespaces, and a later test adds one,
     * so it asserts membership, not how long the list is.
     */
    it('lists the namespace once its gateway is initialised (#1537)', () => {
      const { namespace } = app.get(MarkedGateway);

      expect(authenticatedNamespaces()).toContain(namespace);
    });

    it('does not list a namespace whose gateway never authenticates it (#1537)', () => {
      const { namespace } = app.get(MarkedGateway);
      const unauthenticated = namespace.server.of('/unauthenticated');

      expect(authenticatedNamespaces()).not.toContain(unauthenticated);
    });

    it("returns a snapshot that a namespace added later doesn't change (#1537)", () => {
      const gateway = app.get(MarkedGateway);
      const before = authenticatedNamespaces();
      // Nothing ever connects to it, so the middleware it gains here is inert.
      const added = gateway.namespace.server.of('/added-after-snapshot');

      gateway.afterInit(added);

      expect(authenticatedNamespaces()).toContain(added);
      expect(before).not.toContain(added);
    });
  });

  describe('a session that ends (#1535)', () => {
    /** What a socket is told as its session's end closes it, and why it closed. */
    const closedFor = (socket: ClientSocket) =>
      new Promise<{ payloads: WsErrorPayload[]; reason: string }>((resolve) => {
        const payloads: WsErrorPayload[] = [];
        socket.on(WsErrorEvents.AuthError, (payload: WsErrorPayload) => payloads.push(payload));
        socket.once('disconnect', (reason) => resolve({ payloads, reason }));
      });

    /** The refusal `WsSessionGuard` and the sweep close an ended session's socket with. */
    const ended = {
      payloads: [{ statusCode: 401, error: 'Unauthorized', message: 'Session expired or invalid' }],
      reason: 'io server disconnect',
    };

    const namespaceOf = (name: string): Namespace => app.get(MarkedGateway).namespace.server.of(name);

    /** Calls `namespace`'s listener for another api process's message, as the adapter does. */
    const fromPeer = (namespace: Namespace, payload: unknown): void => {
      for (const listener of namespace.listeners(SESSION_ENDED_EVENT)) {
        listener(payload);
      }
    };

    /**
     * The spies a test sets, restored after it: the suite's own `afterEach`
     * only clears mocks, and restoring all would drop the suite's spies too.
     */
    const spies: jest.SpyInstance[] = [];
    const spy = <T extends jest.SpyInstance>(instance: T): T => {
      spies.push(instance);
      return instance;
    };

    // The in-memory adapter has no peers to tell, and says so on the console.
    beforeEach(() => spy(jest.spyOn(console, 'warn').mockImplementation(() => undefined)));

    afterEach(() => {
      for (const instance of spies.splice(0)) {
        instance.mockRestore();
      }
    });

    it("closes the session's sockets on every namespace, and leaves the user's other session open", async () => {
      const user = 'user-ending-one-session';
      const [onMarked, onSearch, other] = await Promise.all([
        connected(socketAs(user, 'marked')),
        connected(socketAs(user, 'games/search')),
        connected(socketAs(user, 'marked', { session: 'second' })),
      ]);
      const closing = [closedFor(onMarked), closedFor(onSearch)];
      const otherClosed = jest.fn();
      other.on('disconnect', otherClosed);
      other.on(WsErrorEvents.AuthError, otherClosed);

      endSessionOnEveryNamespace({ kind: 'session', sessionId: sessionIdOf(user), userId: user });

      expect(await Promise.all(closing)).toEqual([ended, ended]);
      // Long past the pause a refusal waits out before it disconnects.
      await delay(300);
      expect(otherClosed).not.toHaveBeenCalled();
      expect(other.connected).toBe(true);
    });

    // better-auth revokes the sessions created before the revoked-before time,
    // so a session signed in at that very moment lives on.
    it("closes, for a user-wide end, the sockets of the user's sessions created before it, and no later one", async () => {
      const user = 'user-ending-everywhere';
      auth.createdAt.set(sessionIdOf(user), SESSION_CREATED_AT);
      auth.createdAt.set(sessionIdOf(user, 'fresh'), SESSION_CREATED_AT + 1_000);
      const [older, fresh] = await Promise.all([
        connected(socketAs(user, 'games/search')),
        connected(socketAs(user, 'games/search', { session: 'fresh' })),
      ]);
      const closing = closedFor(older);
      const freshClosed = jest.fn();
      fresh.on('disconnect', freshClosed);

      endSessionOnEveryNamespace({ kind: 'user', revokedBefore: SESSION_CREATED_AT + 1_000, userId: user });

      expect(await closing).toEqual(ended);
      await delay(300);
      expect(freshClosed).not.toHaveBeenCalled();
      expect(fresh.connected).toBe(true);
    });

    // socket.io joins a connection's rooms in the middleware, and adds it to
    // the namespace's sockets a tick after accepting it. A session that ends
    // in between finds the socket in its room alone, and refuses it as it
    // connects.
    it('closes a socket whose session ends after it joined its rooms and before it was accepted', async () => {
      const user = 'user-ending-while-connecting';
      const logged = spy(jest.spyOn(Logger.prototype, 'log'));
      const join = ServerSocket.prototype.join;
      let socketId: string | undefined;
      spy(
        jest.spyOn(ServerSocket.prototype, 'join').mockImplementation(function (this: ServerSocket, rooms) {
          const joined = join.call(this, rooms);
          // The handshake's join, of the user's and the session's rooms. socket.io joins the socket's own room
          // as it accepts it, by then a connected socket, which would let an end there pass without the window.
          if (this.data.userId === user && Array.isArray(rooms)) {
            socketId = this.id;
            endSessionOnEveryNamespace({ kind: 'session', sessionId: sessionIdOf(user), userId: user });
          }

          return joined;
        }),
      );
      const socket = socketAs(user, 'marked');
      const closing = closedFor(socket);

      socket.connect();

      expect(await closing).toEqual(ended);
      expect(socketId).toBeDefined();
      expect(logged).not.toHaveBeenCalledWith(expect.stringContaining(`WS connected: socketId=${socketId} `));
    });

    // The handshake reads the session, resolves the locale, and only then
    // joins the rooms, so a session that ends in between finds the socket in
    // no room. The namespace's record of recent endings refuses it as it
    // connects.
    it('closes a socket whose session ends after its handshake read the session and before it joined its rooms', async () => {
      const user = 'user-ending-before-join';
      const logged = spy(jest.spyOn(Logger.prototype, 'log'));
      let releaseLocale: () => void = () => undefined;
      let localeStarted: () => void = () => undefined;
      const resolving = new Promise<void>((resolve) => (localeStarted = resolve));
      const held = new Promise<void>((resolve) => (releaseLocale = resolve));
      resolveLocale.mockImplementationOnce(async () => {
        localeStarted();
        await held;
        return FALLBACK_LOCALE;
      });
      const socket = socketAs(user, 'marked');
      const closing = closedFor(socket);
      const accepted = new Promise<string | undefined>((resolve) => socket.once('connect', () => resolve(socket.id)));

      socket.connect();
      await resolving;
      expect(auth.lookups).toHaveLength(1);
      endSessionOnEveryNamespace({ kind: 'session', sessionId: sessionIdOf(user), userId: user });
      releaseLocale();

      const socketId = await accepted;
      expect(await closing).toEqual(ended);
      expect(logged).not.toHaveBeenCalledWith(expect.stringContaining(`WS connected: socketId=${socketId} `));
    });

    // A locale lookup has no deadline of its own, so a handshake can outlast
    // the time an end is remembered for. The end is kept until it finishes.
    it('closes a socket whose handshake read the session before it ended and ran longer than an end is remembered', async () => {
      const user = 'user-ending-before-a-slow-join';
      const logged = spy(jest.spyOn(Logger.prototype, 'log'));
      // The record's timers are captured rather than waited out, so the test can let their time pass at once.
      const forgets: (() => void)[] = [];
      const schedule = global.setTimeout;
      spy(
        jest.spyOn(global, 'setTimeout').mockImplementation(((callback: () => void, ms?: number) => {
          if (ms === CONNECTING_REFUSAL_TTL_MS) {
            forgets.push(callback);
            return schedule(() => undefined, 2 ** 31 - 1).unref();
          }

          return schedule(callback, ms);
        }) as typeof setTimeout),
      );
      let releaseLocale: () => void = () => undefined;
      let localeStarted: () => void = () => undefined;
      const resolving = new Promise<void>((resolve) => (localeStarted = resolve));
      const held = new Promise<void>((resolve) => (releaseLocale = resolve));
      resolveLocale.mockImplementationOnce(async () => {
        localeStarted();
        await held;
        return FALLBACK_LOCALE;
      });
      const socket = socketAs(user, 'marked');
      const closing = closedFor(socket);
      const accepted = new Promise<string | undefined>((resolve) => socket.once('connect', () => resolve(socket.id)));

      socket.connect();
      await resolving;
      endSessionOnEveryNamespace({ kind: 'session', sessionId: sessionIdOf(user), userId: user });
      // One end on each namespace, whose time passes twice while the handshake runs.
      expect(forgets).not.toHaveLength(0);
      forgets.splice(0).forEach((forget) => forget());
      forgets.splice(0).forEach((forget) => forget());
      releaseLocale();

      const socketId = await accepted;
      expect(await closing).toEqual(ended);
      expect(logged).not.toHaveBeenCalledWith(expect.stringContaining(`WS connected: socketId=${socketId} `));
    });

    it("tells a socket once, though its session's end reaches it twice, and does nothing once it is closed", async () => {
      const user = 'user-ending-twice';
      const socket = await connected(socketAs(user, 'marked'));
      const closing = closedFor(socket);
      const ending = { kind: 'session', sessionId: sessionIdOf(user), userId: user } as const;

      // Signed out, then reached again by the sweep or the expiry timer before it closed.
      endSessionOnEveryNamespace(ending);
      endSessionOnEveryNamespace(ending);

      expect(await closing).toEqual(ended);
      expect(() => endSessionOnEveryNamespace(ending)).not.toThrow();
    });

    it.each([
      [
        'throws',
        () => {
          throw new Error('this adapter does not support the serverSideEmit() functionality');
        },
        undefined,
      ],
      [
        'rejects',
        () => Promise.reject(new Error('connect ECONNREFUSED redis:6379')),
        'Could not tell the other api processes that a session ended on /marked; the live sweep closes their sockets: connect ECONNREFUSED redis:6379',
      ],
    ])('closes the sockets on this process when telling the other api processes %s', async (how, relay, warning) => {
      // One user per case: each process remembers an end for a moment, and would refuse the next case's sockets.
      const user = `user-ending-unrelayed-${how}`;
      const warned = spy(jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));
      for (const name of ['/marked', '/games/search']) {
        spy(jest.spyOn(namespaceOf(name).adapter, 'serverSideEmit').mockImplementation(relay as () => void));
      }

      const sockets = await Promise.all([
        connected(socketAs(user, 'marked')),
        connected(socketAs(user, 'games/search')),
      ]);
      const closing = sockets.map(closedFor);

      expect(() =>
        endSessionOnEveryNamespace({ kind: 'session', sessionId: sessionIdOf(user), userId: user }),
      ).not.toThrow();

      expect(await Promise.all(closing)).toEqual([ended, ended]);
      // A rejection is caught and named, never left unhandled.
      if (warning) {
        expect(warned).toHaveBeenCalledWith(warning);
      }
    });

    it('tells the other api processes, on every namespace, by ids alone', () => {
      const relayed = ['/marked', '/games/search'].map((name) =>
        spy(jest.spyOn(namespaceOf(name).adapter, 'serverSideEmit').mockImplementation(() => undefined)),
      );
      const ending = { kind: 'session', sessionId: 'sid-nobody', userId: 'nobody' } as const;

      endSessionOnEveryNamespace(ending);

      for (const relay of relayed) {
        expect(relay).toHaveBeenCalledWith([SESSION_ENDED_EVENT, ending]);
      }
    });

    it("closes this process's sockets of a session another api process saw end, on that namespace", async () => {
      const user = 'user-ending-on-a-peer';
      const relayed = spy(jest.spyOn(namespaceOf('/marked').adapter, 'serverSideEmit'));
      const socket = await connected(socketAs(user, 'marked'));
      const closing = closedFor(socket);

      fromPeer(namespaceOf('/marked'), { kind: 'session', sessionId: sessionIdOf(user), userId: user });

      expect(await closing).toEqual(ended);
      // Each api process tells the others what it saw itself, so a peer's message goes no further.
      expect(relayed).not.toHaveBeenCalled();
    });

    it("drops a peer's message it cannot read, and logs one line", async () => {
      const user = 'user-ending-malformed';
      const warned = spy(jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));
      const socket = await connected(socketAs(user, 'marked'));

      fromPeer(namespaceOf('/marked'), { kind: 'session', userId: user });

      await delay(300);
      expect(socket.connected).toBe(true);
      expect(warned).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(`^Dropped a ${SESSION_ENDED_EVENT} message on /marked that fails its schema: `),
        ),
      );
    });
  });

  describe('a session that expires (#1535)', () => {
    /** What a socket is told as its session's end closes it, and why it closed. */
    const closedFor = (socket: ClientSocket) =>
      new Promise<{ payloads: WsErrorPayload[]; reason: string }>((resolve) => {
        const payloads: WsErrorPayload[] = [];
        socket.on(WsErrorEvents.AuthError, (payload: WsErrorPayload) => payloads.push(payload));
        socket.once('disconnect', (reason) => resolve({ payloads, reason }));
      });

    const ended = {
      payloads: [{ statusCode: 401, error: 'Unauthorized', message: 'Session expired or invalid' }],
      reason: 'io server disconnect',
    };

    /** How soon a test's session expires: long enough to connect, short enough to wait out. */
    const SOON_MS = 300;

    /** The lookups made since the handshake's, which each test's socket made first. */
    const lookupsSinceHandshake = () => auth.lookupOptions.slice(1);

    /** The server's socket for a client's, on `namespace`. */
    const serverSocketOf = (client: ClientSocket, namespace = '/marked') =>
      app.get(MarkedGateway).namespace.server.of(namespace).sockets.get(String(client.id));

    const spies: jest.SpyInstance[] = [];
    const spy = <T extends jest.SpyInstance>(instance: T): T => {
      spies.push(instance);
      return instance;
    };

    afterEach(() => {
      for (const instance of spies.splice(0)) {
        instance.mockRestore();
      }
    });

    it('reads the session again once it expires, and closes the socket when it has ended', async () => {
      const user = 'user-expiring';
      auth.expiresAt.set(sessionIdOf(user), [Date.now() + SOON_MS]);
      const socket = await connected(socketAs(user, 'marked'));
      const closing = closedFor(socket);
      endedSessions.add(user);

      expect(await closing).toEqual(ended);
      // From the session store, never a cookie's cached copy, and without extending the session.
      expect(lookupsSinceHandshake()).toEqual([{ disableCookieCache: true, disableRefresh: true }]);
    });

    it('closes the socket when the session it reads again has not been extended', async () => {
      const user = 'user-expiring-unextended';
      auth.expiresAt.set(sessionIdOf(user), [Date.now() + SOON_MS]);
      const socket = await connected(socketAs(user, 'marked'));

      expect(await closedFor(socket)).toEqual(ended);
    });

    /** An expiry far enough out that no timer fires on its own while a test runs; each test fires it. */
    const HOUR_MS = 60 * 60_000;

    /** Resolves once `predicate` holds, polling, or fails the test after two seconds. */
    const until = async (predicate: () => boolean, what: string): Promise<void> => {
      for (let waited = 0; !predicate(); waited += 10) {
        if (waited >= 2_000) {
          throw new Error(`Timed out waiting until ${what}`);
        }

        await delay(10);
      }
    };

    /**
     * Spies on `setTimeout`, so a test finds the expiry timer its socket armed,
     * by its delay, and fires it at once rather than waiting it out.
     */
    const watchTimers = () => {
      const scheduled = spy(jest.spyOn(global, 'setTimeout'));

      /**
       * The timers armed for an expiry `inMs` from when the test set it: within
       * the minute before, which socket.io's own timers never are.
       */
      return (inMs: number) =>
        scheduled.mock.calls.flatMap(([callback, ms], index) =>
          ms !== undefined && ms > inMs - 60_000 && ms <= inMs
            ? [{ fire: callback as () => void, timer: scheduled.mock.results[index]?.value as NodeJS.Timeout }]
            : [],
        );
    };

    it('keeps a socket whose session was extended, and closes it once the extended session ends', async () => {
      const user = 'user-extended';
      const armed = watchTimers();
      // The handshake reads the first expiry, and every later read the extended one.
      auth.expiresAt.set(sessionIdOf(user), [Date.now() + HOUR_MS, Date.now() + 2 * HOUR_MS]);
      const socket = await connected(socketAs(user, 'marked'));
      const server = serverSocketOf(socket);
      const listeners = server?.listenerCount('disconnect');
      const closed = jest.fn();
      socket.on('disconnect', closed);
      const [first] = armed(HOUR_MS);

      first.fire();
      await until(() => armed(2 * HOUR_MS).length === 1, 'the timer is armed for the extended expiry');

      expect(lookupsSinceHandshake()).toHaveLength(1);
      expect(closed).not.toHaveBeenCalled();
      // Armed again with one listener to clear it, not one more per extension.
      expect(server?.listenerCount('disconnect')).toBe(listeners);

      const [extended] = armed(2 * HOUR_MS);
      const closing = closedFor(socket);
      endedSessions.add(user);
      extended.fire();

      expect(await closing).toEqual(ended);
      expect(lookupsSinceHandshake()).toHaveLength(2);
    });

    it('clears the timer of a socket that closed before its session expired, and reads nothing for it', async () => {
      const user = 'user-gone-before-expiry';
      const armed = watchTimers();
      const cleared = spy(jest.spyOn(global, 'clearTimeout'));
      auth.expiresAt.set(sessionIdOf(user), [Date.now() + HOUR_MS]);
      const socket = await connected(socketAs(user, 'marked'));
      const [expiry] = armed(HOUR_MS);
      const server = serverSocketOf(socket);

      socket.disconnect();
      await until(() => server?.connected === false, 'the server sees the socket close');

      expect(cleared).toHaveBeenCalledWith(expiry.timer);
      // Had it fired after all, it would still read nothing for a closed socket.
      expiry.fire();
      await delay(50);
      expect(lookupsSinceHandshake()).toEqual([]);
    });

    // Its one disconnect listener has already run, so a timer armed then would
    // hold the closed socket until the extended session expired.
    it('arms no new timer for a socket that closed while its session was read again', async () => {
      const user = 'user-gone-during-reread';
      const armed = watchTimers();
      auth.expiresAt.set(sessionIdOf(user), [Date.now() + HOUR_MS, Date.now() + 3 * HOUR_MS]);
      const socket = await connected(socketAs(user, 'marked'));
      const [expiry] = armed(HOUR_MS);
      const server = serverSocketOf(socket);
      const release = auth.hold();

      expiry.fire();
      await auth.lookupStarted;
      socket.disconnect();
      await until(() => server?.connected === false, 'the server sees the socket close');
      release();
      await delay(50);

      expect(lookupsSinceHandshake()).toHaveLength(1);
      expect(armed(3 * HOUR_MS)).toEqual([]);
    });

    it('keeps the socket open, for the live sweep, when its session cannot be read again', async () => {
      const user = 'user-expiring-unreadable';
      const armed = watchTimers();
      const warned = spy(jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));
      auth.expiresAt.set(sessionIdOf(user), [Date.now() + HOUR_MS]);
      const socket = await connected(socketAs(user, 'marked'));
      auth.failing.add(user);

      armed(HOUR_MS)[0].fire();
      await until(() => warned.mock.calls.length > 0, 'the failed read is logged');
      await delay(200);

      expect(lookupsSinceHandshake()).toHaveLength(1);
      expect(socket.connected).toBe(true);
      expect(warned).toHaveBeenCalledWith(
        expect.stringMatching(/^Could not read the session of a socket whose session expired.*: connect ECONNREFUSED/),
      );
    });

    // A longer delay overflows `setTimeout`, which then fires at once.
    it('waits the longest delay a timer takes for a session that expires later, and reads it again then', async () => {
      const user = 'user-expiring-in-a-month';
      const scheduled = spy(jest.spyOn(global, 'setTimeout'));
      auth.expiresAt.set(sessionIdOf(user), [Date.now() + 30 * 24 * 60 * 60_000]);
      await connected(socketAs(user, 'marked'));
      const longest = () => scheduled.mock.calls.filter(([, ms]) => ms === MAX_TIMER_DELAY_MS);

      expect(longest()).toHaveLength(1);
      const [[recheck]] = longest();
      recheck();
      await delay(50);

      expect(lookupsSinceHandshake()).toEqual([{ disableCookieCache: true, disableRefresh: true }]);
      expect(longest()).toHaveLength(2);
    });
  });

  describe('a connected socket', () => {
    it("reads with its own user's abilities, never another socket's", async () => {
      const [mine, theirs] = await Promise.all([connected(socketAs(USER_A)), connected(socketAs(USER_B))]);
      const [myFrame, theirFrame] = [searchStart({ query: 'mine' }), searchStart({ query: 'theirs' })];
      const outcomes = [searchOutcome(mine, myFrame.correlationId), searchOutcome(theirs, theirFrame.correlationId)];

      mine.emit(SearchEvents.SearchStart, myFrame);
      theirs.emit(SearchEvents.SearchStart, theirFrame);
      await Promise.all(outcomes);

      const scopeByQuery = new Map(queryLocalGames.mock.calls.map(([query, scope]) => [query, scope]));
      expect(scopeByQuery).toEqual(
        new Map([
          ['mine', scopeOf(USER_A)],
          ['theirs', scopeOf(USER_B)],
        ]),
      );

      // PoliciesGuard read the abilities an explicit resolution gives the same actor.
      const rulesByActor = new Map(policiesGuardSaw.map(({ actor, abilityRules }) => [actor, abilityRules]));
      expect(rulesByActor).toEqual(
        new Map([
          [userActor(USER_A), await resolvedAbilityRules(USER_A)],
          [userActor(USER_B), await resolvedAbilityRules(USER_B)],
        ]),
      );
    });

    // The search DTO resolves the local page size and the service keeps no
    // fallback, so this holds only while the handler's pipe turns the frame
    // into that DTO (#403).
    it("sizes a frame that names no limit at the search DTO's page size", async () => {
      const socket = await connected(socketAs(USER_A));
      const frame = searchStart();
      const outcome = searchOutcome(socket, frame.correlationId);

      socket.emit(SearchEvents.SearchStart, frame);

      expect(await outcome).toEqual({ errors: [] });
      expect(queryLocalGames).toHaveBeenCalledWith(frame.query, scopeOf(USER_A), 20, 0, expect.anything());
    });

    // #564. The pipe let a null offset through and wrote it over the DTO's
    // default, so the local query asked Prisma for `skip: null` and the client
    // was sent a failed local search. A null offset now reads the first page,
    // as a null limit reads the default page size, and the gateways are sent
    // the offset the local query used.
    it('reads a frame whose offset is null from the first page, locally and through the gateways', async () => {
      const socket = await connected(socketAs(USER_A));
      const frame = searchStart({ offset: null, includeExternal: true, gatewayIds: ['bgg-gw-1'] });
      const outcome = searchOutcome(socket, frame.correlationId);

      socket.emit(SearchEvents.SearchStart, frame);

      expect(await outcome).toEqual({ errors: [] });
      expect(queryLocalGames).toHaveBeenCalledWith(frame.query, scopeOf(USER_A), 20, 0, expect.anything());
      expect(searchGames).toHaveBeenCalledWith(expect.objectContaining({ offset: 0 }));
    });

    it('stops reading with a grant revoked while it stays connected, from its next frame', async () => {
      const socket = await connected(socketAs(USER_A));
      const before = searchStart();
      const beforeOutcome = searchOutcome(socket, before.correlationId);
      socket.emit(SearchEvents.SearchStart, before);
      expect(await beforeOutcome).toEqual({ errors: [] });

      revoked.add(USER_A);
      const after = searchStart();
      const refusal = refusalOf(socket, after.correlationId);
      socket.emit(SearchEvents.SearchStart, after);

      expect(await refusal).toMatchObject({ statusCode: 403, correlationId: after.correlationId });
      expect(queryLocalGames).toHaveBeenCalledTimes(1);
    });

    it('is refused a search with 403 when its user may not read games, before the handler runs', async () => {
      const socket = await connected(socketAs(USER_WITHOUT_READ));
      const refused = refusalOf(socket);

      socket.emit(SearchEvents.SearchStart, searchStart());

      // PoliciesGuard refuses with a catalog marker, which reached the client
      // as the bare class name "Forbidden Exception" until the filter
      // translated it (#180, #501).
      expect(await refused).toMatchObject({
        statusCode: 403,
        error: 'Forbidden',
        message: 'You do not have permission to perform this action.',
        pattern: SearchEvents.SearchStart,
      });
      expect(queryLocalGames).not.toHaveBeenCalled();
    });

    it("is answered with a 500 when its user's abilities cannot be resolved, and the handler never runs", async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const socket = await connected(socketAs(USER_WITHOUT_ROLE_GRAPH));
      const refused = refusalOf(socket);
      const frame = searchStart({ includeExternal: true });

      socket.emit(SearchEvents.SearchStart, frame);

      expect(await refused).toEqual({
        statusCode: 500,
        error: 'Internal Server Error',
        message: FAILED,
        pattern: SearchEvents.SearchStart,
        correlationId: frame.correlationId,
      });
      expect(queryLocalGames).not.toHaveBeenCalled();
      expect(searchGames).not.toHaveBeenCalled();

      // The log names what failed, not merely that nothing was primed.
      expect(logged).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(`^Unhandled exception on ${SearchEvents.SearchStart}: socketId=.+: role graph unavailable$`),
        ),
        expect.stringMatching(/^Error: role graph unavailable\n\s+at /),
      );
      logged.mockRestore();
    });

    it('is told its session has ended before any of its abilities are looked up', async () => {
      // This user's abilities cannot be resolved either, so a lookup made
      // first would answer the frame with a 500 and leave the socket open.
      const socket = await connected(socketAs(USER_WITHOUT_ROLE_GRAPH));
      endedSessions.add(USER_WITHOUT_ROLE_GRAPH);
      const told = new Promise<WsErrorPayload>((resolve, reject) => {
        socket.once(WsErrorEvents.AuthError, resolve);
        socket.once(WsErrorEvents.Exception, (payload: WsErrorPayload) =>
          reject(new Error(`Refused as a live session: ${JSON.stringify(payload)}`)),
        );
      });

      socket.emit(SearchEvents.SearchStart, searchStart());

      // The copy the handshake gives the same session, not a bare
      // "Unauthorized" (#511).
      expect(await told).toMatchObject({
        statusCode: 401,
        message: 'Session expired or invalid',
        pattern: SearchEvents.SearchStart,
      });
      expect(getUserRoleGraph).not.toHaveBeenCalled();
    });

    it('resolves no abilities for a frame no handler listens for', async () => {
      const socket = await connected(socketAs(USER_A));
      const frame = searchStart();
      const answered = searchOutcome(socket, frame.correlationId);

      socket.emit('made:up', { anything: true });
      socket.emit(SearchEvents.SearchStart, frame);

      // The unknown frame arrives first, so had it been primed, its lookup
      // would have begun before the search's.
      await answered;
      expect(getUserRoleGraph).toHaveBeenCalledTimes(1);
    });
  });

  describe('the session each frame is checked against', () => {
    /** Another user's session, on the handshake headers beside the token. */
    const theirSession = { authorization: `Bearer token-${USER_B}`, cookie: `bge_auth_.session_token=token-${USER_B}` };

    it("is its connection's, whatever session its handshake headers name", async () => {
      const socket = await connected(socketAs(USER_A, 'games/search', { headers: theirSession }));
      endedSessions.add(USER_B);
      const frame = searchStart();
      const outcome = searchOutcome(socket, frame.correlationId);

      socket.emit(SearchEvents.SearchStart, frame);

      expect(await outcome).toEqual({ errors: [] });
      expect(policiesGuardSaw.map(({ actor }) => actor)).toEqual([userActor(USER_A)]);
      expect(queryLocalGames.mock.calls.map(([, scope]) => scope)).toEqual([scopeOf(USER_A)]);
      // The connection's lookup and the frame's each saw the token alone.
      expect(auth.lookups).toEqual([
        { authorization: `Bearer token-${USER_A}` },
        { authorization: `Bearer token-${USER_A}` },
      ]);
    });

    it('refuses a frame once its own session ends, though its handshake headers name a live one', async () => {
      const socket = await connected(socketAs(USER_A, 'games/search', { headers: theirSession }));
      endedSessions.add(USER_A);
      const told = new Promise<WsErrorPayload>((resolve) => socket.once(WsErrorEvents.AuthError, resolve));

      socket.emit(SearchEvents.SearchStart, searchStart());

      expect(await told).toMatchObject({ statusCode: 401, message: 'Session expired or invalid' });
      expect(queryLocalGames).not.toHaveBeenCalled();
    });
  });

  describe('a socket over its frame limit', () => {
    /** Sends `count` searches one after another, each of which must be served. */
    const searchesServed = async (socket: ClientSocket, count: number) => {
      for (let sent = 0; sent < count; sent++) {
        const frame = searchStart();
        const outcome = searchOutcome(socket, frame.correlationId);
        socket.emit(SearchEvents.SearchStart, frame);
        expect(await outcome).toEqual({ errors: [] });
      }
    };

    /** Sends one search more, and resolves with its refusal. */
    const overTheLimit = async (socket: ClientSocket) => {
      const frame = searchStart();
      const refusal = refusalOf(socket, frame.correlationId);
      socket.emit(SearchEvents.SearchStart, frame);

      return { frame, refusal: await refusal };
    };

    it('is refused the frame over the limit with a 429 on `exception`, and stays connected', async () => {
      const socket = await connected(socketAs(USER_A));
      const closed = jest.fn();
      socket.on('disconnect', closed);
      await searchesServed(socket, FRAME_LIMIT);

      const { frame, refusal } = await overTheLimit(socket);

      expect(refusal).toMatchObject({
        statusCode: 429,
        error: 'Too Many Requests',
        code: 'RATE_LIMITED',
        message: 'Too many requests in a short time. Wait a moment, then try again',
        pattern: SearchEvents.SearchStart,
        correlationId: frame.correlationId,
      });
      // Long past the pause a 401 waits out before it disconnects.
      await delay(300);
      expect(closed).not.toHaveBeenCalled();
      expect(socket.connected).toBe(true);
    });

    it("leaves another user's frames alone", async () => {
      const [flooding, other] = await Promise.all([connected(socketAs(USER_A)), connected(socketAs(USER_B))]);
      await searchesServed(flooding, FRAME_LIMIT);
      expect((await overTheLimit(flooding)).refusal).toMatchObject({ statusCode: 429 });

      await searchesServed(other, 1);
    });

    it('refuses the frame before its session or its abilities are looked up', async () => {
      const socket = await connected(socketAs(USER_A));
      await searchesServed(socket, FRAME_LIMIT);

      expect((await overTheLimit(socket)).refusal).toMatchObject({ statusCode: 429 });

      // The connection's lookup, and one for each frame served.
      expect(auth.lookups).toHaveLength(1 + FRAME_LIMIT);
      expect(sessionGuardSaw).toHaveLength(FRAME_LIMIT);
      expect(getUserRoleGraph).toHaveBeenCalledTimes(FRAME_LIMIT);
    });
  });

  // socket.io-client sends one attachment per Buffer it finds, so the packets
  // are written on the engine: one binary event whose every placeholder names
  // the same attachment. The server puts that Buffer in each place, and
  // serializing the arguments then aborts the process, this one included
  // (#608).
  describe('a packet no handler listens for', () => {
    it('answers after a binary event names one attachment many times, under a name with no handler (#608)', async () => {
      const references = 600;
      const attachmentBytes = 900_000;
      const debug = jest.spyOn(Logger.prototype, 'debug');
      const socket = await connected(socketAs(USER_A, 'marked'));
      const server = app.get(MarkedGateway).namespace.sockets.get(socket.id as string) as ServerSocket;
      // Added after the gateway's own listener, so it is called once that one returns.
      const received = new Promise<[string, Buffer[]]>((resolve) =>
        server.onAny((event: string, names: Buffer[]) => resolve([event, names])),
      );
      const placeholders = new Array(references).fill('{"_placeholder":true,"num":0}').join(',');

      socket.io.engine.send(`51-/marked,["nobody",[${placeholders}]]`);
      socket.io.engine.send(Buffer.alloc(attachmentBytes));
      const [event, names] = await received;

      // Compared as numbers: a failure would otherwise print every attachment.
      expect(event).toBe('nobody');
      expect(names.length).toBe(references);
      expect(names.every((name) => name.length === attachmentBytes)).toBe(true);
      expect(debug).toHaveBeenCalledWith('WebSocket packet: event=nobody');

      const answered = new Promise((resolve) => socket.once('marked', resolve));
      socket.emit('mark', { query: 'still here' });
      await expect(answered).resolves.toEqual({ query: 'still here' });
      debug.mockRestore();
    });
  });

  describe('a refused connection', () => {
    it('is told on `connect_error` with a 500 when its session cannot be looked up', async () => {
      const socket = io(`${baseUrl}/games/search`, {
        forceNew: true,
        reconnection: false,
        transports: ['websocket'],
        auth: { token: OUTAGE_TOKEN },
      });
      sockets.push(socket);

      const error = await new Promise<Error & { data?: unknown }>((resolve, reject) => {
        socket.once('connect_error', resolve);
        socket.once('connect', () => reject(new Error('The connection was accepted')));
      });

      expect(error.message).toBe(FAILED);
      expect(error.data).toEqual({ statusCode: 500, error: 'Internal Server Error', message: FAILED });
      expect(socket.active).toBe(false);
    });
  });

  // Only `en` ships, so text renders in English whatever the locale. That the
  // handshake's locale reaches each translation is shown by the locale
  // `translate` is asked for.
  describe('the copy a client reads', () => {
    it("renders a validator's catalog marker as its text, not as the marker", async () => {
      const socket = await connected(socketAs(USER_A, 'marked'));
      const refused = refusalOf(socket);

      socket.emit('mark', { query: 42 });

      expect(await refused).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: ['query must be a string'],
        pattern: 'mark',
      });
    });

    // nestjs-i18n's interceptor opens a translation context on a socket's first
    // frame only, and keeps its locale on the socket for the rest. A gateway
    // pipe that translated whenever a context was open would answer a copy
    // failure on the first frame with a 500, and on the next with the filter's
    // 400 (#180, #1260). The filter translates every frame.
    it("answers a socket's later frames as it answers its first, even when their copy cannot render", async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const render = i18n.translate.bind(i18n);
      const translate = jest.spyOn(i18n, 'translate').mockImplementation((key, options) => {
        if (key === 'validation.isString') {
          throw new Error('cannot switch from implicit to explicit numbering');
        }

        return render(key, options);
      });
      const socket = await connected(socketAs(USER_A, 'marked'));
      const answers: WsErrorPayload[] = [];

      for (let frame = 0; frame < 2; frame++) {
        const refused = refusalOf(socket);
        socket.emit('mark', { query: 42 });
        answers.push(await refused);
      }

      const refusal = { statusCode: 400, error: 'Bad Request', message: 'Bad Request', pattern: 'mark' };
      expect(answers).toEqual([refusal, refusal]);
      translate.mockRestore();
      logged.mockRestore();
    });

    // class-validator's own default reads the same, so the copy alone cannot
    // show the catalog rendered it. The lookup does.
    it("renders the search DTO's own catalog marker, before the handler runs", async () => {
      const translate = jest.spyOn(i18n, 'translate');
      const socket = await connected(socketAs(USER_A));
      const refused = refusalOf(socket);

      socket.emit(SearchEvents.SearchStart, searchStart({ correlationId: 'not-a-uuid' }));

      expect(await refused).toEqual({
        statusCode: 400,
        error: 'Bad Request',
        message: ['correlationId must be a UUID'],
        pattern: SearchEvents.SearchStart,
        correlationId: 'not-a-uuid',
      });
      expect(translate).toHaveBeenCalledWith('validation.isUUID', expect.objectContaining({ lang: FALLBACK_LOCALE }));
      expect(queryLocalGames).not.toHaveBeenCalled();
      translate.mockRestore();
    });

    it("translates a frame's copy in the locale its handshake resolved, from its user and Accept-Language", async () => {
      const translate = jest.spyOn(i18n, 'translate');
      const socket = await connected(socketAs(USER_A, 'marked', { acceptLanguage: 'fr-CA,fr;q=0.9' }));
      const refused = refusalOf(socket);

      socket.emit('mark', { query: 42 });
      await refused;

      expect(resolveLocale).toHaveBeenCalledWith({ userId: USER_A, acceptLanguage: 'fr-CA,fr;q=0.9' });
      expect(translate).toHaveBeenCalledWith('validation.isString', expect.objectContaining({ lang: 'fr' }));
      translate.mockRestore();
    });

    it("tells a refused connection why in its handshake's Accept-Language", async () => {
      const translate = jest.spyOn(i18n, 'translate');
      const socket = io(`${baseUrl}/games/search`, {
        forceNew: true,
        reconnection: false,
        transports: ['websocket'],
        extraHeaders: { 'accept-language': 'fr' },
      });
      sockets.push(socket);

      const error = await new Promise<Error & { data?: unknown }>((resolve, reject) => {
        socket.once('connect_error', resolve);
        socket.once('connect', () => reject(new Error('The connection was accepted')));
      });

      expect(error.message).toBe('No token provided');
      expect(error.data).toEqual({ statusCode: 401, error: 'Unauthorized', message: 'No token provided' });
      expect(translate).toHaveBeenCalledWith('errors.auth.no_token', expect.objectContaining({ lang: 'fr' }));
      translate.mockRestore();
    });
  });

  describe('a gateway whose afterInit skips the base class', () => {
    it('closes each connection, which was never authenticated, and logs why', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const socket = socketAs(USER_A, 'unauthenticated');
      const closed = new Promise<string>((resolve) => socket.once('disconnect', resolve));

      socket.connect();

      expect(await closed).toBe('io server disconnect');
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('never authenticated'));
      logged.mockRestore();
    });

    it('closes only that socket, not another namespace on the same connection (#1537)', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const manager = new Manager(baseUrl, { autoConnect: false, reconnection: false, transports: ['websocket'] });
      const search = manager.socket('/games/search', { auth: { token: tokenOf(USER_A) } });
      const unauthenticated = manager.socket('/unauthenticated', { auth: { token: tokenOf(USER_A) } });
      sockets.push(search, unauthenticated);
      await connected(search);
      const closed = new Promise<string>((resolve) => unauthenticated.once('disconnect', resolve));

      unauthenticated.connect();

      expect(await closed).toBe('io server disconnect');
      // The connection under both is still open, and the search socket on it still served.
      const answered = new Promise<unknown>((resolve) => search.once(WsErrorEvents.Exception, resolve));
      search.emit('search:start', { correlationId: 'not-a-search' });
      await answered;
      expect(search.connected).toBe(true);
      logged.mockRestore();
    });

    it('refuses every frame with a 500 when handleConnection skips it too, and logs why', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const socket = await connected(socketAs(USER_A, 'unscoped'));
      const refused = refusalOf(socket);

      socket.emit('ping', {});

      expect(await refused).toMatchObject({ statusCode: 500, pattern: 'ping' });
      expect(unscopedHandlerRan).toBe(false);
      expect(logged).toHaveBeenCalledWith(
        expect.stringMatching(/^Unhandled exception on ping: socketId=.+: WebSocket frame is not running as an actor$/),
        expect.stringMatching(/^Error: WebSocket frame is not running as an actor\n\s+at /),
      );
      logged.mockRestore();
    });
  });
});
