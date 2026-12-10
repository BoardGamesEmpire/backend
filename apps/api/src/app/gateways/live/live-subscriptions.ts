import type { LiveRecheckTarget } from '@bge/live';
import { liveTopicRoom } from '@bge/live';
import type { BaseClientData } from '@bge/shared';
import { Injectable } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import type { Socket } from 'socket.io';
import { latestLiveFrameArrival } from './live-frame-order';

/**
 * A subscribe between the start of its type's check and its join (#1534). A
 * re-check finds subscribers by their live topic's room, so it can't reach a
 * subscribe that hasn't joined yet. Instead it marks the subscribe stale, and
 * the subscribe authorizes again before it joins: its first answer may have
 * been given before the change the re-check is about.
 */
export interface InFlightSubscribe {
  /** Whether a re-check that covers this subscribe began since its abilities were primed (#1534). */
  stale: boolean;

  readonly topic: string;
  readonly userId: string;
}

/**
 * What a socket holds about one live topic it follows: its latest join, latest re-check and the state last sent
 * (#1534).
 */
interface FollowedLiveTopic {
  /** The sequence number of the socket's latest join of the live topic, 0 for none seen (#1534). */
  joinedAt: number;

  /** The state last sent for the live topic, if any was. Wrapped so a sent `undefined` still counts (#1534). */
  lastSent?: { readonly state: unknown };

  /** The ticket of the latest re-check that began for the socket on the live topic, if one did (#1534). */
  latestTicket?: number;
}

/**
 * One sequence serves join stamps and re-check tickets alike, so the two can be
 * compared: a re-check whose ticket is older than the socket's latest join
 * decided on the subscriber before that join, and must not undo it (#1534).
 */
let sequence = 0;

const nextInSequence = (): number => ++sequence;

/**
 * Each socket's bookkeeping for live topic re-checks (#1534). A subscribe and a
 * re-check of the same subscriber can run at once, each awaiting its type's
 * answer, and the one that answers last must not undo what the newer one
 * decided. Rather than lock each socket, every step is ordered by what is
 * recorded here and checked with no await before it acts:
 *
 * - a re-check marks the subscribes still in flight that it covers, so they
 *   authorize again rather than join on an answer older than the change;
 * - a join and a re-check each take a number from one sequence, so a re-check
 *   acts only if no join and no newer re-check came after it;
 * - the state last sent is kept, so a re-check sends `topic:state` only when the
 *   subscriber's state actually changed.
 *
 * Nothing here grows with the live topics or users the api process has
 * seen. A socket's entries are keyed weakly by the socket, so a closed socket
 * frees them, and it holds one entry per live topic it follows, which the
 * gateway caps. In-flight subscribes are held only while in flight. The
 * re-check record holds one number per live topic type.
 */
@Injectable()
export class LiveSubscriptions {
  private readonly inFlight = new Set<InFlightSubscribe>();

  /** The latest frame arrival number when each live topic type's latest re-check began (#1534). */
  private readonly recheckBegan = new Map<string, number>();

  private readonly sockets = new WeakMap<Socket, Map<string, FollowedLiveTopic>>();

  /**
   * Starts tracking a subscribe to `topic`, a live topic of type `typeName`,
   * whose frame was numbered `arrival` (#1534). The frame's abilities were
   * primed from the cached graph by its guards, before the handler could
   * record the subscribe. A re-check of the type that began in between found
   * the subscriber neither in the room nor in flight, so the subscribe starts
   * stale when a re-check of its type began at or after its frame arrived.
   */
  beginSubscribe(client: Socket, topic: string, typeName: string, arrival: number): InFlightSubscribe {
    const { userId }: BaseClientData = client.data;
    const recheckBegan = this.recheckBegan.get(typeName);
    const subscribe: InFlightSubscribe = {
      stale: recheckBegan !== undefined && recheckBegan >= arrival,
      topic,
      userId,
    };
    this.inFlight.add(subscribe);

    return subscribe;
  }

  /** Stops tracking a subscribe once it has joined, been refused or failed (#1534). Safe to call twice. */
  endSubscribe(client: Socket, subscribe: InFlightSubscribe): void {
    this.inFlight.delete(subscribe);
  }

