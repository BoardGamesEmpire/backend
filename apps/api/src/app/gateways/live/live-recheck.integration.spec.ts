import { AuditContextService } from '@bge/actor-context';
import { WsActorScope } from '@bge/actor-context-transport';
import { Action } from '@bge/database';
import { databaseUnreachable } from '@bge/database/testing';
import type { LiveAuthorization, LivePublisher, LiveRecheckTarget } from '@bge/live';
import { LiveEvents, liveTopicRoom } from '@bge/live';
import type { UserWithRoles } from '@bge/permissions';
import { AbilityFactory, AbilityService, PermissionsService } from '@bge/permissions';
import type { INestApplication } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import type { Namespace } from 'socket.io';
import type { Socket as ClientSocket } from 'socket.io-client';
import { LIVE_RECHECK_EVENT, LiveRecheck } from './live-recheck.service';
import { LiveSubscriptions } from './live-subscriptions';
import type { Frame, LiveHarness, NoteState, NoteTopicType } from './testing/live-harness';
import { noteTopic, roleGraph, SHARED, startLiveHarness, until } from './testing/live-harness';

const ALICE = 'alice';
const BOB = 'bob';
const CAROL = 'carol';

/** The domain event the note type says may change who can follow a note. */
const NOTE_CHANGED = 'note.changed';

const REFUSED: LiveAuthorization<NoteState> = { allowed: false, refusal: 'not-found' };

/** The frame a revoked subscriber is sent for a live topic they can no longer read. */
const revoked = (topic: string): Frame => ({
  event: LiveEvents.Revoked,
  args: [{ topic, code: 'LIVE_TOPIC_NOT_FOUND' }],
});

const SENTINEL: Frame = { event: 'sentinel', args: [{}] };

/** The frame a subscriber of `topic` hears for a spec's `publishTo` (#1534). */
const published = (topic: string): Frame => ({ event: 'note:changed', args: [{ topic, data: { body: 'milk' } }] });

const eventsOf = (frames: readonly Frame[]): string[] => frames.map(({ event }) => event);

/**
 * A role graph holding one grant, read on `Game`, which the specs use to tell
 * an ability built from a cached graph from one built from a fresh read.
 */
const grantedGraph = (userId: string): UserWithRoles =>
  ({
    ...roleGraph(userId),
    roles: [
      {
        role: {
          name: 'NoteReader',
          permissions: [
            { permission: { action: Action.read, subject: 'Game', conditions: null, fields: [], inverted: false } },
          ],
        },
      },
    ],
  }) as unknown as UserWithRoles;

/**
 * Live topic re-checks over a real socket.io server and client (#1534). When
 * a domain event may have changed who can follow a live topic, the live
 * namespace asks the live topic's type again, as each affected subscriber
 * and on permissions read fresh, and takes out of the room whoever it no
 * longer allows.
 */
