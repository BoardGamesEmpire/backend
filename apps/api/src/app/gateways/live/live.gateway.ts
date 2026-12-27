import { AuthService } from '@bge/auth';
import { CodedHttpException } from '@bge/i18n';
import type { LiveSignalVerdict, LiveSubscribed } from '@bge/live';
import {
  isRefusal,
  LIVE_NAMESPACE,
  LIVE_TOPIC_UNAVAILABLE,
  LiveEvents,
  liveSignalInvalid,
  liveTopicInvalid,
  liveTopicLimitReached,
  liveTopicNotFollowed,
  liveTopicNotFound,
  liveTopicRoom,
  liveTopicUnavailable,
  MAX_LIVE_TOPICS_PER_SOCKET,
} from '@bge/live';
import { LivePresenceRecorder } from '@bge/live-emitter';
import { logFailure } from '@bge/logger';
import type { BaseClientData } from '@bge/shared';
import { DEFAULT_THROTTLER_NAME } from '@bge/throttling';
import type { HttpException } from '@nestjs/common';
import { Logger, UseFilters, UsePipes } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ConnectedSocket, MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import type { Namespace, Socket } from 'socket.io';
import { AuthenticatedGateway } from '../base/authenticated.gateway';
import { WsFrameScope } from '../base/ws-frame-scope';
import { WsTranslator } from '../base/ws-translator';
import { WsValidationPipe } from '../base/ws-validation.pipe';
import { isRefused } from '../filters';
import { LiveSignalDto, SubscribeLiveTopicDto, UnsubscribeLiveTopicDto } from './dto/live-topic-frame.dto';
import { LiveFrameArrival, LiveFrameOrder } from './live-frame-order';
import { LiveFrameFilter } from './live-frame.filter';
import { followedLiveTopics } from './live-recheck-targets';
import { LiveRecheck } from './live-recheck.service';
import { LiveSignalInterval } from './live-signal-interval';
import type { InFlightSubscribe } from './live-subscriptions';
import { LiveSubscriptions } from './live-subscriptions';
import { LiveTopicRegistry } from './live-topic.registry';
import { ServerLogsRelay } from './server-logs.relay';
import { SocketLivePublisher } from './socket-live.publisher';

/**
 * How many subscribes, and separately how many unsubscribes, one user may send
 * in a throttle window, across all their sockets (#1533). The app's default of
 * 20 frames per handler is far below the cap. With connection state recovery
 * off (#1536), every reconnect re-subscribes each live topic a socket
 * followed, so the limit allows one socket to re-follow its full cap, with as
 * much again to spare for a second tab or a refusal at the cap. The window
 * stays the app's.
 */
const LIVE_FRAMES_PER_WINDOW = 2 * MAX_LIVE_TOPICS_PER_SOCKET;

/**
 * How many signals one user may send in a throttle window, across all their
 * sockets (#1549): a guard against floods, above what a client typing in
 * several chats sends. The interval, not this, keeps repeats off the stream.
 */
const LIVE_SIGNALS_PER_WINDOW = 120;

/**
 * How many times a subscribe asks its live topic's type before it gives up
 * (#1534). It asks again whenever a re-check began while it waited for an
 * answer, an allow or a refusal, since that answer may be older than the
 * change the re-check is about: a grant can admit a subscriber whose first
 * check refused them. A live topic re-checked that often is answered as
 * unavailable, for the client to try again, rather than checked without end.
 */
const LIVE_SUBSCRIBE_ATTEMPTS = 3;

/** One answer from a live topic's type to a subscribe: the state it allowed, or the refusal (#1534). */
type SubscribeAnswer =
  { readonly allowed: true; readonly state: unknown } | { readonly allowed: false; readonly refusal: HttpException };

/** The subscribe and unsubscribe handlers' own limit on the `default` tier, in place of the app's (#1533). */
const liveFrameThrottle = (): MethodDecorator =>
  Throttle({ [DEFAULT_THROTTLER_NAME]: { limit: LIVE_FRAMES_PER_WINDOW } });

/**
 * The validation every live frame gets (#1533). WsValidationPipe leaves a
 * decorator's catalog marker for WsErrorFilter to translate in the frame's
 * locale (#180). Unlike the search frames, no implicit conversion: it would
 * turn a non-string live topic such as `42` into `'42'` before `IsString` saw
 * it, and a frame that isn't a string must be refused, not guessed at.
 */
const liveFramePipe = (): WsValidationPipe =>
  new WsValidationPipe({
    forbidNonWhitelisted: true,
    transform: true,
    whitelist: true,
    validationError: {
      target: false,
      value: false,
    },
  });

