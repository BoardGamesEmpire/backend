import { AuthService } from '@bge/auth';
import { DEFAULT_THROTTLER_NAME } from '@bge/feedback';
import type { LiveSubscribed } from '@bge/live';
import {
  LiveEvents,
  liveTopicInvalid,
  liveTopicLimitReached,
  liveTopicNotFound,
  liveTopicRoom,
  MAX_LIVE_TOPICS_PER_SOCKET,
} from '@bge/live';
import type { BaseClientData } from '@bge/shared';
import { HttpException, Logger, UsePipes } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ConnectedSocket, MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { Http } from '@status/codes';
import type { Namespace, Socket } from 'socket.io';
import { AuthenticatedGateway } from '../base/authenticated.gateway';
import { WsFrameScope } from '../base/ws-frame-scope';
import { WsTranslator } from '../base/ws-translator';
import { WsValidationPipe } from '../base/ws-validation.pipe';
import { SubscribeLiveTopicDto, UnsubscribeLiveTopicDto } from './dto/live-topic-frame.dto';
import { LiveTopicRegistry } from './live-topic.registry';
import { SocketLivePublisher } from './socket-live.publisher';

/** What every live topic's room name starts with, so a socket's live topics can be counted among its rooms. */
const LIVE_TOPIC_ROOM_PREFIX = liveTopicRoom('');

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

/** The live handlers' own limit on the `default` tier, in place of the app's (#1533). */
const liveFrameThrottle = (): MethodDecorator =>
  Throttle({ [DEFAULT_THROTTLER_NAME]: { limit: LIVE_FRAMES_PER_WINDOW } });

/**
 * The validation both frames get (#1533). WsValidationPipe leaves a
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
 * The live namespace, where a client follows live topics (#1533). The
 * gateway is the boundary: a socket joins a live topic's room only after the
 * live topic type that owns it allowed the subscriber, and the publisher emits
 * to that room alone, so nothing else hears it.
 *
 * Neither handler carries `@CheckPolicies`. Whether a subscriber may follow a
 * live topic depends on the resource it names, which only its type can judge,
 * so the type decides, as the subscriber (#1533). `PoliciesGuard`, inherited
 * from `AuthenticatedGateway`, lets a handler with no policy through; the
 * session, throttle and frame-scope guards still run on every frame. The
 * throttle counts the live frames against a limit of their own, sized to the
 * cap rather than the app's default.
 */
@WebSocketGateway({
  namespace: 'live',
  cors: { origin: '*', credentials: true },
})
export class LiveGateway extends AuthenticatedGateway {
  protected readonly logger = new Logger(LiveGateway.name);

  /**
   * The generation of each socket's latest frame about each live topic, while
   * a subscribe to it is in flight. A subscribe waits on its type, so an older allow can answer
   * after a later subscribe was refused or an unsubscribe was handled, and
   * joining then would put back a socket the later frame took out (#1533).
   * Kept off `client.data`, which holds only what the handshake established.
   */
  private readonly generations = new WeakMap<Socket, Map<string, number>>();

  /** Counts generations across every socket, so one is never reused once its entry is gone. */
  private generationCount = 0;

  constructor(
    override readonly authService: AuthService,
    frameScope: WsFrameScope,
    private readonly publisher: SocketLivePublisher,
    private readonly registry: LiveTopicRegistry,
    translator: WsTranslator,
  ) {
    super(authService, frameScope, translator);
  }

