import { LiveEvents } from '@bge/live';
import type { ExecutionContext } from '@nestjs/common';
import { createParamDecorator, Injectable } from '@nestjs/common';
import type { Event, Socket } from 'socket.io';

/** The frames whose order on a socket decides a live topic (#1533). */
const ORDERED_LIVE_FRAMES: ReadonlySet<string> = new Set([LiveEvents.Subscribe, LiveEvents.Unsubscribe]);

/**
 * The place of each subscribe and unsubscribe in the order frames reached the
 * server, keyed by the frame's body as socket.io handed it over (#1533). A
 * signal changes no subscription, so it gets none (#1549). Guards await, so frames
 * reach their handlers in whatever order their guards finish, not the order
 * they were sent. The number is given before any guard runs. Keyed weakly, so
 * a frame leaves nothing here once it is done.
 */
const liveFrameArrivals = new WeakMap<object, number>();

/** Counts arrivals across every socket, so a number is never given twice. */
let liveFrameArrivalCount = 0;

/**
 * The arrival number given last, across every socket (#1534). A frame's
 * abilities are primed when its guards run, so a re-check records this when
 * it begins: a subscribe whose frame arrived at or before that number may
 * hold an ability primed before the re-check, and has to authorize afresh.
 */
export function latestLiveFrameArrival(): number {
  return liveFrameArrivalCount;
}

/** Whether a frame's body can carry an arrival number: only an object can be a WeakMap key (#1533). */
const isNumberable = (body: unknown): body is object => typeof body === 'object' && body !== null;

/** The arrival number `LiveFrameOrder` gave a live frame's body as socket.io handed it over, if it gave one (#1533). */
export const liveFrameArrivalOf = (body: unknown): number | undefined =>
  isNumberable(body) ? liveFrameArrivals.get(body) : undefined;

/**
 * The handler's frame's arrival number (#1533). Read from the body socket.io
 * handed over, since the pipe answers with a new object. The pipe passes a
 * custom parameter through untouched.
 *
 * Nest reads this alongside the body's pipe, not after it, and answers
 * whichever fails first. A body that isn't an object, such as `null`, was
 * never numbered, and the pipe refuses it with a 400. Throwing here would
 * answer it with a 500 first, so it gets `NaN`, which the handler never sees.
 * So does the array Nest makes of a frame's arguments when there are two or
 * more, which `LiveFrameOrder` doesn't number and the pipe refuses too
 * (#1965). Any other object body that reached a handler without a number is a
 * bug, thrown rather than ordered by guess.
 */
export const LiveFrameArrival = createParamDecorator((_data: unknown, context: ExecutionContext): number => {
  const body: unknown = context.switchToWs().getData();
  const arrival = liveFrameArrivalOf(body);
  if (arrival !== undefined) {
    return arrival;
  }

  if (!isNumberable(body) || Array.isArray(body)) {
    return Number.NaN;
  }

  throw new Error('A live frame reached its handler without an arrival number');
});

/** One socket's subscribes and unsubscribes: those not yet done, and the latest about each live topic. */
interface SocketFrames {
  /** The arrival numbers of the frames that reached the server and are not yet done. */
  readonly inFlight: Set<number>;

  /** The arrival number of the latest frame about each live topic that reached its handler. */
  readonly latest: Map<string, number>;
}

/**
 * The order of each socket's subscribes and unsubscribes, so one never undoes what a frame
 * sent after it did (#1533). A frame's guards and a subscribe's type both
 * await, so an older frame can reach its handler, or an older allow can
 * answer, after a later frame was handled.
 *
 * A frame is in flight from the moment it reaches the server until its
 * handler finishes or it is refused: whoever ends it calls `release`. The
 * latest frame about a live topic is kept only while an older frame still in
 * flight could act on that live topic. Once every frame older than it is
 * done, the entry can refuse nothing, since any frame still to come is newer,
 * so it is dropped. A socket's entries therefore last only as long as its
 * oldest frame in flight, not as long as the socket. Kept off `client.data`,
 * which holds only what the handshake established.
 */
@Injectable()
export class LiveFrameOrder {
  private readonly sockets = new WeakMap<Socket, SocketFrames>();

  /**
   * Numbers each subscribe and unsubscribe `client` sends as it arrives, before Nest runs a guard on it.
   * Only a frame with one argument, plus an optional ack, is numbered (#1965): with more, Nest hands
   * the handler and `LiveFrameFilter` an array of them, which could never end a number keyed on the
   * first. Such a frame is refused unnumbered, by the throttle or the pipe.
   */
  watch(client: Socket): void {
    client.use((packet: Event, next) => {
      const [event, body, ack] = packet;
      const oneArgument = packet.length === 2 || (packet.length === 3 && typeof ack === 'function');
      if (ORDERED_LIVE_FRAMES.has(event) && oneArgument && isNumberable(body)) {
        const arrival = ++liveFrameArrivalCount;
        liveFrameArrivals.set(body, arrival);
        this.framesOf(client).inFlight.add(arrival);
      }

      next();
    });
  }

  /**
   * Records a frame about `topic` as the socket's latest, unless a frame sent
   * after it was already handled, in which case it must not act.
   */
  takeTurn(client: Socket, topic: string, arrival: number): boolean {
    const { latest } = this.framesOf(client);
    if ((latest.get(topic) ?? 0) > arrival) {
      return false;
    }

    latest.set(topic, arrival);

    return true;
  }

  /** Whether no frame about `topic` sent after this one has been handled. */
  isLatest(client: Socket, topic: string, arrival: number): boolean {
    return this.sockets.get(client)?.latest.get(topic) === arrival;
  }

  /**
   * Ends a frame, then drops each live topic's entry older than every frame
   * still in flight. Safe to call twice: a handler that throws ends its frame
   * and is then answered by the filter, which ends it too.
   */
  release(client: Socket, arrival: number): void {
    const frames = this.sockets.get(client);
    if (!frames?.inFlight.delete(arrival)) {
      return;
    }

    // A loop, not Math.min(...inFlight), which overflows the stack on a large set (#1965).
    let oldest = Infinity;
    for (const inFlight of frames.inFlight) {
      oldest = Math.min(oldest, inFlight);
    }

    for (const [topic, latest] of frames.latest) {
      if (latest < oldest) {
        frames.latest.delete(topic);
      }
    }
  }

  /** Ends the frame whose body socket.io handed over, if it was numbered: for a frame refused before its handler. */
  releaseBody(client: Socket, body: unknown): void {
    const arrival = liveFrameArrivalOf(body);
    if (arrival !== undefined) {
      this.release(client, arrival);
    }
  }

  /** How many live topics' latest frames the socket's order holds. */
  heldTopicCount(client: Socket): number {
    return this.sockets.get(client)?.latest.size ?? 0;
  }

  private framesOf(client: Socket): SocketFrames {
    const existing = this.sockets.get(client);
    if (existing) {
      return existing;
    }

    const created: SocketFrames = { inFlight: new Set(), latest: new Map() };
    this.sockets.set(client, created);

    return created;
  }
}
