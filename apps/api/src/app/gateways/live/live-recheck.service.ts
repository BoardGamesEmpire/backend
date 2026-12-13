import { WsActorScope } from '@bge/actor-context-transport';
import { asDatabaseUnavailable, CodedHttpException } from '@bge/i18n';
import type {
  LiveRecheckTarget,
  LiveRevoked,
  LiveState,
  LiveTopicAffectedBy,
  LiveTopicType,
  LiveUnavailable,
} from '@bge/live';
import {
  isRefusal,
  LIVE_TOPIC_NOT_FOUND,
  LIVE_TOPIC_UNAVAILABLE,
  LiveEvents,
  liveTopicInvalid,
  liveTopicNotFound,
  liveTopicRoom,
  userRoom,
} from '@bge/live';
import { describeThrown, logFailure } from '@bge/logger';
import type { AppAbility } from '@bge/permissions';
import { AbilityService } from '@bge/permissions';
import type { BaseClientData } from '@bge/shared';
import type { OnApplicationBootstrap } from '@nestjs/common';
import { HttpException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { Namespace, Socket } from 'socket.io';
import { z } from 'zod';
import { LiveRecheckSlots } from './live-recheck-slots';
import { checkLiveRecheckTargets, followedLiveTopics } from './live-recheck-targets';
import { LiveSubscriptions } from './live-subscriptions';
import { LiveTopicRegistry } from './live-topic.registry';

/** The name of the message one api process sends the others, so they re-check their own sockets too (#1534). */
export const LIVE_RECHECK_EVENT = 'live:recheck';

/**
 * How many subscribers' permission graphs one read holds (#1534). A graph is
 * large, and a read holds every graph it loads at once, so the subscribers of
 * a busy live topic are read a batch at a time, as the webhook dispatcher
 * reads its subscribers (#921). Batches take turns across every re-check on
 * the api process, so no more than one batch's graphs are held at once.
 */
export const LIVE_GRAPH_READ_BATCH_SIZE = 100;

/**
 * How many calls a re-check makes run at once on the api process (#1534):
 * questions to a live topic type, each about one socket's subscriber on one
 * live topic, and reads of subscribers' permissions. Both may query the
 * database, and the connection pool is small: Prisma's default is twice the
 * CPU count plus one. A busy live topic's re-check, a burst of domain events
 * that each start one, or a sweep of every socket on the api process, would
 * otherwise take every connection from the requests being served. Every
 * re-check on the api process shares these slots, so this bounds them
 * together, not each on its own. A call past its deadline keeps its slot
 * until it settles, as `LiveRecheckSlots` says.
 */
export const LIVE_RECHECK_CONCURRENCY = 10;

/**
 * How long a call a re-check makes may run before the re-check stops waiting
 * for it (#1534). Batches take turns, so one call that never settles would
 * otherwise hold back every re-check on the api process, and keep in the room
 * a subscriber who may have lost access. A question to a type past it drops
 * its subscriber as a check that couldn't decide. A read of permissions past
 * it counts as a read that failed. Generous, so that only a stalled call
 * reaches it, not a slow one.
 */
export const LIVE_RECHECK_DEADLINE_MS = 30_000;

/**
 * What one api process asks the others to re-check: a live topic type, by
 * name, and whom to check for it (#1534). The sender's type, holding targets
 * it has already checked. A receiver parses with the looser schema below
 * instead, so that it can check the targets entry by entry.
 */
export interface LiveRecheckRequest {
  readonly targets: readonly LiveRecheckTarget[];
  readonly type: string;
}

/**
 * A re-check request as it arrives from another api process (#1534): the
 * live topic type's name, and targets left unchecked here. The receiver
 * checks them entry by entry, as it checks those a type gives, so the
 * well-formed ones of a partly malformed list still run, and a request
 * without any is told apart from one that names no type.
 */
const liveRecheckRequestSchema = z.object({ targets: z.unknown().optional(), type: z.string() });

/** How much of a live topic type's name from another api process a log line shows (#1534). */
const LOGGED_TYPE_NAME_LENGTH = 100;

/**
 * One socket's subscriber being re-checked on one live topic, with the ticket
 * that says how recent the re-check is (#1534). A domain event's re-check
 * claimed its ticket as the latest as it began; the sweep's claims it only
 * as it acts (#1537), as `LiveSubscriptions` says.
 */
interface Recheck {
  readonly claimed: boolean;
  readonly client: Socket;
  readonly ticket: number;
  readonly topic: string;
}

/**
 * What a re-check found: the state of a subscriber still allowed, or what
 * refused them or stopped the check (#1534).
 */
type Verdict =
  { readonly allowed: true; readonly state: unknown } | { readonly allowed: false; readonly error: unknown };

/**
 * What a re-check does with subscribers whose permissions it couldn't read
 * (#1534). A domain event's re-check drops them: the event may be the grant
 * being taken away. The sweep keeps them, as it keeps a socket whose session
 * it couldn't look up: no event says anything changed, and dropping every
 * subscriber during a database outage would send them all back to subscribe
 * at once as the database recovers (#1537).
 */
type Unreadable = 'drop' | 'keep';

/**
 * The stable code of a check that couldn't decide: the exception's own where
 * it has one, a database outage's as every other edge names it (#1172), and
 * otherwise the live namespace's fallback (#1534). An HTTP exception keeps
 * its own answer even when its cause is a driver error.
 */
function unavailableCode(error: unknown): string {
  if (error instanceof CodedHttpException) {
    return error.code;
  }

  const outage = error instanceof HttpException ? undefined : asDatabaseUnavailable(error);

  return outage?.code ?? LIVE_TOPIC_UNAVAILABLE;
}

/**
 * Checks live subscribers again when a domain event may have changed who can
 * follow a live topic (#1534). A live topic type lists those domain events
 * in `affectedBy` and maps each one's payload to the subscribers it affects.
 * This service listens for them, finds the affected sockets on this api
 * process, and asks the type again about each one.
 *
 * A re-check runs as the subscriber, inside their socket's actor scope, and
 * judges them on permissions read from the database then, never the cache: a
 * domain event is announced at the moment a cached graph is most likely to
 * still hold the grant that was just taken away. What the type answers
 * decides the frame:
 *
 * - still allowed: `topic:state`, only when the state differs from the one
 *   last sent;
 * - refused: the socket leaves the room and is sent `topic:revoked`;
 * - couldn't decide (the check threw, or answered with a 5xx): the socket
 *   leaves the room all the same, and is sent `topic:unavailable`, so the
 *   client knows to re-subscribe rather than that access is gone. The sweep
 *   alone keeps a subscriber whose permissions it couldn't read (#1537).
 *
 * The re-checks on an api process take turns a batch at a time, whatever
 * started them, so a burst of domain events holds no more database
 * connections, and no more permission graphs, than one re-check does.
 *
 * A re-check and a subscribe of the same subscriber can run at once, and
 * neither holds a lock. A re-check marks the subscribes still in flight, and
 * takes its tickets, before its first await. It acts only once it has
 * checked, with no await in between, that the socket is still connected and
 * in the room, and that no join and no newer re-check came after its ticket
 * (`LiveSubscriptions`). It doesn't stand down for a subscribe of the live
 * topic still in flight on the socket: that subscribe may be one a later
 * frame overtook, which will never join, and standing down for it would
 * leave a refused subscriber in the room. So a client can be sent
 * `topic:revoked` and then `topic:subscribed` for one live topic, when a
 * subscribe allowed on its own check joins after the revoke.
 */
@Injectable()
export class LiveRecheck implements OnApplicationBootstrap {
  private readonly logger = new Logger(LiveRecheck.name);
  private namespace: Namespace | undefined;

  /** The last batch to have taken its turn, settled whichever way it went (#1534). */
  private lastBatch: Promise<void> = Promise.resolve();

  /** The slots every re-check on the api process shares, for its reads and its questions to types (#1534). */
  private readonly slots = new LiveRecheckSlots(LIVE_RECHECK_CONCURRENCY, LIVE_RECHECK_DEADLINE_MS);

  constructor(
    private readonly abilities: AbilityService,
    private readonly actorScope: WsActorScope,
    private readonly emitter: EventEmitter2,
    private readonly registry: LiveTopicRegistry,
    private readonly subscriptions: LiveSubscriptions,
  ) {}

  /**
   * Gives the re-check the live namespace's sockets and rooms, once
   * `LiveGateway` has initialised, and listens on it for the re-checks other
   * api processes ask for (#1534).
   */
  attach(namespace: Namespace): void {
    this.namespace = namespace;
    namespace.on(LIVE_RECHECK_EVENT, (request: unknown) => this.recheckForAnotherProcess(request));
  }

  /**
   * Listens for every domain event a live topic type names, once for each
   * however many types name it. At bootstrap, by when the registry has found
   * every type (#1534).
   *
   * The listener runs inside the `emit()` of whoever announced the change,
   * so it never throws into it: each type's targets are read on their own.
   * It starts each type's re-check in the same tick, then tells the other
   * api processes, and the re-check runs on after the emit returns. A
   * re-check catches its own failures, and the catch here logs one it didn't
   * foresee, since an unhandled rejection would end the process.
   */
  onApplicationBootstrap(): void {
    for (const [event, affected] of this.registry.affectedByEvent()) {
      this.emitter.on(event, (payload: unknown) => {
        for (const { entry, type } of affected) {
          const targets = this.targetsOf(event, entry, type, payload);
          if (targets.length > 0) {
            this.startRecheck(type, targets);
            this.tellOtherProcesses({ targets, type: type.name });
          }
        }
      });
    }
  }

  /**
   * The state the live topic's type gives the socket's subscriber, or the
   * refusal to throw: LIVE_TOPIC_INVALID for a live topic no type parses, one
   * LIVE_TOPIC_NOT_FOUND for every type's not-found, so a subscriber can't
   * tell a missing resource from one they may not read, and the type's own
   * exception as it is (#1533). The subscriber is read from the connection,
   * never from whoever else is acting.
   *
   * The type judges them on the abilities the current scope holds. A
   * subscribe calls this inside its frame's scope, as primed for the frame.
   */
  async authorize(client: Socket, topic: string): Promise<unknown> {
    const resolved = this.registry.resolve(topic);
    if (!resolved) {
      throw liveTopicInvalid();
    }

    const { actor, sessionId, userId }: BaseClientData = client.data;
    const authorization = await resolved.type.authorize({ actor, sessionId, userId }, resolved.params);

    if (authorization.allowed) {
      return authorization.state;
    }

    throw authorization.refusal === 'not-found' ? liveTopicNotFound() : authorization.refusal;
  }

  /**
   * One subscriber's state, as {@link authorize} gives it, judged inside
   * their own actor scope on an ability read fresh (#1534). For a subscribe
   * that raced a re-check: the abilities primed for its frame may be older
   * than the change the re-check is about. Throws as `authorize` does.
   */
  async authorizeFresh(client: Socket, topic: string): Promise<unknown> {
    const { userId }: BaseClientData = client.data;
    const abilities = await this.abilities.loadFreshUserAbilities([userId]);

    return this.authorizeAs(client, topic, abilities.get(userId));
  }

  /**
   * Re-checks the local subscribers a domain event affects, for one live
   * topic type (#1534). Before its first await it marks the subscribes still
   * in flight that the targets cover, so none joins on an answer older than
   * the event, and takes a ticket for every socket it will check, so its
   * place among joins and other re-checks is the moment it began. Never
   * rejects.
   */
  async recheck(type: LiveTopicType, targets: readonly LiveRecheckTarget[]): Promise<void> {
    try {
      await this.recheckAll(this.begin(type, targets), 'drop');
    } catch (error) {
      logFailure(this.logger, `Live re-check of live topic type "${type.name}" failed`, error);
    }
  }

  /**
   * Re-checks the given local sockets on the given live topics, loading each
   * user's fresh ability once however many of their sockets and live topics
   * are named (#1534). For the sweep, which no domain event starts, so it
   * marks no subscribe stale, and keeps the subscribers whose permissions it
   * couldn't read until the next sweep (#1537). Since it may end without a
   * verdict, it claims its ticket only as it acts on one, and an older
   * re-check's verdict still acts until then. Never rejects.
   */
  async recheckSubscriptions(pairs: readonly { client: Socket; topic: string }[]): Promise<void> {
    try {
      const began = this.subscriptions.beginUnclaimedRecheck();
      await this.recheckAll(
        pairs.map(({ client, topic }): Recheck => ({ claimed: false, client, ticket: began, topic })),
        'keep',
      );
    } catch (error) {
      logFailure(this.logger, 'Live re-check of the given sockets failed', error);
    }
  }

  /**
   * Starts a re-check without waiting on it, logging a failure it didn't
   * foresee: an unhandled rejection would end the process (#1534).
   */
  private startRecheck(type: LiveTopicType, targets: readonly LiveRecheckTarget[]): void {
    void this.recheck(type, targets).catch((error: unknown) =>
      logFailure(this.logger, `Live re-check of live topic type "${type.name}" failed`, error),
    );
  }

  /**
   * Asks the other api processes to re-check their own sockets too (#1534):
   * each api process holds only its own, so a subscriber connected to
   * another is reached only this way. The message carries the targets already
   * checked here, and no acknowledgement: it is sent and never waited on.
   * This runs inside the emit that announced the change, so a failure to
   * send is logged and goes no further. Nothing before `LiveGateway` has
   * attached its namespace.
   */
  private tellOtherProcesses(request: LiveRecheckRequest): void {
    try {
      this.namespace?.serverSideEmit(LIVE_RECHECK_EVENT, request);
    } catch (error) {
      logFailure(
        this.logger,
        `Live re-check of live topic type "${request.type}" could not be sent to the other api processes`,
        error,
      );
    }
  }

  /**
   * Re-checks this api process's sockets when another api process asks
   * (#1534). The request is checked as a type's targets are: one that is
   * not a re-check request at all, names no live topic type registered here,
   * or whose targets are not a list, is dropped with a warning, and the
   * well-formed targets of a partly malformed list still run. It is never
   * passed on, since the api process that asked has told every other one.
   * It runs inside the adapter's delivery of the message, so it never throws
   * and doesn't wait on the re-check.
   */
  private recheckForAnotherProcess(request: unknown): void {
    const sent = `Another api process sent a "${LIVE_RECHECK_EVENT}" message`;
    const parsed = liveRecheckRequestSchema.safeParse(request);
    if (!parsed.success) {
      this.logger.warn(`${sent} that is not a re-check request; nobody is re-checked for it`);

      return;
    }

    const type = this.registry.byName(parsed.data.type);
    if (!type) {
      // The name is another api process's to choose, so the log shows no more of it than any real one needs.
      const name =
        parsed.data.type.length > LOGGED_TYPE_NAME_LENGTH
          ? `${parsed.data.type.slice(0, LOGGED_TYPE_NAME_LENGTH)}…`
          : parsed.data.type;
      this.logger.warn(
        `${sent} for live topic type "${name}", which is not registered here; nobody is re-checked for it`,
      );

      return;
    }

    const targets = this.wellFormedTargets(parsed.data.targets, `${sent} for live topic type "${type.name}"`);
    if (targets.length > 0) {
      this.startRecheck(type, targets);
    }
  }

  /**
   * The well-formed targets a live topic type gives for a domain event
   * (#1534). When its `targets` throws, returns something other than a list,
   * or returns one that throws as it is read, nobody is re-checked for that
   * type and the log says so. The other types the domain event affects are
   * read on their own.
   */
  private targetsOf(
    event: string,
    entry: LiveTopicAffectedBy,
    type: LiveTopicType,
    payload: unknown,
  ): LiveRecheckTarget[] {
    // The check reads what `targets` returned, which may throw as it is read, so it is inside the catch too.
    try {
      return this.wellFormedTargets(entry.targets(payload), `Live topic type "${type.name}" answered "${event}"`);
    } catch (error) {
      logFailure(
        this.logger,
        `Live topic type "${type.name}" could not say whom "${event}" affects; nobody is re-checked for it`,
        error,
      );

      return [];
    }
  }

  /**
   * The well-formed entries of targets that arrived unchecked (#1534). When
   * they are not a list, there are none; either way, one warning beginning
   * with `source` says what was dropped.
   */
  private wellFormedTargets(candidate: unknown, source: string): LiveRecheckTarget[] {
    const checked = checkLiveRecheckTargets(candidate);
    if (!checked) {
      this.logger.warn(`${source} with something other than a list of targets; nobody is re-checked for it`);

      return [];
    }

    if (checked.dropped > 0) {
      const total = checked.dropped + checked.targets.length;
      this.logger.warn(
        `${source} with ${checked.dropped} of ${total} targets that are not well-formed; they are dropped`,
      );
    }

    return checked.targets;
  }

  /**
   * The synchronous start of a domain event's re-check (#1534): for each
   * target, marks the in-flight subscribes it covers, then takes a ticket for
   * every local socket and live topic it reaches. A socket several targets
   * reach on one live topic takes a ticket for each, and only the latest is
   * checked. A target whose live topic isn't the type's is dropped with a
   * warning: a type's domain event re-checks only its own live topics, as a
   * user-only target does.
   */
  private begin(type: LiveTopicType, targets: readonly LiveRecheckTarget[]): Recheck[] {
    const ofType = (topic: string): boolean => this.registry.typeOf(topic) === type;
    const own = targets.filter(({ topic }) => topic === undefined || ofType(topic));
    if (own.length < targets.length) {
      this.logger.warn(
        `Live re-check of live topic type "${type.name}" was given ${targets.length - own.length} of ${targets.length} targets whose live topic is not of that type; they are dropped`,
      );
    }

    return own.flatMap((target) => {
      this.subscriptions.markStale(target, ofType, type.name);

      return this.subscribersOf(target, ofType).map(([client, topic]) => this.beginOne(client, topic));
    });
  }

  private beginOne(client: Socket, topic: string): Recheck {
    return { claimed: true, client, ticket: this.subscriptions.beginRecheck(client, topic), topic };
  }

  /**
   * The local sockets a target reaches, each with the live topic to check it
   * on (#1534): one user's sockets on one live topic, every socket on a live
   * topic, or one user's sockets on each live topic of the type they follow.
   * One user's sockets are found from their own room, which holds a few,
   * rather than from a live topic's, which may hold thousands.
   */
  private subscribersOf({ topic, userId }: LiveRecheckTarget, ofType: (topic: string) => boolean): [Socket, string][] {
    if (topic !== undefined) {
      const room = liveTopicRoom(topic);
      const reached =
        userId === undefined
          ? this.socketsIn(room)
          : this.socketsIn(userRoom(userId)).filter(({ rooms }) => rooms.has(room));

      return reached.map((client) => [client, topic]);
    }

    if (userId === undefined) {
      return [];
    }

    return this.socketsIn(userRoom(userId)).flatMap((client) =>
      followedLiveTopics(client)
        .filter(ofType)
        .map((followed): [Socket, string] => [client, followed]),
    );
  }

  /**
   * This api process's sockets in a room (#1534). The adapter's rooms hold
   * socket ids, and one whose socket the namespace no longer holds is passed
   * over. None before `LiveGateway` has attached its namespace.
   */
  private socketsIn(room: string): Socket[] {
    const { namespace } = this;
    if (!namespace) {
      return [];
    }

    return [...(namespace.adapter.rooms.get(room) ?? [])].flatMap((id) => namespace.sockets.get(id) ?? []);
  }

  /**
   * Runs the re-checks a batch of subscribers at a time, each batch taking
   * its turn after every batch already waiting on the api process, so the
   * permission graphs held and the database connections used at once stay
   * bounded however many follow a live topic, and however many re-checks a
   * burst of domain events starts (#1534).
   */
  private async recheckAll(rechecks: readonly Recheck[], unreadable: Unreadable): Promise<void> {
    const bySubscriber = new Map<string, Recheck[]>();
    for (const recheck of rechecks) {
      const { userId }: BaseClientData = recheck.client.data;
      const theirs = bySubscriber.get(userId);
      if (theirs) {
        theirs.push(recheck);
      } else {
        bySubscriber.set(userId, [recheck]);
      }
    }

    const subscribers = [...bySubscriber];
    for (let start = 0; start < subscribers.length; start += LIVE_GRAPH_READ_BATCH_SIZE) {
      const batch = subscribers.slice(start, start + LIVE_GRAPH_READ_BATCH_SIZE);
      await this.inTurn(() => this.recheckBatch(batch, unreadable));
    }
  }

  /**
   * Runs a batch once the batch before it on the api process has settled
   * (#1534). A batch never rejects, but one that did would still let the next
   * take its turn. Every call a batch makes has a deadline, so a batch always
   * settles.
   */
  private inTurn(batch: () => Promise<void>): Promise<void> {
    const turn = this.lastBatch.then(batch);
    this.lastBatch = turn.catch(() => undefined);

    return turn;
  }

  /**
   * One batch: a single read of its subscribers' permissions, then their
   * checks, {@link LIVE_RECHECK_CONCURRENCY} at a time (#1534), each in one of
   * the api process's slots. When the read fails, or misses its deadline,
   * nobody in the batch can be judged: as `unreadable` says, each is
   * dropped as a check that couldn't decide, or kept with a warning for the
   * batch (#1537). Never rejects.
   */
  private async recheckBatch(
    batch: readonly (readonly [string, readonly Recheck[]])[],
    unreadable: Unreadable,
  ): Promise<void> {
    let abilities: Map<string, AppAbility>;
    try {
      abilities = await this.slots.run(() => this.abilities.loadFreshUserAbilities(batch.map(([userId]) => userId)));
    } catch (error) {
      if (unreadable === 'keep') {
        // Warn, not error: nothing is lost, as each is checked again on the next sweep (#1537).
        this.logger.warn(
          `Live re-check could not read the permissions of ${batch.length} subscribers, who keep their live topics until the next sweep: ${describeThrown(error)}`,
        );

        return;
      }

      const dropped = batch.flatMap(([, rechecks]) => rechecks);
      logFailure(
        this.logger,
        `Live re-check could not read the permissions of ${batch.length} subscribers, who leave the live topics it was checking`,
        error,
      );
      await Promise.all(dropped.map((recheck) => this.settle(recheck, { allowed: false, error })));

      return;
    }

    // One queue of the batch's checks, shared by a fixed number of workers. Each takes the next check when its
    // last one is done, so no more run at once than there are workers.
    const queue = batch
      .flatMap(([userId, rechecks]) => rechecks.map((recheck) => ({ ability: abilities.get(userId), recheck })))
      .values();

    const worker = async (): Promise<void> => {
      for (const { ability, recheck } of queue) {
        await this.recheckOne(recheck, ability);
      }
    };

    await Promise.all(Array.from({ length: LIVE_RECHECK_CONCURRENCY }, worker));
  }

  /**
   * Asks the type about one subscriber on one live topic, in one of the api
   * process's slots, then acts on what it answered (#1534). Never rejects:
   * anything that throws before the answer, the check whether the re-check
   * still stands and an answer past the deadline included, counts as a check
   * that couldn't decide, so one subscriber's failure never stops the checks
   * of the others.
   */
  private async recheckOne(recheck: Recheck, ability: AppAbility | undefined): Promise<void> {
    const { client, topic } = recheck;

    let verdict: Verdict;
    try {
      // Gone, or overtaken by a newer re-check or join, while earlier checks ran: the type isn't asked for an answer
      // nobody would act on.
      if (!this.standsOrForget(recheck)) {
        return;
      }

      verdict = { allowed: true, state: await this.slots.run(() => this.authorizeAs(client, topic, ability)) };
    } catch (error) {
      verdict = { allowed: false, error };

      // A refusal is expected. Anything else is logged here, since nothing else reports it: the client is only told
      // the live topic is unavailable.
      if (!isRefusal(error)) {
        logFailure(
          this.logger,
          `Live re-check could not decide, leaving the live topic: socketId=${client.id} topic=${topic}`,
          error,
        );
      }
    }

    await this.settle(recheck, verdict);
  }

  /**
   * Runs the type's check as the socket's subscriber: inside their actor
   * scope, primed with the ability read fresh for them, so the type judges
   * them exactly as it does on a subscribe (#1534). A socket whose actor isn't
   * that user can't be primed, which throws, and so counts as a check that
   * couldn't decide.
   */
  private authorizeAs(client: Socket, topic: string, ability: AppAbility | undefined): Promise<unknown> {
    return this.actorScope.run(client, async () => {
      const { userId }: BaseClientData = client.data;
      if (!ability) {
        throw new Error(`No fresh ability was loaded for the live subscriber: socketId=${client.id}`);
      }

      this.abilities.primeCurrentUser(userId, ability);

      return this.authorize(client, topic);
    });
  }

  /**
   * Whether the re-check may still act on its socket: it is connected and in
   * the live topic's room, and no join and no newer re-check came after the
   * re-check's ticket (#1534), nor a claimed one after the sweep's (#1537).
   * A socket that disconnected, or left the live topic, is sent nothing for
   * it. For such a socket this also forgets what was held about the live
   * topic, so nothing of a closed socket stays behind.
   */
  private standsOrForget({ claimed, client, ticket, topic }: Recheck): boolean {
    if (!client.connected || !client.rooms.has(liveTopicRoom(topic))) {
      this.subscriptions.forget(client, topic);

      return false;
    }

    return claimed
      ? this.subscriptions.mayAct(client, topic, ticket)
      : this.subscriptions.mayActUnclaimed(client, topic, ticket);
  }

  /**
   * Acts on a verdict, and logs a failure to: one subscriber's failure never
   * stops the others' checks (#1534). Never rejects.
   */
  private async settle(recheck: Recheck, verdict: Verdict): Promise<void> {
    try {
      await this.act(recheck, verdict);
    } catch (error) {
      const { client, topic } = recheck;
      logFailure(this.logger, `Live re-check could not act on its answer: socketId=${client.id} topic=${topic}`, error);
    }
  }

  /**
   * Acts on a verdict, unless the re-check no longer stands. From that check
   * to the frame there is no await, so no join, unsubscribe or newer re-check
   * can come between them: a revoke never undoes a newer join, and a socket
   * is never told about a live topic it has left (#1534).
   */
  private async act(recheck: Recheck, verdict: Verdict): Promise<void> {
    const { client, topic } = recheck;
    if (!this.standsOrForget(recheck)) {
      return;
    }

    // The sweep claims its ticket only now it has a verdict, so an older re-check can't undo it (#1537).
    if (!recheck.claimed) {
      this.subscriptions.claimRecheck(client, topic, recheck.ticket);
    }

    if (verdict.allowed) {
      if (this.subscriptions.takeStateChange(client, topic, verdict.state)) {
        const changed: LiveState<unknown> = { topic, state: verdict.state };
        client.emit(LiveEvents.State, changed);
      }

      return;
    }

    // Fails closed either way: the socket is out of the room before it is told why. Both adapters take it out as
    // `leave` is called, so the promise is awaited only after the frame.
    const left = client.leave(liveTopicRoom(topic));
    this.subscriptions.forget(client, topic);

    if (isRefusal(verdict.error)) {
      const code = verdict.error instanceof CodedHttpException ? verdict.error.code : LIVE_TOPIC_NOT_FOUND;
      const revoked: LiveRevoked = { topic, code };
      client.emit(LiveEvents.Revoked, revoked);
      this.logger.debug(`Live re-check revoked: socketId=${client.id} topic=${topic} code=${code}`);
    } else {
      const unavailable: LiveUnavailable = { topic, code: unavailableCode(verdict.error) };
      client.emit(LiveEvents.Unavailable, unavailable);
    }

    await left;
  }
}