  /** Authenticates the namespace's connections, then lets the publisher emit to it. */
  override afterInit(namespace: Namespace): void {
    super.afterInit(namespace);
    this.publisher.attach(namespace);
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
   */
  @liveFrameThrottle()
  @UsePipes(liveFramePipe())
  @SubscribeMessage(LiveEvents.Subscribe)
  async subscribe(@ConnectedSocket() client: Socket, @MessageBody() dto: SubscribeLiveTopicDto): Promise<void> {
    const { correlationId, topic } = dto;
    const room = liveTopicRoom(topic);
    const generation = this.markLatest(client, topic);

    try {
      await this.checkAndJoin(client, room, generation, correlationId, topic);
    } finally {
      this.forgetIfLatest(client, topic, generation);
    }
  }

  /**
   * Leaves a live topic's room. A valid unsubscribe is never answered, and a
   * live topic the socket doesn't follow is ignored; one the pipe or a guard
   * refuses is answered on `exception`. It overtakes any subscribe to the same
   * live topic still in flight. The room is always a live topic's, so a client
   * can't use this to leave its `user:` or `session:` room (#1533).
   */
  @liveFrameThrottle()
  @UsePipes(liveFramePipe())
  @SubscribeMessage(LiveEvents.Unsubscribe)
  async unsubscribe(@ConnectedSocket() client: Socket, @MessageBody() dto: UnsubscribeLiveTopicDto): Promise<void> {
    // With no entry, no subscribe's generation is the latest, so every one in flight is overtaken.
    this.generations.get(client)?.delete(dto.topic);
    await client.leave(liveTopicRoom(dto.topic));
    this.logger.debug(`Live unsubscribed: socketId=${client.id} topic=${dto.topic}`);
  }

  /**
   * The subscribe's work: the cap, the type's check, then the join and the
   * answer, unless the socket has gone or a later frame overtook this one.
   */
  private async checkAndJoin(
    client: Socket,
    room: string,
    generation: number,
    correlationId: string,
    topic: string,
  ): Promise<void> {
    // The cap counts the live topics still being subscribed as well as those
    // joined. A subscribe waits on its type before it joins, so counting rooms
    // alone would let subscribes sent together all pass before any of them
    // joined. Counted with no await after `markLatest`, every subscribe sees
    // each earlier one, so joined and pending together never pass the cap,
    // and a join only turns a pending live topic into a joined one (#1533).
    if (!client.rooms.has(room) && this.claimedLiveTopicCount(client, room) >= MAX_LIVE_TOPICS_PER_SOCKET) {
      throw liveTopicLimitReached(MAX_LIVE_TOPICS_PER_SOCKET);
    }

    let state: unknown;
    try {
      state = await this.authorize(client, topic);
    } catch (error) {
      // Overtaken by a later frame about this live topic, whose outcome
      // stands: leaving would undo a later subscribe's join, and answering
      // would contradict its answer (#1533).
      if (!this.isLatest(client, topic, generation)) {
        this.logOvertakenFailure(client, topic, error);
        return;
      }

      // Fails closed: a refused or failed re-subscribe leaves the room the
      // earlier subscribe joined. A no-op for a socket that wasn't in it.
      await client.leave(room);
      throw error;
    }

    // A socket that disconnected while its type was deciding is never joined
    // or answered. socket.io 4.8 already makes `join` a no-op once a socket is
    // cleaned up, but only as an internal detail, and a membership added after
    // the disconnect would keep a closed socket in the room for good. Checked
    // with no await before the join, so nothing can disconnect it in between.
    if (!client.connected) {
      this.logger.debug(`Live subscribe dropped, socket disconnected: socketId=${client.id} topic=${topic}`);
      return;
    }

    // Also checked with no await before the join. A later subscribe or
    // unsubscribe of this live topic decided after this one began, so this
    // older answer is dropped (#1533).
    if (!this.isLatest(client, topic, generation)) {
      this.logger.debug(`Live subscribe overtaken by a later frame: socketId=${client.id} topic=${topic}`);
      return;
    }

    await client.join(room);
    this.logger.debug(`Live subscribed: socketId=${client.id} topic=${topic}`);

    const subscribed: LiveSubscribed<unknown> = { topic, correlationId, state };
    client.emit(LiveEvents.Subscribed, subscribed);
  }

  /**
   * The state the live topic's type gives the subscriber, or the refusal to
   * throw: LIVE_TOPIC_INVALID for a live topic no type parses, one
   * LIVE_TOPIC_NOT_FOUND for every type's not-found, so a subscriber can't
   * tell a missing resource from one they may not read, and the type's own
   * exception as it is (#1533). The subscriber is read from the connection,
   * never from whoever else is acting.
   */
  private async authorize(client: Socket, topic: string): Promise<unknown> {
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

  /** Forgets the subscribe's generation once it is done, unless a later frame has replaced it. */
  private forgetIfLatest(client: Socket, topic: string, generation: number): void {
    if (this.isLatest(client, topic, generation)) {
      this.generations.get(client)?.delete(topic);
    }
  }

  private isLatest(client: Socket, topic: string, generation: number): boolean {
    return this.generations.get(client)?.get(topic) === generation;
  }

  /**
   * Logs the failure of a subscribe a later frame overtook. A refusal, an
   * HTTP exception below 500, is expected, so it stays at debug. Anything
   * else, such as a bug or an outage, is logged as an error, a 5xx HTTP
   * exception included, since the client is never told of it and nothing else
   * would report it (#1533). It uses Nest's `(message, stack)` form, with the
   * error's message in the first argument: nestjs-pino drops an Error passed
   * whole, and drops any argument after the message other than the stack.
   */
  private logOvertakenFailure(client: Socket, topic: string, error: unknown): void {
    if (error instanceof HttpException && error.getStatus() < Http.InternalServerError) {
      this.logger.debug(`Live subscribe refusal overtaken by a later frame: socketId=${client.id} topic=${topic}`);

      return;
    }

    const { message, stack } = error instanceof Error ? error : { message: String(error), stack: undefined };
    this.logger.error(
      `Live subscribe failed unexpectedly, overtaken by a later frame: socketId=${client.id} topic=${topic}: ${message}`,
      stack,
    );
  }

  /** Gives a subscribe its generation and records it as the socket's latest frame about `topic`. */
  private markLatest(client: Socket, topic: string): number {
    const generation = ++this.generationCount;
    const latest = this.generations.get(client) ?? new Map<string, number>();
    latest.set(topic, generation);
    this.generations.set(client, latest);

    return generation;
  }

  /**
   * How many live topics the socket follows or is subscribing to, other than
   * the one in `exceptRoom`: its rooms that are a live topic's, with the live
   * topics a subscribe to is in flight. A live topic both joined and being
   * subscribed again counts once.
   */
  private claimedLiveTopicCount(client: Socket, exceptRoom: string): number {
    const claimed = new Set([...client.rooms].filter((room) => room.startsWith(LIVE_TOPIC_ROOM_PREFIX)));
    for (const topic of this.generations.get(client)?.keys() ?? []) {
      claimed.add(liveTopicRoom(topic));
    }

    claimed.delete(exceptRoom);

    return claimed.size;
  }
}