/**
 * The live namespace, where a client follows live topics (#1533) and sends
 * signals on the ones it follows (#1549). The gateway is the boundary: a
 * socket joins a live topic's room only after the live topic type that owns it
 * allowed the subscriber, and the publisher emits to that room alone, so
 * nothing else hears it.
 *
 * No handler carries `@CheckPolicies`. Whether a subscriber may follow a live
 * topic, or send a signal on one, depends on the resource it names, which only
 * its type can judge, so the type decides, as the subscriber (#1533, #1549).
 * `PoliciesGuard`, inherited from `AuthenticatedGateway`, lets a handler with
 * no policy through; the session, throttle and frame-scope guards still run on
 * every frame. The throttle counts the live frames against limits of their
 * own: subscribes and unsubscribes sized to the cap rather than the app's
 * default, and signals to a flood's worth.
 *
 * `LiveFrameOrder` keeps each socket's subscribes and unsubscribes in the order
 * it sent them. Every frame it numbers is ended once: by its handler, or, when a guard or the pipe
 * refuses it first, by `LiveFrameFilter`, bound here in place of
 * `WsErrorFilter`.
 *
 * A subscriber's access can change while they follow a live topic, and
 * `LiveRecheck` then checks them again (#1534). A subscribe that such a
 * re-check raced asks its type again before it joins, and every join and
 * leave is recorded in `LiveSubscriptions`, so a re-check and a subscribe
 * never undo one another.
 */
@WebSocketGateway({ namespace: LIVE_NAMESPACE })
@UseFilters(LiveFrameFilter)
export class LiveGateway extends AuthenticatedGateway {
  protected readonly logger = new Logger(LiveGateway.name);

  /**
   * The arrival number of the subscribe in flight to each live topic, per
   * socket, which the cap counts as taken. Cleared when that subscribe is done
   * or a later frame about its live topic is handled.
   */
  private readonly pendingSubscribes = new WeakMap<Socket, Map<string, number>>();

  constructor(
    override readonly authService: AuthService,
    frameScope: WsFrameScope,
    private readonly order: LiveFrameOrder,
    private readonly presence: LivePresenceRecorder,
    private readonly publisher: SocketLivePublisher,
    private readonly recheck: LiveRecheck,
    private readonly registry: LiveTopicRegistry,
    private readonly serverLogs: ServerLogsRelay,
    private readonly signalInterval: LiveSignalInterval,
    private readonly subscriptions: LiveSubscriptions,
    translator: WsTranslator,
  ) {
    super(authService, frameScope, translator);
  }

  /**
   * Authenticates the namespace's connections, then lets the publisher emit to
   * it (#1533), the re-check find its sockets (#1534), presence record who
   * follows which live topic from its rooms (#1538) and the server's log
   * records reach the sockets that follow them (#876).
   */
  override afterInit(namespace: Namespace): void {
    super.afterInit(namespace);
    this.publisher.attach(namespace);
    this.recheck.attach(namespace);
    this.presence.attach(namespace);
    this.serverLogs.attach(namespace);
  }

  /** Numbers the connection's subscribes and unsubscribes as they arrive, so their handlers can tell their order (#1533). */
  override handleConnection(client: Socket): void {
    super.handleConnection(client);
    this.order.watch(client);
  }

