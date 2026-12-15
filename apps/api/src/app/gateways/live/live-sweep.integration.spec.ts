import { AuditContextModule } from '@bge/actor-context';
import { ActorContextTransportModule } from '@bge/actor-context-transport';
import { AuthModule } from '@bge/auth';
import { I18nConfigModule } from '@bge/i18n';
import { LiveEvents, liveTopicRoom } from '@bge/live';
import { PermissionsService } from '@bge/permissions';
import { WsErrorEvents } from '@bge/shared';
import { Logger, Module } from '@nestjs/common';
import { ScheduleModule, SchedulerRegistry } from '@nestjs/schedule';
import { WebSocketGateway, WebSocketServer } from '@nestjs/websockets';
import type { IncomingHttpHeaders } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import type { Namespace } from 'socket.io';
import type { Socket as ClientSocket } from 'socket.io-client';
import { Manager } from 'socket.io-client';
import { AuthenticatedGateway } from '../base/authenticated.gateway';
import { WsFrameScope } from '../base/ws-frame-scope';
import { WsTranslator } from '../base/ws-translator';
import { LiveRecheck } from './live-recheck.service';
import { LIVE_SWEEP_LOOKUP_DEADLINE_MS, LIVE_SWEEP_SESSION_CONCURRENCY, LiveSweep } from './live-sweep.service';
import type { Frame, LiveHarness, NoteTopicType, StubAuthService } from './testing/live-harness';
import { noteTopic, sessionIdOf, SHARED, startLiveHarness, tokenOf, until } from './testing/live-harness';

const ALICE = 'alice';
const BOB = 'bob';
const CAROL = 'carol';

const SENTINEL: Frame = { event: 'sentinel', args: [{}] };

/** What a socket whose session has ended is told before it is closed: the 401 `WsSessionGuard` refuses a frame with. */
const SESSION_ENDED: Frame = {
  event: WsErrorEvents.AuthError,
  args: [{ statusCode: 401, error: 'Unauthorized', message: 'Session expired or invalid' }],
};

/**
 * The `games/search` namespace, authenticated as `GameSearchGateway`
 * authenticates it (#1537). The sweep finds a namespace through
 * `AuthenticatedGateway` alone, so a stand-in spares the spec what only the
 * search gateway needs, the DataGateway coordinator and the game search,
 * none of which a sweep touches.
 */
@WebSocketGateway({ namespace: 'games/search' })
class SearchNamespaceGateway extends AuthenticatedGateway {
  protected readonly logger = new Logger(SearchNamespaceGateway.name);

  @WebSocketServer()
  readonly namespace!: Namespace;
}

/** Mounts the stand-in as AppModule mounts `GameSearchGateway`, with the frame scope and translator it needs. */
@Module({
  imports: [ActorContextTransportModule, AuditContextModule, AuthModule, I18nConfigModule],
  providers: [WsFrameScope, WsTranslator, SearchNamespaceGateway],
})
class SearchNamespaceModule {}

/** Session lookups held until `release` is called, then answered as the stub answers them. */
interface HeldLookups {
  /** Lets every held lookup answer, and every later one answer at once. */
  release(): void;

  /** How many lookups have started. */
  started(): number;
}

/**
 * The periodic sweep over a real socket.io server and client (#1537). Some
 * changes announce no domain event, such as a grant that expires or a session
 * that ends with no hook, so every few minutes the sweep checks the session of
 * every socket on every authenticated namespace and re-checks every live
 * subscription.
 */