  /**
   * Marks every in-flight subscribe on this api process that `target` covers as
   * stale, and records that a re-check of `typeName` began now (#1534).
   * Synchronous, so it runs before the re-check's first await and no
   * subscribe can join on an older answer unnoticed. `ofType` keeps a
   * user-only target to the live topics of the type being re-checked. A
   * target naming neither a live topic nor a user covers nothing.
   */
  markStale(target: LiveRecheckTarget, ofType: (topic: string) => boolean, typeName: string): void {
    this.recheckBegan.set(typeName, latestLiveFrameArrival());

    for (const subscribe of this.inFlight) {
      if (covers(target, ofType, subscribe)) {
        subscribe.stale = true;
      }
    }
  }

  /**
   * Stamps the socket's join of `topic` and records `state` as sent with it
   * (#1534). A re-check that began before this join decided on the
   * subscriber before it, so `mayAct` refuses it from now on.
   */
  joined(client: Socket, topic: string, state: unknown): void {
    const followed = perSocket(this.sockets, client);
    followed.set(topic, { ...followed.get(topic), joinedAt: nextInSequence(), lastSent: { state } });
  }

  /**
   * Whether `state` differs from the state last sent to the socket for `topic`,
   * recording it as sent when it does (#1534). A re-check that changed nothing
   * the subscriber sees sends no frame.
   */
  takeStateChange(client: Socket, topic: string, state: unknown): boolean {
    const followed = this.sockets.get(client)?.get(topic);
    if (followed?.lastSent && isDeepStrictEqual(followed.lastSent.state, state)) {
      return false;
    }

    if (followed) {
      followed.lastSent = { state };
    }

    return true;
  }

  /**
   * Starts a re-check of the socket's subscriber on `topic`, and answers its
   * ticket, which becomes the latest (#1534). The ticket is kept only for a
   * live topic the socket follows: one it joined, or whose room it is in. A
   * re-check that lost the race to an unsubscribe then leaves nothing behind,
   * and `mayAct` refuses it.
   */
  beginRecheck(client: Socket, topic: string): number {
    const ticket = nextInSequence();
    const followed = this.sockets.get(client)?.get(topic);
    if (followed) {
      followed.latestTicket = ticket;
    } else if (client.rooms.has(liveTopicRoom(topic))) {
      perSocket(this.sockets, client).set(topic, { joinedAt: 0, latestTicket: ticket });
    }

    return ticket;
  }

  /**
   * Whether the re-check holding `ticket` may still act on the socket's
   * subscriber on `topic` (#1534): its ticket is the latest one, so no newer
   * re-check began and the live topic wasn't forgotten since, and no join came
   * after it. Called with no await before the re-check acts.
   */
  mayAct(client: Socket, topic: string, ticket: number): boolean {
    const followed = this.sockets.get(client)?.get(topic);

    return followed?.latestTicket === ticket && followed.joinedAt < ticket;
  }

  /** Drops what the socket holds about `topic`, once it leaves the live topic's room (#1534). */
  forget(client: Socket, topic: string): void {
    this.sockets.get(client)?.delete(topic);
  }

  /** How many subscribes are in flight on this api process (#1534). */
  inFlightCount(): number {
    return this.inFlight.size;
  }

  /** How many live topics the socket holds an entry for (#1534). */
  heldTopicCount(client: Socket): number {
    return this.sockets.get(client)?.size ?? 0;
  }
}

/** The socket's own map in `bySocket`, made on first use (#1534). */
function perSocket<Value>(bySocket: WeakMap<Socket, Map<string, Value>>, client: Socket): Map<string, Value> {
  const existing = bySocket.get(client);
  if (existing) {
    return existing;
  }

  const created = new Map<string, Value>();
  bySocket.set(client, created);

  return created;
}

/** Whether a re-check of `target` covers an in-flight subscribe (#1534). */
function covers(target: LiveRecheckTarget, ofType: (topic: string) => boolean, subscribe: InFlightSubscribe): boolean {
  if (target.topic !== undefined) {
    return target.topic === subscribe.topic && (target.userId === undefined || target.userId === subscribe.userId);
  }

  return target.userId !== undefined && target.userId === subscribe.userId && ofType(subscribe.topic);
}