  /**
   * Joins the socket to a live topic's room once its type allows the
   * subscriber, and answers `topic:subscribed` with the state the type gave.
   * A refusal is thrown for `WsErrorFilter` to answer on `exception` with the
   * frame's correlation id (#1533).
   *
   * Subscribing again to a live topic the socket already follows checks it
   * again and answers with fresh state. That live topic is already counted, so
   * it is never refused for the cap. If the handler's check fails, refused or
   * thrown, the socket leaves the room before the error is answered, so the
   * refusal the client receives means its subscription is gone. A refusal by
   * a guard or the pipe comes before the handler and changes nothing.
   *
   * A subscribe overtaken by a later frame about the same live topic neither
   * joins, leaves nor answers, whether its type allowed, refused or threw: the
   * later frame's outcome stands, as `LiveEvents.Subscribe` tells a client.
   * Later means sent later, and overtaken means the later frame reached its
   * handler first. A subscribe that reaches its handler after a later frame
   * was handled is overtaken before it starts, however long its guards took.
   * One whose type decides while the later frame is still in its guards acts
   * on that and answers, and the later frame then does what it does.
   *
   * A subscribe never joins on an answer older than a re-check of its live
   * topic (#1534). When one began after the subscribe's abilities were
   * primed, the type is asked again, about the subscriber's permissions as
   * read fresh. A live topic re-checked during every attempt is refused as
   * LIVE_TOPIC_UNAVAILABLE, and the client subscribes again.
   */
  @liveFrameThrottle()
  @UsePipes(liveFramePipe())
  @SubscribeMessage(LiveEvents.Subscribe)
  async subscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: SubscribeLiveTopicDto,
    @LiveFrameArrival() arrival: number,
  ): Promise<void> {
    try {
      await this.subscribeInTurn(client, dto, arrival);
    } finally {
      this.order.release(client, arrival);
    }
  }

  /**
   * Leaves a live topic's room. A valid unsubscribe is never answered, and a
   * live topic the socket doesn't follow is ignored; one the pipe or a guard
   * refuses is answered on `exception`. It overtakes any subscribe to the same
   * live topic sent before it and still in flight when it is handled. One
   * that reaches its handler after a later subscribe was handled does
   * nothing, since that subscribe's outcome stands. The room is always a live
   * topic's, so a client can't use this to leave its `user:` or `session:`
   * room (#1533).
   */
  @liveFrameThrottle()
  @UsePipes(liveFramePipe())
  @SubscribeMessage(LiveEvents.Unsubscribe)
  async unsubscribe(
    @ConnectedSocket() client: Socket,
    @MessageBody() dto: UnsubscribeLiveTopicDto,
    @LiveFrameArrival() arrival: number,
  ): Promise<void> {
    try {
      await this.unsubscribeInTurn(client, dto.topic, arrival);
    } finally {
      this.order.release(client, arrival);
    }
  }

  /**
   * A short-lived notice to the others following a live topic, such as that
   * the sender is typing (#1549). Nothing is written to the database, and only
   * a refusal is answered. In order: the live topic has a type, the type takes
   * a signal of this name, and the socket follows the live topic, which is its
   * own state and says nothing of it. A repeat inside the interval is then
   * dropped, with nothing asked of its type. The type decides the rest as the
   * sender, since following the live topic says only that they could read it
   * when they subscribed.
   *
   * A signal is not numbered by `LiveFrameOrder`: it changes no subscription,
   * so it can neither overtake a subscribe nor be overtaken.
   */
  @Throttle({ [DEFAULT_THROTTLER_NAME]: { limit: LIVE_SIGNALS_PER_WINDOW } })
  @UsePipes(liveFramePipe())
  @SubscribeMessage(LiveEvents.Signal)
  async signal(@ConnectedSocket() client: Socket, @MessageBody() dto: LiveSignalDto): Promise<void> {
    const { name, topic } = dto;
    const resolved = this.registry.resolve(topic);
    if (!resolved) {
      throw liveTopicInvalid();
    }

    const { signals } = resolved.type;
    if (!signals?.names.includes(name)) {
      throw liveSignalInvalid();
    }

    const room = liveTopicRoom(topic);
    if (!client.rooms.has(room)) {
      throw liveTopicNotFollowed();
    }

    const { actor, sessionId, userId }: BaseClientData = client.data;
    if (!this.signalInterval.claim(userId, topic, name)) {
      return;
    }

    const verdict: LiveSignalVerdict = await signals.decide({
      name,
      params: resolved.params,
      subscriber: { actor, sessionId, userId },
    });

    if (verdict.outcome === 'refuse') {
      throw verdict.refusal === 'not-found' ? liveTopicNotFound() : verdict.refusal;
    }

    if (verdict.outcome === 'drop') {
      return;
    }

    // Checked with no await before the emit: the socket may have unsubscribed, been taken out by a re-check, or gone
    // while its type decided. A socket being refused is still connected while its `auth:error` flushes (#1535).
    if (!client.connected || isRefused(client) || !client.rooms.has(room)) {
      this.logger.debug(`Live signal dropped, socket no longer follows: socketId=${client.id} topic=${topic}`);

      return;
    }

    this.publisher.relay(topic, verdict.frame, verdict.data, userId);
  }

  /** The subscribe, once it has its turn: recorded as pending for the cap while it is checked and joined. */
  private async subscribeInTurn(client: Socket, dto: SubscribeLiveTopicDto, arrival: number): Promise<void> {
    const { correlationId, topic } = dto;
    if (!this.order.takeTurn(client, topic, arrival)) {
      this.logger.debug(`Live subscribe overtaken by a later frame: socketId=${client.id} topic=${topic}`);
      return;
    }

    const pending = this.socketMap(this.pendingSubscribes, client);
    pending.set(topic, arrival);

    try {
      await this.checkAndJoin(client, arrival, correlationId, topic);
    } finally {
      if (pending.get(topic) === arrival) {
        pending.delete(topic);
      }
    }
  }

  /** The unsubscribe, once it has its turn. */
  private async unsubscribeInTurn(client: Socket, topic: string, arrival: number): Promise<void> {
    if (!this.order.takeTurn(client, topic, arrival)) {
      this.logger.debug(`Live unsubscribe overtaken by a later frame: socketId=${client.id} topic=${topic}`);
      return;
    }

    // An earlier subscribe still in flight is overtaken, so it no longer counts toward the cap.
    this.pendingSubscribes.get(client)?.delete(topic);
    await this.leave(client, topic);
    this.logger.debug(`Live unsubscribed: socketId=${client.id} topic=${topic}`);
  }

  /**
   * The subscribe's work: the cap, then the type's check and the join, during
   * which the subscribe is recorded as in flight, so a re-check that begins
   * meanwhile can mark it (#1534).
   */
  private async checkAndJoin(client: Socket, arrival: number, correlationId: string, topic: string): Promise<void> {
    // The cap counts the live topics still being subscribed as well as those
    // joined. A subscribe waits on its type before it joins, so counting rooms
    // alone would let subscribes sent together all pass before any of them
    // joined. Counted with no await after the subscribe is recorded as
    // pending, every subscribe sees each earlier one, so joined and pending
    // together never pass the cap, and a join only turns a pending live topic
    // into a joined one (#1533).
    if (
      !client.rooms.has(liveTopicRoom(topic)) &&
      this.claimedLiveTopicCount(client, topic) >= MAX_LIVE_TOPICS_PER_SOCKET
    ) {
      throw liveTopicLimitReached(MAX_LIVE_TOPICS_PER_SOCKET);
    }

    const type = this.registry.typeOf(topic);
    if (!type) {
      throw liveTopicInvalid();
    }

    const subscribe = this.subscriptions.beginSubscribe(client, topic, type.name, arrival);
    try {
      await this.authorizeAndJoin(client, arrival, correlationId, subscribe);
    } finally {
      this.subscriptions.endSubscribe(client, subscribe);
    }
  }

  /**
   * Asks the type, then joins and answers, unless the socket has gone or a
   * later frame overtook this one (#1533). Asks again when a re-check began
   * while it waited, as {@link LIVE_SUBSCRIBE_ATTEMPTS} says (#1534).
   */
  private async authorizeAndJoin(
    client: Socket,
    arrival: number,
    correlationId: string,
    subscribe: InFlightSubscribe,
  ): Promise<void> {
    const { topic } = subscribe;
    let state: unknown;
    try {
      for (let attempt = 1; ; attempt++) {
        const answer = await this.answerOnce(client, subscribe);

        // Read with no await after the answer, and none from here to the
        // join. A re-check that begins from now on finds the socket in the
        // room and checks it there; one that began during the wait marked
        // this subscribe, whose answer may be older than the change (#1534).
        if (!subscribe.stale) {
          if (!answer.allowed) {
            throw answer.refusal;
          }

          state = answer.state;
          break;
        }

        if (attempt === LIVE_SUBSCRIBE_ATTEMPTS) {
          throw liveTopicUnavailable();
        }

        this.logger.debug(`Live subscribe authorizing again after a re-check: socketId=${client.id} topic=${topic}`);
      }
    } catch (error) {
      // Overtaken by a later frame about this live topic, whose outcome
      // stands: leaving would undo a later subscribe's join, and answering
      // would contradict its answer (#1533).
      if (!this.order.isLatest(client, topic, arrival)) {
        this.logOvertakenFailure(client, topic, error);
        return;
      }

      // Fails closed: a refused or failed re-subscribe leaves the room the
      // earlier subscribe joined. A no-op for a socket that wasn't in it.
      await this.leave(client, topic);
      throw error;
    }

    // A socket that disconnected while its type was deciding is never joined
    // or answered. socket.io 4.8 already makes `join` a no-op once a socket is
    // cleaned up, but only as an internal detail, and a membership added after
    // the disconnect would keep a closed socket in the room for good. Checked
    // with no await before the join, so nothing can disconnect it in between.
    // A socket being refused is still connected while its `auth:error`
    // flushes, and has left its rooms, so it is not joined to a new one
    // either (#1535).
    if (!client.connected || isRefused(client)) {
      this.logger.debug(`Live subscribe dropped, socket disconnected: socketId=${client.id} topic=${topic}`);
      return;
    }

    // Also checked with no await before the join. A later subscribe or
    // unsubscribe of this live topic was handled while this one's type
    // decided, so this older answer is dropped (#1533).
    if (!this.order.isLatest(client, topic, arrival)) {
      this.logger.debug(`Live subscribe overtaken by a later frame: socketId=${client.id} topic=${topic}`);
      return;
    }

    // The join is recorded before its promise is awaited: both adapters put
    // the socket in the room as `join` is called, so a re-check that begins
    // during the await already finds it there, and must find the join older
    // than itself, not newer (#1534).
    this.subscriptions.joined(client, topic, state);
    try {
      await client.join(liveTopicRoom(topic));
    } catch (error) {
      // The client is told the subscribe failed, so nothing of the join stays.
      await this.leave(client, topic);
      throw error;
    }

    this.logger.debug(`Live subscribed: socketId=${client.id} topic=${topic}`);

    const subscribed: LiveSubscribed<unknown> = { topic, correlationId, state };
    client.emit(LiveEvents.Subscribed, subscribed);
  }

  /**
   * {@link authorizeOnce}, with a refusal answered rather than thrown, so the
   * subscribe can tell whether a re-check marked it while it was refused as
   * well as while it was allowed (#1534). A check that couldn't decide still
   * throws: asking again wouldn't change it.
   */
  private async answerOnce(client: Socket, subscribe: InFlightSubscribe): Promise<SubscribeAnswer> {
    try {
      return { allowed: true, state: await this.authorizeOnce(client, subscribe) };
    } catch (error) {
      if (isRefusal(error)) {
        return { allowed: false, refusal: error };
      }

      throw error;
    }
  }

  /**
   * One answer from the live topic's type, judged on the abilities primed for
   * the frame, as a REST request is. A subscribe that a re-check marked has
   * abilities that may be older than the change, so its subscriber is judged
   * on permissions read fresh instead (#1534). The mark is cleared before the
   * type is asked, so one found afterwards was made while it answered.
   */
  private authorizeOnce(client: Socket, subscribe: InFlightSubscribe): Promise<unknown> {
    const { stale, topic } = subscribe;
    subscribe.stale = false;

    return stale ? this.recheck.authorizeFresh(client, topic) : this.recheck.authorize(client, topic);
  }

  /**
   * Takes the socket out of a live topic's room, and drops what the live
   * namespace held about it there, so a re-check still under way finds
   * nothing to act on (#1534). A no-op for a socket that wasn't in the room.
   */
  private async leave(client: Socket, topic: string): Promise<void> {
    this.subscriptions.forget(client, topic);
    await client.leave(liveTopicRoom(topic));
  }

  /**
   * Logs the failure of a subscribe a later frame overtook. A refusal is
   * expected, so it stays at debug (#1533), and so does a subscribe that gave
   * up because re-checks kept marking it: contention, not a fault (#1534).
   * Anything else, such as a bug or an outage, is logged as an error, a 5xx
   * HTTP exception included, since the client is never told of it and
   * nothing else would report it (#1533).
   */
  private logOvertakenFailure(client: Socket, topic: string, error: unknown): void {
    if (isRefusal(error)) {
      this.logger.debug(`Live subscribe refusal overtaken by a later frame: socketId=${client.id} topic=${topic}`);

      return;
    }

    if (error instanceof CodedHttpException && error.code === LIVE_TOPIC_UNAVAILABLE) {
      this.logger.debug(`Live subscribe gave up, overtaken by a later frame: socketId=${client.id} topic=${topic}`);

      return;
    }

    logFailure(
      this.logger,
      `Live subscribe failed unexpectedly, overtaken by a later frame: socketId=${client.id} topic=${topic}`,
      error,
    );
  }

  /** The socket's own map in `perSocket`, made on first use. */
  private socketMap(perSocket: WeakMap<Socket, Map<string, number>>, client: Socket): Map<string, number> {
    const existing = perSocket.get(client);
    if (existing) {
      return existing;
    }

    const created = new Map<string, number>();
    perSocket.set(client, created);

    return created;
  }

  /**
   * How many live topics the socket follows or is subscribing to, other than
   * `exceptTopic`: those whose rooms it is in, with the live topics a
   * subscribe to is in flight. A live topic both joined and being subscribed
   * again counts once.
   */
  private claimedLiveTopicCount(client: Socket, exceptTopic: string): number {
    const claimed = new Set([...followedLiveTopics(client), ...(this.pendingSubscribes.get(client)?.keys() ?? [])]);
    claimed.delete(exceptTopic);

    return claimed.size;
  }
}