describe('LiveRecheck (over a real socket) (#1534)', () => {
  let harness: LiveHarness;
  let app: INestApplication;
  let emitter: EventEmitter2;
  let namespace: Namespace;
  let note: NoteTopicType;
  let permissions: PermissionsService;
  let publisher: LivePublisher;
  let recheck: LiveRecheck;
  let subscriptions: LiveSubscriptions;

  beforeAll(async () => {
    harness = await startLiveHarness({
      affectedBy: [
        { event: NOTE_CHANGED, targets: (payload) => (payload as { targets: LiveRecheckTarget[] }).targets },
      ],
    });
    ({ app, namespace, note, publisher } = harness);
    emitter = app.get(EventEmitter2);
    permissions = app.get(PermissionsService);
    recheck = app.get(LiveRecheck);
    subscriptions = app.get(LiveSubscriptions);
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
  const subscribed = (socket: ClientSocket, topic: string) => harness.subscribed(socket, topic);

  /** Publishes to each live topic, so a spec can show who still hears it (#1534). */
  const publishTo = (...topics: string[]): void => {
    for (const topic of topics) {
      publisher.publish(topic, 'note:changed', { body: 'milk' });
    }
  };

  /**
   * Emits the note type's domain event, as a service announces a change, and
   * resolves once every re-check it started has finished.
   */
  const noteChanged = async (targets: readonly LiveRecheckTarget[]): Promise<void> => {
    const started = jest.spyOn(recheck, 'recheck');
    const before = started.mock.results.length;

    emitter.emit(NOTE_CHANGED, { targets });

    await Promise.all(started.mock.results.slice(before).map(({ value }) => value));
  };

  /**
   * Delivers a re-check request as one from another api process arrives,
   * and resolves once every re-check it started has finished (#1534). The
   * specs' in-memory adapter can't carry a message between servers, so this
   * calls the namespace's `_onServerSideEmit`, the entry point a cluster
   * adapter such as redis-streams calls with each message it receives.
   */
  const anotherProcessAsks = async (request: unknown): Promise<void> => {
    const started = jest.spyOn(recheck, 'recheck');
    const before = started.mock.results.length;

    (namespace as unknown as { _onServerSideEmit(args: unknown[]): void })._onServerSideEmit([
      LIVE_RECHECK_EVENT,
      request,
    ]);

    await Promise.all(started.mock.results.slice(before).map(({ value }) => value));
  };

  /** The users `authorize` was asked about since `from`, sorted. */
  const checkedSince = (from: number): string[] =>
    note.subscribers
      .slice(from)
      .map(({ userId }) => userId)
      .sort();

  describe('a domain event (#1534)', () => {
    it("revokes one user's socket when a domain event names them on a live topic, and only theirs (#1534)", async () => {
      const [alice, bob] = await Promise.all([connectedAs(ALICE), connectedAs(BOB)]);
      const topic = noteTopic(SHARED, 'n');
      await subscribed(alice, topic);
      await subscribed(bob, topic);
      const [aliceFrames, bobFrames] = [framesOf(alice), framesOf(bob)];
      // Both would be refused now, but the domain event names alice alone.
      note.deny.add(`${ALICE}~n`).add(`${BOB}~n`);
      const checkedBefore = note.subscribers.length;

      await noteChanged([{ topic, userId: ALICE }]);
      publisher.publish(topic, 'note:changed', { body: 'milk' });
      await Promise.all([sentinel(alice, ALICE), sentinel(bob, BOB)]);

      expect(aliceFrames).toEqual([revoked(topic), SENTINEL]);
      expect(eventsOf(bobFrames)).toEqual(['note:changed', 'sentinel']);
      expect(membersOf(topic)).toEqual([bob.id]);
      expect(checkedSince(checkedBefore)).toEqual([ALICE]);
    });

    it('re-checks everyone on a live topic when a domain event names only the live topic (#1534)', async () => {
      const [alice, bob, carol] = await Promise.all([connectedAs(ALICE), connectedAs(BOB), connectedAs(CAROL)]);
      const [topic, other] = [noteTopic(SHARED, 'n'), noteTopic(SHARED, 'other')];
      await subscribed(alice, topic);
      await subscribed(bob, topic);
      await subscribed(carol, other);
      const [aliceFrames, bobFrames, carolFrames] = [framesOf(alice), framesOf(bob), framesOf(carol)];
      // Carol would be refused too, but she follows another live topic.
      note.deny.add(`${ALICE}~n`).add(`${CAROL}~other`);
      const checkedBefore = note.subscribers.length;

      await noteChanged([{ topic }]);
      // Delivery stops for the revoked socket alone.
      publishTo(topic, other);
      await Promise.all([sentinel(alice, ALICE), sentinel(bob, BOB), sentinel(carol, CAROL)]);

      expect(aliceFrames).toEqual([revoked(topic), SENTINEL]);
      expect(bobFrames).toEqual([published(topic), SENTINEL]);
      expect(carolFrames).toEqual([published(other), SENTINEL]);
      expect(membersOf(topic)).toEqual([bob.id]);
      expect(membersOf(other)).toEqual([carol.id]);
      expect(checkedSince(checkedBefore)).toEqual([ALICE, BOB]);
    });

    it('re-checks every live topic of the type a user follows for a user-only target (#1534)', async () => {
      const [alice, bob] = await Promise.all([connectedAs(ALICE), connectedAs(BOB)]);
      const [kept, lost, bobs] = [noteTopic(ALICE, 'kept'), noteTopic(ALICE, 'lost'), noteTopic(BOB, 'lost')];
      await subscribed(alice, kept);
      await subscribed(alice, lost);
      await subscribed(bob, bobs);
      const [aliceFrames, bobFrames] = [framesOf(alice), framesOf(bob)];
      // Bob would be refused too, but the domain event names alice.
      note.deny.add(`${ALICE}~lost`).add(`${BOB}~lost`);
      const checkedBefore = note.subscribers.length;

      await noteChanged([{ userId: ALICE }]);
      // Alice still hears the live topic she kept, and no longer the one she lost.
      publishTo(kept, lost, bobs);
      await Promise.all([sentinel(alice, ALICE), sentinel(bob, BOB)]);

      expect(aliceFrames).toEqual([revoked(lost), published(kept), SENTINEL]);
      expect(bobFrames).toEqual([published(bobs), SENTINEL]);
      expect(membersOf(kept)).toEqual([alice.id]);
      expect(membersOf(lost)).toEqual([]);
      expect(membersOf(bobs)).toEqual([bob.id]);
      expect(checkedSince(checkedBefore)).toEqual([ALICE, ALICE]);
    });

    it("sends topic:state when the subscriber's state changed, and nothing when it didn't (#1534)", async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const frames = framesOf(alice);

      // The state the subscribe answered with still stands.
      await noteChanged([{ topic }]);
      await sentinel(alice, ALICE);
      expect(frames).toEqual([SENTINEL]);

      note.stateOf = () => ({ owner: true, checkedAgain: true });
      await noteChanged([{ topic }]);
      // Told once: the second re-check finds the state it already sent.
      await noteChanged([{ topic }]);
      // A subscriber still allowed keeps hearing the live topic.
      publishTo(topic);
      await sentinel(alice, ALICE);

      expect(frames).toEqual([
        SENTINEL,
        { event: LiveEvents.State, args: [{ topic, state: { owner: true, checkedAgain: true } }] },
        published(topic),
        SENTINEL,
      ]);
      expect(membersOf(topic)).toEqual([alice.id]);
    });

    it('sends topic:unavailable with LIVE_TOPIC_UNAVAILABLE and leaves the room when the check throws (#1534)', async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const frames = framesOf(alice);
      note.fail.add('n');

      await noteChanged([{ topic }]);
      publisher.publish(topic, 'note:changed', { body: 'milk' });
      await sentinel(alice, ALICE);

      expect(frames).toEqual([
        { event: LiveEvents.Unavailable, args: [{ topic, code: 'LIVE_TOPIC_UNAVAILABLE' }] },
        SENTINEL,
      ]);
      expect(membersOf(topic)).toEqual([]);
      expect(alice.connected).toBe(true);
      // Nothing else reports it, so it is logged with its stack, in the form nestjs-pino keeps.
      expect(errors.mock.calls).toEqual([
        [expect.stringMatching(/socketId=.+ topic=note:alice~n: boom$/), expect.stringMatching(/^Error: boom\n\s+at /)],
      ]);
      // The client re-subscribes, and is let back in once the type can answer.
      note.fail.clear();
      expect(await subscribed(alice, topic)).toMatchObject({ topic });
    });

    it("sends topic:unavailable with the failure's own code when it has one (#1534)", async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const frames = framesOf(alice);
      jest.spyOn(note, 'authorize').mockRejectedValueOnce(databaseUnreachable());

      await noteChanged([{ topic }]);
      await sentinel(alice, ALICE);

      expect(frames).toEqual([
        { event: LiveEvents.Unavailable, args: [{ topic, code: 'DATABASE_UNAVAILABLE' }] },
        SENTINEL,
      ]);
      expect(membersOf(topic)).toEqual([]);
    });

    it("sends topic:unavailable when the subscriber's permissions can't be read (#1534)", async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const frames = framesOf(alice);
      const checkedBefore = note.subscribers.length;
      jest.spyOn(permissions, 'loadUserRoleGraphs').mockRejectedValueOnce(databaseUnreachable());

      await noteChanged([{ topic }]);
      await sentinel(alice, ALICE);

      expect(frames).toEqual([
        { event: LiveEvents.Unavailable, args: [{ topic, code: 'DATABASE_UNAVAILABLE' }] },
        SENTINEL,
      ]);
      expect(membersOf(topic)).toEqual([]);
      // Never judged on a guess: the type isn't asked without the subscriber's permissions.
      expect(checkedSince(checkedBefore)).toEqual([]);
      expect(errors).toHaveBeenCalledTimes(1);
    });

    it('authorizes as the subscriber, inside their own actor scope, with a fresh ability (#1534)', async () => {
      const [alice, bob] = await Promise.all([connectedAs(ALICE), connectedAs(BOB)]);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const audit = app.get(AuditContextService);
      const abilities = app.get(AbilityService);
      const seen: { actor: unknown; primed: unknown[] }[] = [];
      note.stateOf = () => {
        seen.push({ actor: audit.getActor(), primed: abilities.getCurrentAbilities() });

        return { owner: true };
      };

      const fresh = jest.spyOn(permissions, 'loadUserRoleGraphs');
      const cached = jest.spyOn(permissions, 'getUserRoleGraph');
      const built = jest.spyOn(app.get(AbilityFactory), 'createForUser');

      // The change is announced from bob's request, as when a host removes an attendee.
      await app.get(WsActorScope).run(harness.serverSocketOf(bob), () => {
        expect(audit.getActor()).toEqual({ kind: 'user', userId: BOB });

        return noteChanged([{ topic, userId: ALICE }]);
      });

      expect(seen).toHaveLength(1);
      expect(seen[0].actor).toEqual({ kind: 'user', userId: ALICE });
      expect(fresh.mock.calls).toEqual([[[ALICE]]]);
      expect(cached).not.toHaveBeenCalled();
      // The ability alice was judged on is the one built from the graph that read returned.
      const freshGraphs = await fresh.mock.results[0].value;
      expect(built.mock.calls).toEqual([[freshGraphs.get(ALICE)]]);
      expect(seen[0].primed).toHaveLength(1);
      expect(seen[0].primed[0]).toBe(built.mock.results[0].value);
    });
  });

  describe('a re-check that is overtaken (#1534)', () => {
    it('does nothing to a socket that disconnected while it was being re-checked (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const serverSocket = harness.serverSocketOf(alice);
      const emitted = jest.spyOn(serverSocket, 'emit');
      const held = harness.holdNextAuthorize(async () => REFUSED);

      const rechecked = noteChanged([{ topic }]);
      await held.started;
      alice.disconnect();
      await until(() => !namespace.sockets.has(serverSocket.id));
      held.release();
      await rechecked;

      expect(emitted).not.toHaveBeenCalled();
      expect(subscriptions.heldTopicCount(serverSocket)).toBe(0);
    });

    it('an older re-check never undoes a newer join (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const frames = framesOf(alice);
      const held = harness.holdNextAuthorize(async () => REFUSED);

      const rechecked = noteChanged([{ topic, userId: ALICE }]);
      await held.started;
      // The subscriber follows the live topic again, and is let in, while the re-check's answer is on its way.
      await subscribed(alice, topic);
      held.release();
      await rechecked;

      publisher.publish(topic, 'note:changed', { body: 'milk' });
      await sentinel(alice, ALICE);
      expect(eventsOf(frames)).toEqual([LiveEvents.Subscribed, 'note:changed', 'sentinel']);
      expect(membersOf(topic)).toEqual([alice.id]);
    });

    // A subscribe a newer frame overtook stays in flight until its type
    // answers, but then neither joins nor leaves: the newer frame's outcome
    // stands. A re-check that stood down for it would leave a subscriber it
    // refused in the room, still hearing the live topic (#1534).
    it('revokes a socket it refuses while an older subscribe of the live topic, overtaken by a newer one, is still in flight (#1534)', async () => {
      const debug = jest.spyOn(Logger.prototype, 'debug');
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      const frames = framesOf(alice);
      // The older subscribe's first answer was decided before the change: allowed.
      const heldOlder = harness.holdNextAuthorize(async () => ({ allowed: true, state: { owner: true } }));
      void harness.subscribe(alice, { correlationId: randomUUID(), topic });
      await heldOlder.started;

      // A newer subscribe of the same live topic is let in while the older one waits.
      const newer = await subscribed(alice, topic);
      note.deny.add(`${ALICE}~n`);
      await noteChanged([{ topic }]);

      // The re-check marked the older subscribe, which is refused on its fresh check too, and drops its outcome.
      heldOlder.release();
      await until(() => subscriptions.inFlightCount() === 0);
      expect(debug).toHaveBeenCalledWith(expect.stringMatching(/^Live subscribe refusal overtaken by a later frame/));

      publishTo(topic);
      await sentinel(alice, ALICE);
      expect(frames).toEqual([{ event: LiveEvents.Subscribed, args: [newer] }, revoked(topic), SENTINEL]);
      expect(membersOf(topic)).toEqual([]);
    });

    it('an older re-check never overrules a newer one (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const frames = framesOf(alice);
      const held = harness.holdNextAuthorize(async () => REFUSED);

      const older = noteChanged([{ topic }]);
      await held.started;
      // A second domain event's re-check starts later, waits for the older one's batch to finish, and finds the
      // subscriber allowed.
      const newer = noteChanged([{ topic }]);
      held.release();
      await Promise.all([older, newer]);

      await sentinel(alice, ALICE);
      expect(frames).toEqual([SENTINEL]);
      expect(membersOf(topic)).toEqual([alice.id]);
    });

    it.each<[string, () => Promise<LiveAuthorization<NoteState>>]>([
      ['refuses', async () => REFUSED],
      ['finds a changed state', async () => ({ allowed: true, state: { owner: true, checkedAgain: true } })],
    ])(
      'sends nothing for a live topic the socket unsubscribed from while a re-check that %s was under way (#1534)',
      async (_outcome, answer) => {
        const alice = await connectedAs(ALICE);
        const topic = noteTopic(ALICE, 'n');
        await subscribed(alice, topic);
        const frames = framesOf(alice);
        const serverSocket = harness.serverSocketOf(alice);
        const leave = jest.spyOn(serverSocket, 'leave');
        const held = harness.holdNextAuthorize(answer);

        const rechecked = noteChanged([{ topic }]);
        await held.started;
        // The unsubscribe is never answered, so its leave shows it was handled.
        alice.emit(LiveEvents.Unsubscribe, { topic });
        await until(() => leave.mock.calls.some(([room]) => room === liveTopicRoom(topic)));
        held.release();
        await rechecked;

        await sentinel(alice, ALICE);
        expect(frames).toEqual([SENTINEL]);
        expect(subscriptions.heldTopicCount(serverSocket)).toBe(0);
      },
    );
  });

  describe('a subscribe racing a re-check (#1534)', () => {
    it('a subscribe that was in flight when its live topic was re-checked authorizes again and ends outside the room (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      const frames = framesOf(alice);
      // The type's first answer was decided before the change: allowed.
      const held = harness.holdNextAuthorize(async () => ({ allowed: true, state: { owner: true } }));
      const frame = { correlationId: randomUUID(), topic };

      const answer = harness.subscribe(alice, frame);
      await held.started;
      note.deny.add(`${ALICE}~n`);
      await recheck.recheck(note, [{ topic }]);
      held.release();

      expect(await answer).toMatchObject({
        refused: { statusCode: 404, code: 'LIVE_TOPIC_NOT_FOUND', correlationId: frame.correlationId },
      });
      await sentinel(alice, ALICE);
      expect(eventsOf(frames)).toEqual(['exception', 'sentinel']);
      expect(membersOf(topic)).toEqual([]);
      expect(subscriptions.inFlightCount()).toBe(0);
      expect(subscriptions.heldTopicCount(harness.serverSocketOf(alice))).toBe(0);
    });

    it('joins on the second answer when the re-check it raced still allows the subscriber (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      const held = harness.holdNextAuthorize(async () => ({ allowed: true, state: { owner: true } }));
      const fresh = jest.spyOn(permissions, 'loadUserRoleGraphs');
      note.stateOf = () => ({ owner: true, checkedAgain: true });
      const frame = { correlationId: randomUUID(), topic };

      const answer = harness.subscribe(alice, frame);
      await held.started;
      await recheck.recheck(note, [{ topic, userId: ALICE }]);
      held.release();

      // The state is the second answer's, judged on a fresh read of the subscriber's permissions.
      expect(await answer).toEqual({
        subscribed: { topic, correlationId: frame.correlationId, state: { owner: true, checkedAgain: true } },
      });
      expect(fresh.mock.calls).toEqual([[[ALICE]]]);
      expect(membersOf(topic)).toEqual([alice.id]);
      expect(subscriptions.inFlightCount()).toBe(0);
    });

    // A grant can admit a subscriber whose first check refused them, so a
    // refusal the re-check overtook is asked again, as an allow is (#1534).
    it('joins on the second answer when its first answer refused the subscriber before a re-check (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      // The type's first answer was decided before the grant: refused.
      const held = harness.holdNextAuthorize(async () => ({ allowed: false, refusal: 'not-found' }));
      const frame = { correlationId: randomUUID(), topic };

      const answer = harness.subscribe(alice, frame);
      await held.started;
      await recheck.recheck(note, [{ topic, userId: ALICE }]);
      held.release();

      expect(await answer).toMatchObject({ subscribed: { topic, correlationId: frame.correlationId } });
      expect(membersOf(topic)).toEqual([alice.id]);
      expect(subscriptions.inFlightCount()).toBe(0);
    });

    // A frame's abilities are primed by its guards, before its handler can
    // record the subscribe. A re-check that began in between can neither find
    // the subscriber in the room nor mark the subscribe, so the subscribe
    // itself has to notice and judge the subscriber afresh (#1534).
    it('authorizes a subscribe with a fresh ability when its live topic type was re-checked after its frame arrived (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      const abilities = app.get(AbilityService);
      note.permits = () => abilities.getCurrentAbilities().every((ability) => ability.can(Action.read, 'Game'));
      let release: () => void = () => undefined;
      let markStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => (markStarted = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      // The frame's guard reads the cached graph, which still holds the grant.
      jest.spyOn(permissions, 'getUserRoleGraph').mockImplementationOnce(async (userId) => {
        markStarted();
        await gate;

        return grantedGraph(userId);
      });
      // A fresh read finds the grant gone.
      const fresh = jest.spyOn(permissions, 'loadUserRoleGraphs');
      const frame = { correlationId: randomUUID(), topic };

      const answer = harness.subscribe(alice, frame);
      await started;
      // The grant is withdrawn and announced while the frame is still in its guards.
      await recheck.recheck(note, [{ topic, userId: ALICE }]);
      release();

      expect(await answer).toMatchObject({
        refused: { statusCode: 404, code: 'LIVE_TOPIC_NOT_FOUND', correlationId: frame.correlationId },
      });
      expect(fresh.mock.calls).toEqual([[[ALICE]]]);
      expect(membersOf(topic)).toEqual([]);
      expect(subscriptions.inFlightCount()).toBe(0);
    });

    it("keeps a subscribe on its frame's abilities when its live topic type was re-checked before its frame arrived (#1534)", async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      const abilities = app.get(AbilityService);
      note.permits = () => abilities.getCurrentAbilities().every((ability) => ability.can(Action.read, 'Game'));
      jest.spyOn(permissions, 'getUserRoleGraph').mockImplementationOnce(async (userId) => grantedGraph(userId));
      const fresh = jest.spyOn(permissions, 'loadUserRoleGraphs');

      await recheck.recheck(note, [{ topic, userId: ALICE }]);

      expect(await subscribed(alice, topic)).toMatchObject({ topic });
      expect(fresh).not.toHaveBeenCalled();
    });

    it('gives up with LIVE_TOPIC_UNAVAILABLE when its live topic is re-checked during each of three attempts (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      const authorize = note.authorize.bind(note);
      // Every answer is overtaken by another re-check of the live topic before the subscribe can act on it.
      const asked = jest.spyOn(note, 'authorize').mockImplementation(async (subscriber, params) => {
        void recheck.recheck(note, [{ topic }]);

        return authorize(subscriber, params);
      });
      const frame = { correlationId: randomUUID(), topic };

      expect(await harness.subscribe(alice, frame)).toEqual({
        refused: {
          statusCode: 503,
          error: 'Service Unavailable',
          code: 'LIVE_TOPIC_UNAVAILABLE',
          message: "This live topic can't be checked right now. Try following it again in a moment.",
          pattern: 'subscribe',
          correlationId: frame.correlationId,
        },
      });
      expect(asked).toHaveBeenCalledTimes(3);
      expect(membersOf(topic)).toEqual([]);
      expect(subscriptions.inFlightCount()).toBe(0);
    });

    it('leaves the room it was in when a re-subscribe gives up (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const serverSocket = harness.serverSocketOf(alice);
      const authorize = note.authorize.bind(note);
      // Marked as a re-check of the live topic marks it, during every answer.
      jest.spyOn(note, 'authorize').mockImplementation(async (subscriber, params) => {
        subscriptions.markStale({ topic }, () => true, note.name);

        return authorize(subscriber, params);
      });

      expect(await harness.subscribe(alice, { correlationId: randomUUID(), topic })).toMatchObject({
        refused: { statusCode: 503, code: 'LIVE_TOPIC_UNAVAILABLE' },
      });
      expect(membersOf(topic)).toEqual([]);
      expect(subscriptions.heldTopicCount(serverSocket)).toBe(0);
      expect(subscriptions.inFlightCount()).toBe(0);
    });

    // Giving up is contention, not a fault, so an overtaken one is no more an
    // error than an overtaken refusal: it would otherwise log a stack trace
    // each time a busy live topic outpaced a client's subscribe (#1534).
    it('logs quietly a subscribe that gave up after a later frame about the live topic overtook it (#1534)', async () => {
      const debug = jest.spyOn(Logger.prototype, 'debug');
      const errors = jest.spyOn(Logger.prototype, 'error');
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      const frames = framesOf(alice);
      const leave = jest.spyOn(harness.serverSocketOf(alice), 'leave');
      const authorize = note.authorize.bind(note);
      const asked = jest.spyOn(note, 'authorize').mockImplementation(async (subscriber, params) => {
        // Marked during every answer. During the last, an unsubscribe of the live topic overtakes the subscribe.
        subscriptions.markStale({ topic }, () => true, note.name);
        if (asked.mock.calls.length === 3) {
          alice.emit(LiveEvents.Unsubscribe, { topic });
          await until(() => leave.mock.calls.some(([room]) => room === liveTopicRoom(topic)));
        }

        return authorize(subscriber, params);
      });

      alice.emit(LiveEvents.Subscribe, { correlationId: randomUUID(), topic });
      await until(() => asked.mock.calls.length === 3 && subscriptions.inFlightCount() === 0);

      expect(debug).toHaveBeenCalledWith(expect.stringMatching(/^Live subscribe gave up, overtaken by a later frame/));
      expect(errors).not.toHaveBeenCalled();
      await sentinel(alice, ALICE);
      expect(frames).toEqual([SENTINEL]);
      expect(membersOf(topic)).toEqual([]);
    });
  });

  describe('the other api processes (#1534)', () => {
    it('tells the other api processes without waiting on them (#1534)', async () => {
      const told = jest.spyOn(namespace, 'serverSideEmit');
      const started = jest.spyOn(recheck, 'recheck');
      const targets = [{ topic: noteTopic(ALICE, 'n'), userId: ALICE }];

      emitter.emit(NOTE_CHANGED, { targets });

      // Read in the same tick as the domain event: the message carries no acknowledgement to wait for, and goes once
      // this api process's own re-check has started.
      expect(told.mock.calls).toEqual([[LIVE_RECHECK_EVENT, { type: 'note', targets }]]);
      expect(started.mock.invocationCallOrder[0]).toBeLessThan(told.mock.invocationCallOrder[0]);
      await Promise.all(started.mock.results.map(({ value }) => value));
    });

    it('tells the other api processes only the well-formed targets (#1534)', async () => {
      const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const told = jest.spyOn(namespace, 'serverSideEmit');
      const target = { topic: noteTopic(ALICE, 'n'), userId: ALICE };

      await noteChanged([target, {}, 'x' as unknown as LiveRecheckTarget]);

      expect(told.mock.calls).toEqual([[LIVE_RECHECK_EVENT, { type: 'note', targets: [target] }]]);
      // Logged once, here: the other api processes are never sent what this one dropped.
      expect(warnings).toHaveBeenCalledTimes(1);
    });

    it("leaves the domain event's emit unaffected, and still re-checks here, when the other api processes can't be told (#1534)", async () => {
      const errors = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const frames = framesOf(alice);
      note.deny.add(`${ALICE}~n`);
      jest.spyOn(namespace.adapter, 'serverSideEmit').mockImplementation(() => {
        throw new Error('the adapter is closed');
      });

      await expect(noteChanged([{ topic }])).resolves.toBeUndefined();
      await sentinel(alice, ALICE);

      expect(frames).toEqual([revoked(topic), SENTINEL]);
      expect(errors.mock.calls).toEqual([
        [
          expect.stringMatching(/"note" could not be sent to the other api processes: the adapter is closed$/),
          expect.stringMatching(/\n\s+at /),
        ],
      ]);
    });

    it('re-checks local sockets when another api process asks, and passes the request on to nobody (#1534)', async () => {
      const [alice, bob] = await Promise.all([connectedAs(ALICE), connectedAs(BOB)]);
      const topic = noteTopic(SHARED, 'n');
      await subscribed(alice, topic);
      await subscribed(bob, topic);
      const [aliceFrames, bobFrames] = [framesOf(alice), framesOf(bob)];
      note.deny.add(`${ALICE}~n`).add(`${BOB}~n`);
      const told = jest.spyOn(namespace, 'serverSideEmit');
      const checkedBefore = note.subscribers.length;

      await anotherProcessAsks({ type: 'note', targets: [{ topic, userId: ALICE }] });
      // Delivery stops for the revoked socket alone.
      publishTo(topic);
      await Promise.all([sentinel(alice, ALICE), sentinel(bob, BOB)]);

      expect(aliceFrames).toEqual([revoked(topic), SENTINEL]);
      expect(bobFrames).toEqual([published(topic), SENTINEL]);
      expect(membersOf(topic)).toEqual([bob.id]);
      expect(checkedSince(checkedBefore)).toEqual([ALICE]);
      // The api process that asked has told every other one itself, so passing it on would only loop.
      expect(told).not.toHaveBeenCalled();
    });

    // Each warning names the message's channel and what was wrong with it, so an operator can tell the cases apart.
    it.each<[string, unknown, RegExp]>([
      [
        'names no live topic type registered here',
        { type: 'nope', targets: [{ userId: ALICE }] },
        /^Another api process sent a "live:recheck" message for live topic type "nope", which is not registered here; nobody is re-checked for it$/,
      ],
      [
        'names a live topic type too long to log whole',
        { type: 'x'.repeat(500), targets: [{ userId: ALICE }] },
        /"x{100}…", which is not registered here/,
      ],
      [
        'has targets that are not a list',
        { type: 'note', targets: 'x' },
        /^Another api process sent a "live:recheck" message for live topic type "note" with something other than a list of targets; nobody is re-checked for it$/,
      ],
      ['has no targets', { type: 'note' }, /"live:recheck" .* "note" with something other than a list of targets/],
      [
        'has only targets that are not well-formed',
        { type: 'note', targets: [{}] },
        /"live:recheck" .* "note" with 1 of 1 targets that are not well-formed/,
      ],
      [
        'names no live topic type at all',
        { targets: [{ userId: ALICE }] },
        /^Another api process sent a "live:recheck" message that is not a re-check request; nobody is re-checked for it$/,
      ],
      [
        'names its live topic type with something other than a string',
        { type: 7, targets: [{ userId: ALICE }] },
        /"live:recheck" message that is not a re-check request/,
      ],
      ['is not an object', null, /"live:recheck" message that is not a re-check request/],
    ])(
      'ignores a malformed request from another api process, which %s (#1534)',
      async (_malformed, request, warning) => {
        const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const alice = await connectedAs(ALICE);
        const topic = noteTopic(ALICE, 'n');
        await subscribed(alice, topic);
        const frames = framesOf(alice);
        note.deny.add(`${ALICE}~n`);
        const checkedBefore = note.subscribers.length;

        await expect(anotherProcessAsks(request)).resolves.toBeUndefined();
        await sentinel(alice, ALICE);

        expect(warnings.mock.calls).toEqual([[expect.stringMatching(warning)]]);
        expect(frames).toEqual([SENTINEL]);
        expect(membersOf(topic)).toEqual([alice.id]);
        expect(checkedSince(checkedBefore)).toEqual([]);
      },
    );

    it("re-checks the well-formed targets of another api process's partly malformed request (#1534)", async () => {
      const warnings = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      await subscribed(alice, topic);
      const frames = framesOf(alice);
      note.deny.add(`${ALICE}~n`);

      await anotherProcessAsks({ type: 'note', targets: [{ topic, userId: ALICE }, { topic: 7 }] });
      await sentinel(alice, ALICE);

      expect(frames).toEqual([revoked(topic), SENTINEL]);
      expect(warnings.mock.calls).toEqual([[expect.stringMatching(/"note".* 1 of 2 /)]]);
    });
  });

  describe("what the live namespace holds about a socket's live topics (#1534)", () => {
    it('holds nothing about a live topic once the socket has left it (#1534)', async () => {
      const alice = await connectedAs(ALICE);
      const [first, second] = [noteTopic(ALICE, 'first'), noteTopic(ALICE, 'second')];
      const serverSocket = harness.serverSocketOf(alice);
      const leave = jest.spyOn(serverSocket, 'leave');
      await subscribed(alice, first);
      await subscribed(alice, second);
      expect(subscriptions.heldTopicCount(serverSocket)).toBe(2);

      alice.emit(LiveEvents.Unsubscribe, { topic: first });
      await until(() => leave.mock.calls.some(([room]) => room === liveTopicRoom(first)));
      expect(subscriptions.heldTopicCount(serverSocket)).toBe(1);

      // A refused re-subscribe leaves the room, and what was held goes with it.
      note.deny.add(`${ALICE}~second`);
      expect(await harness.subscribe(alice, { correlationId: randomUUID(), topic: second })).toMatchObject({
        refused: { code: 'LIVE_TOPIC_NOT_FOUND' },
      });
      expect(subscriptions.heldTopicCount(serverSocket)).toBe(0);
      expect(subscriptions.inFlightCount()).toBe(0);
    });

    it('holds nothing about a live topic whose join failed (#1534)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const alice = await connectedAs(ALICE);
      const topic = noteTopic(ALICE, 'n');
      const serverSocket = harness.serverSocketOf(alice);
      jest.spyOn(serverSocket, 'join').mockRejectedValueOnce(new Error('the adapter failed'));

      expect(await harness.subscribe(alice, { correlationId: randomUUID(), topic })).toMatchObject({
        refused: { statusCode: 500 },
      });
      expect(membersOf(topic)).toEqual([]);
      expect(subscriptions.heldTopicCount(serverSocket)).toBe(0);
      expect(subscriptions.inFlightCount()).toBe(0);
    });
  });
});