describe('LiveSweep (over a real socket) (#1537)', () => {
  let harness: LiveHarness;
  let auth: StubAuthService;
  let liveSweep: LiveSweep;
  let note: NoteTopicType;
  let permissions: PermissionsService;
  let recheck: LiveRecheck;
  let searchNamespace: Namespace;

  /** Releases the lookups a test held, so that a test which fails while they are held leaves no sweep running. */
  const releases: (() => void)[] = [];

  beforeAll(async () => {
    // ScheduleModule as AppModule mounts it, so the spec can read the sweep's interval off the registry.
    harness = await startLiveHarness({ imports: [ScheduleModule.forRoot(), SearchNamespaceModule] });
    ({ auth, note } = harness);
    liveSweep = harness.app.get(LiveSweep);
    permissions = harness.app.get(PermissionsService);
    recheck = harness.app.get(LiveRecheck);
    searchNamespace = harness.app.get(SearchNamespaceGateway).namespace;
  });

  afterEach(async () => {
    for (const release of releases.splice(0)) {
      release();
    }

    await harness.reset();
    // Every sweep walks this namespace too, so each test starts once it holds no earlier test's socket.
    await until(() => searchNamespace.sockets.size === 0);
  });

  afterAll(async () => {
    await harness.close();
  });

  const connectedAs = (userId: string): Promise<ClientSocket> => harness.connectedAs(userId);
  const framesOf = (socket: ClientSocket): Frame[] => harness.framesOf(socket);
  const sentinel = (socket: ClientSocket, userId: string): Promise<void> => harness.sentinel(socket, userId);
  const subscribed = (socket: ClientSocket, topic: string) => harness.subscribed(socket, topic);

  /** Connects a client to `games/search` as `userId`, on the same session as their live sockets. */
  const connectedToSearch = (userId: string): Promise<ClientSocket> => harness.connectedAs(userId, 'games/search');

  /** Why each socket was disconnected, in the order they were. */
  const disconnectReasons = (sockets: readonly ClientSocket[]): string[] => {
    const reasons: string[] = [];
    for (const socket of sockets) {
      socket.once('disconnect', (reason: string) => reasons.push(reason));
    }

    return reasons;
  };

  /** Holds every session lookup from now on until `release`, counting those that start. */
  const holdLookups = (): HeldLookups => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    releases.push(() => release());
    const lookUp = auth.getSessionFromHeaders.bind(auth);
    let started = 0;

    jest.spyOn(auth, 'getSessionFromHeaders').mockImplementation(async (headers: IncomingHttpHeaders) => {
      started++;
      await gate;

      return lookUp(headers);
    });

    return { release: () => release(), started: () => started };
  };

  describe('the access half (#1537)', () => {
    it('revokes a subscription whose access was withdrawn with no domain event (#1537)', async () => {
      const [alice, bob] = await Promise.all([connectedAs(ALICE), connectedAs(BOB)]);
      const topic = noteTopic(SHARED, 'n');
      await subscribed(alice, topic);
      await subscribed(bob, topic);
      const [aliceFrames, bobFrames] = [framesOf(alice), framesOf(bob)];
      // No domain event says so: as when a grant expires.
      note.deny.add(`${ALICE}~n`);

      await liveSweep.sweep();
      await Promise.all([sentinel(alice, ALICE), sentinel(bob, BOB)]);

      expect(aliceFrames).toEqual([
        { event: LiveEvents.Revoked, args: [{ topic, code: 'LIVE_TOPIC_NOT_FOUND' }] },
        SENTINEL,
      ]);
      expect(bobFrames).toEqual([SENTINEL]);
      expect(harness.membersOf(topic)).toEqual([bob.id]);
      // Access lost, not the session: the socket stays open.
      expect(alice.connected).toBe(true);
    });

    it("loads each user's fresh ability once per sweep (#1537)", async () => {
      const [first, second] = await Promise.all([connectedAs(ALICE), connectedAs(ALICE)]);
      const [one, two] = [noteTopic(ALICE, 'one'), noteTopic(ALICE, 'two')];
      await subscribed(first, one);
      await subscribed(first, two);
      await subscribed(second, one);
      const checkedBefore = note.subscribers.length;
      const fresh = jest.spyOn(permissions, 'loadUserRoleGraphs');

      await liveSweep.sweep();

      expect(fresh.mock.calls).toEqual([[[ALICE]]]);
      // Every subscription is still checked, each on that one read.
      expect(note.subscribers.length - checkedBefore).toBe(3);
    });

    it('sends topic:unavailable and takes the socket out of the room when a re-check fails (#1537)', async () => {
      // As a re-check after a domain event does (#1534): a type that can't answer fails closed.
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const frames = framesOf(alice);
      note.fail.add('n');

      await liveSweep.sweep();
      await sentinel(alice, ALICE);

      expect(frames).toEqual([
        { event: LiveEvents.Unavailable, args: [{ topic, code: 'LIVE_TOPIC_UNAVAILABLE' }] },
        SENTINEL,
      ]);
      expect(harness.membersOf(topic)).toEqual([]);
      // The live topic failed, not the session: the socket stays open.
      expect(alice.connected).toBe(true);
      expect(errors).toHaveBeenCalledTimes(1);
    });

    it("re-checks no socket on another namespace, whatever rooms it's in (#1537)", async () => {
      const search = await connectedToSearch(ALICE);
      const topic = noteTopic(ALICE, 'n');
      const serverSocket = searchNamespace.sockets.get(String(search.id));
      // Only the live namespace's sockets follow live topics. One elsewhere in a room by that name follows none.
      await serverSocket?.join(liveTopicRoom(topic));
      const rechecked = jest.spyOn(recheck, 'recheckSubscriptions');
      note.deny.add(`${ALICE}~n`);

      await liveSweep.sweep();

      const asked = rechecked.mock.calls.map(([pairs]) =>
        pairs.map(({ client, topic }) => `${client.nsp.name} ${topic}`),
      );
      expect(asked).toEqual([[]]);
      expect(note.subscribers).toEqual([]);
      expect(serverSocket?.rooms.has(liveTopicRoom(topic))).toBe(true);
    });
  });

  describe('the session half (#1537)', () => {
    it('disconnects a socket whose session ended with no hook, on live and on games/search (#1537)', async () => {
      const [live, search, bob] = await Promise.all([connectedAs(ALICE), connectedToSearch(ALICE), connectedAs(BOB)]);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(live, topic);
      const [liveFrames, searchFrames, bobFrames] = [framesOf(live), framesOf(search), framesOf(bob)];
      const reasons = disconnectReasons([live, search]);
      const checkedBefore = note.subscribers.length;
      auth.ended.add(sessionIdOf(ALICE));

      await liveSweep.sweep();
      await until(() => !live.connected && !search.connected);
      await sentinel(bob, BOB);

      expect(liveFrames).toEqual([SESSION_ENDED]);
      expect(searchFrames).toEqual([SESSION_ENDED]);
      expect(reasons).toEqual(['io server disconnect', 'io server disconnect']);
      expect(bobFrames).toEqual([SENTINEL]);
      expect(bob.connected).toBe(true);
      // A socket closed for its session is not re-checked on its live topics as well.
      expect(note.subscribers.length - checkedBefore).toBe(0);
      expect(harness.membersOf(topic)).toEqual([]);
    });

    it('closes only the refused socket, not another namespace on the same connection (#1537)', async () => {
      // One connection carrying two sessions, as after signing in as someone else without a reload.
      const manager = new Manager(harness.baseUrl, {
        autoConnect: false,
        reconnection: false,
        transports: ['websocket'],
      });
      const live = manager.socket('/live', { auth: { token: tokenOf(ALICE) } });
      const search = manager.socket('/games/search', { auth: { token: tokenOf(BOB) } });
      releases.push(() => [live, search].forEach((socket) => socket.disconnect()));
      for (const socket of [live, search]) {
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', resolve);
          socket.once('connect_error', reject);
          socket.connect();
        });
      }

      const searchFrames = framesOf(search);
      auth.ended.add(sessionIdOf(ALICE));

      await liveSweep.sweep();
      await until(() => !live.connected);

      // Bob's socket is still on the server, and the connection under it still carries its frames.
      const serverSearch = searchNamespace.sockets.get(String(search.id));
      expect(serverSearch).toBeDefined();
      const arrived = new Promise<void>((resolve) => search.once('sentinel', () => resolve()));
      serverSearch?.emit('sentinel', {});
      await arrived;
      expect(searchFrames).toEqual([SENTINEL]);
      expect(search.connected).toBe(true);
    });

    it('looks each session up once, in the session store and without refreshing it (#1537)', async () => {
      await Promise.all([connectedAs(ALICE), connectedAs(ALICE), connectedToSearch(ALICE), connectedAs(BOB)]);
      const lookups = jest.spyOn(auth, 'getSessionFromHeaders');

      await liveSweep.sweep();

      // Alice's three sockets, on two namespaces, share one session. A lookup that refreshed it would keep a
      // session alive for as long as a tab stayed open, and one answered from the cookie cache would miss a
      // session ended since the cookie was set.
      const fromTheStore = { disableRefresh: true, disableCookieCache: true };
      expect(lookups.mock.calls).toHaveLength(2);
      expect(lookups.mock.calls).toEqual(
        expect.arrayContaining([
          [{ authorization: `Bearer ${tokenOf(ALICE)}` }, fromTheStore],
          [{ authorization: `Bearer ${tokenOf(BOB)}` }, fromTheStore],
        ]),
      );
    });

    it('keeps a socket whose session lookup failed, and warns once for the sweep (#1537)', async () => {
      const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const [alice, aliceAgain, bob, carol] = await Promise.all([
        connectedAs(ALICE),
        connectedAs(ALICE),
        connectedAs(BOB),
        connectedAs(CAROL),
      ]);
      const frames = framesOf(alice);
      // The store answers for Carol's session alone. Set as each lookup starts: the stub reads it before it awaits.
      const lookUp = auth.getSessionFromHeaders.bind(auth);
      const lookups = jest.spyOn(auth, 'getSessionFromHeaders').mockImplementation((headers: IncomingHttpHeaders) => {
        auth.failing = headers.authorization !== `Bearer ${tokenOf(CAROL)}`;

        return lookUp(headers);
      });

      await liveSweep.sweep();
      await sentinel(alice, ALICE);

      expect(frames).toEqual([SENTINEL]);
      expect([alice, aliceAgain, bob, carol].map(({ connected }) => connected)).toEqual([true, true, true, true]);
      // One line for the sweep, not one per session: in an outage better-auth already logs each failure.
      expect(warnings.mock.calls).toEqual([
        [
          'Live sweep could not look up 2 of 3 sessions; their 3 sockets stay open until the next sweep: errors.auth.session_unavailable',
        ],
      ]);
      // Which sessions, for whoever turns debug on.
      expect(debug.mock.calls).toEqual(
        expect.arrayContaining([
          ['Live sweep could not look up a session: userId=alice sessionId=sid-alice: errors.auth.session_unavailable'],
          ['Live sweep could not look up a session: userId=bob sessionId=sid-bob: errors.auth.session_unavailable'],
        ]),
      );

      // Looked up again on the next sweep, which finds the session has ended since.
      lookups.mockRestore();
      auth.failing = false;
      auth.ended.add(sessionIdOf(ALICE));
      await liveSweep.sweep();
      await until(() => !alice.connected);
      expect(frames).toEqual([SENTINEL, SESSION_ENDED]);
    });

    it('sends nothing to a socket that disconnected while its session was looked up (#1537)', async () => {
      const alice = await connectedAs(ALICE);
      const serverSocket = harness.serverSocketOf(alice);
      const emitted = jest.spyOn(serverSocket, 'emit');
      auth.ended.add(sessionIdOf(ALICE));
      const held = holdLookups();

      const swept = liveSweep.sweep();
      await until(() => held.started() === 1);
      alice.disconnect();
      await until(() => !harness.namespace.sockets.has(serverSocket.id));
      held.release();
      await swept;

      expect(emitted).not.toHaveBeenCalled();
    });

    it(`looks sessions up at most ${LIVE_SWEEP_SESSION_CONCURRENCY} at once (#1537)`, async () => {
      const users = Array.from({ length: LIVE_SWEEP_SESSION_CONCURRENCY + 2 }, (_, index) => `user-${index}`);
      await Promise.all(users.map(connectedAs));
      const held = holdLookups();

      const swept = liveSweep.sweep();
      await until(() => held.started() >= LIVE_SWEEP_SESSION_CONCURRENCY);
      // A moment for any lookup past the limit to start, which none may until a held one answers.
      await delay(20);
      expect(held.started()).toBe(LIVE_SWEEP_SESSION_CONCURRENCY);

      held.release();
      await swept;

      expect(held.started()).toBe(users.length);
    });

    it('closes a socket whose session has ended without waiting for the access half (#1537)', async () => {
      const [alice, bob] = await Promise.all([connectedAs(ALICE), connectedAs(BOB)]);
      await subscribed(bob, noteTopic(BOB, 'n'));
      auth.ended.add(sessionIdOf(ALICE));
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      releases.push(() => release());
      const rechecking = jest.spyOn(recheck, 'recheckSubscriptions').mockImplementation(() => gate);

      const swept = liveSweep.sweep();
      await until(() => rechecking.mock.calls.length === 1);

      // The refusal closes its socket on its own clock, while the re-check of Bob's live topic still runs.
      await until(() => !alice.connected);
      release();
      await swept;
    });

    describe('a session lookup that never answers (#1537)', () => {
      /**
       * Every lookup from now on starts and doesn't answer until `release`, as from a session store that stopped
       * answering. A test that never releases them has them released after it: an unanswered lookup keeps its place
       * in the sweep's limit, which the next test would find taken.
       */
      const stallLookups = (only?: string): HeldLookups => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => (release = resolve));
        releases.push(() => release());
        let started = 0;
        const lookUp = auth.getSessionFromHeaders.bind(auth);
        jest.spyOn(auth, 'getSessionFromHeaders').mockImplementation(async (headers: IncomingHttpHeaders) => {
          if (only !== undefined && headers.authorization !== `Bearer ${tokenOf(only)}`) {
            return lookUp(headers);
          }

          started++;
          await gate;

          return lookUp(headers);
        });

        return { release: () => release(), started: () => started };
      };

      afterEach(() => {
        jest.useRealTimers();
      });

      /** Fakes only the deadline's timers, once the sockets are connected: the sockets' own I/O still runs. */
      const fakeDeadlines = (): void => {
        jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
      };

      it(`keeps the sockets of a session not looked up within ${LIVE_SWEEP_LOOKUP_DEADLINE_MS}ms, and still re-checks live topics (#1537)`, async () => {
        const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const [alice, bob] = await Promise.all([connectedAs(ALICE), connectedAs(BOB)]);
        const topic = noteTopic(BOB, 'n');
        await subscribed(bob, topic);
        const frames = framesOf(alice);
        stallLookups(ALICE);
        note.deny.add(`${BOB}~n`);
        fakeDeadlines();

        const swept = liveSweep.sweep();
        await jest.advanceTimersByTimeAsync(LIVE_SWEEP_LOOKUP_DEADLINE_MS - 1);
        expect(harness.membersOf(topic)).toEqual([bob.id]);

        await jest.advanceTimersByTimeAsync(1);
        await swept;
        jest.useRealTimers();
        await sentinel(alice, ALICE);

        expect(frames).toEqual([SENTINEL]);
        expect(alice.connected).toBe(true);
        expect(harness.membersOf(topic)).toEqual([]);
        expect(warnings.mock.calls).toEqual([
          [
            `Live sweep could not look up 1 of 2 sessions; their 1 sockets stay open until the next sweep: Live sweep session lookup did not answer within ${LIVE_SWEEP_LOOKUP_DEADLINE_MS}ms`,
          ],
        ]);
      });

      it('looks no further session up once one misses its deadline (#1537)', async () => {
        const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const users = Array.from({ length: LIVE_SWEEP_SESSION_CONCURRENCY + 2 }, (_, index) => `user-${index}`);
        await Promise.all(users.map(connectedAs));
        const stalled = stallLookups();
        fakeDeadlines();

        const swept = liveSweep.sweep();
        await jest.advanceTimersByTimeAsync(LIVE_SWEEP_LOOKUP_DEADLINE_MS);
        await swept;

        // A store that left one lookup unanswered would likely leave the rest so too. The sweep moves on to the
        // access half rather than wait out a deadline for every remaining session.
        expect(stalled.started()).toBe(LIVE_SWEEP_SESSION_CONCURRENCY);
        expect(warnings.mock.calls).toEqual([
          [
            `Live sweep could not look up ${users.length} of ${users.length} sessions; their ${users.length} sockets stay open until the next sweep: Live sweep session lookup did not answer within ${LIVE_SWEEP_LOOKUP_DEADLINE_MS}ms`,
          ],
        ]);
      });

      it(`holds a lookup past its deadline to the limit of ${LIVE_SWEEP_SESSION_CONCURRENCY} until it answers, across sweeps (#1537)`, async () => {
        const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const users = Array.from({ length: LIVE_SWEEP_SESSION_CONCURRENCY + 2 }, (_, index) => `user-${index}`);
        await Promise.all(users.map(connectedAs));
        const stalled = stallLookups();
        fakeDeadlines();

        const first = liveSweep.sweep();
        await jest.advanceTimersByTimeAsync(LIVE_SWEEP_LOOKUP_DEADLINE_MS);
        await first;

        // The deadline ended the first sweep's wait, not its lookups. The next sweep finds the limit taken by them,
        // so it starts none, rather than add as many again to a store that has answered none.
        const second = liveSweep.sweep();
        await jest.advanceTimersByTimeAsync(LIVE_SWEEP_LOOKUP_DEADLINE_MS);
        await second;
        jest.useRealTimers();
        expect(stalled.started()).toBe(LIVE_SWEEP_SESSION_CONCURRENCY);
        expect(warnings.mock.calls[1]).toEqual([
          `Live sweep could not look up ${users.length} of ${users.length} sessions; their ${users.length} sockets stay open until the next sweep: ${LIVE_SWEEP_SESSION_CONCURRENCY} session lookups from an earlier sweep have not answered`,
        ]);

        // Once they answer, the next sweep looks every session up.
        stalled.release();
        await delay(0);
        await liveSweep.sweep();
        expect(stalled.started()).toBe(LIVE_SWEEP_SESSION_CONCURRENCY + users.length);
        expect(warnings).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('its schedule (#1537)', () => {
    it('runs every five minutes, on an interval registered by name (#1537)', () => {
      const tick = Object.getOwnPropertyDescriptor(LiveSweep.prototype, 'tick')?.value as object;

      // Named, as every other interval in the repo is, so it can be found in the registry.
      expect(harness.app.get(SchedulerRegistry).getIntervals()).toContain('live-sweep');
      expect(Reflect.getMetadata('SCHEDULE_INTERVAL_OPTIONS', tick)).toEqual({ timeout: 300_000 });
    });

    it('skips a tick while the previous sweep is still looking sessions up (#1537)', async () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      await connectedAs(ALICE);
      const sweeps = jest.spyOn(liveSweep, 'sweep');
      const held = holdLookups();

      liveSweep.tick();
      await until(() => held.started() === 1);
      liveSweep.tick();

      expect(held.started()).toBe(1);
      expect(debug).toHaveBeenCalledWith('Live sweep skipped: the previous sweep is still looking sessions up');

      held.release();
      await Promise.all(sweeps.mock.results.map(({ value }) => value));

      // Once that sweep has finished, the next tick sweeps again.
      liveSweep.tick();
      await sweeps.mock.results[2].value;
      expect(held.started()).toBe(2);
    });

    it("looks sessions up while the previous sweep's access half still waits, and skips only its own (#1537)", async () => {
      const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const [alice, bob] = await Promise.all([connectedAs(ALICE), connectedAs(BOB)]);
      await subscribed(bob, noteTopic(BOB, 'n'));
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      releases.push(() => release());
      // A re-check that waits as one does on a database that stopped answering.
      const rechecking = jest.spyOn(recheck, 'recheckSubscriptions').mockImplementation(() => gate);

      const first = liveSweep.sweep();
      await until(() => rechecking.mock.calls.length === 1);

      // Closing an ended session needs only the session store, so it doesn't wait on the database.
      auth.ended.add(sessionIdOf(ALICE));
      await liveSweep.sweep();
      await until(() => !alice.connected);
      expect(rechecking).toHaveBeenCalledTimes(1);
      expect(debug).toHaveBeenCalledWith(
        'Live sweep skipped its access half: the previous sweep is still re-checking live topics',
      );

      release();
      await first;

      // Once that re-check has finished, the next sweep re-checks live topics again.
      await liveSweep.sweep();
      expect(rechecking).toHaveBeenCalledTimes(2);
    });

    it('logs a sweep that fails, and still runs the next one (#1537)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      jest.spyOn(recheck, 'recheckSubscriptions').mockRejectedValueOnce(new Error('boom'));

      await expect(liveSweep.sweep()).resolves.toBeUndefined();

      expect(errors.mock.calls).toEqual([['Live sweep failed: boom', expect.stringMatching(/^Error: boom\n\s+at /)]]);

      const lookups = jest.spyOn(auth, 'getSessionFromHeaders');
      note.deny.add(`${ALICE}~n`);
      await liveSweep.sweep();

      expect(lookups).toHaveBeenCalledTimes(1);
      expect(harness.membersOf(topic)).toEqual([]);
      expect(alice.connected).toBe(true);
    });
  });
});
