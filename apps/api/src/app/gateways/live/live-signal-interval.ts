import { Injectable } from '@nestjs/common';
import { performance } from 'node:perf_hooks';

/**
 * How soon one user may repeat one signal on one live topic (#1549). Clients
 * are told they may send every 3 seconds. The half second allows for a frame
 * that arrives early: with 3000 ms it would be dropped, the next relay would
 * come 6 seconds after the last, and a typing notice would flicker.
 */
export const LIVE_SIGNAL_INTERVAL_MS = 2_500;

/**
 * The signals relayed or refused lately, so that a repeat inside the interval
 * is dropped and a signal can't crowd the stream every namespace shares
 * (#1549). Kept in memory, per api process: a user with sockets on two
 * processes may be relayed twice in the interval, which does no harm.
 */
@Injectable()
export class LiveSignalInterval {
  /** When each was last claimed, by user, live topic and signal, oldest first. */
  private readonly claimed = new Map<string, number>();

  /**
   * Whether this is the first claim of its user, live topic and signal in the
   * interval, which it then starts. `now` is a monotonic time in
   * milliseconds, so the map stays in time order.
   *
   * A signal is claimed before its type decides it. A refused signal claims
   * too, so a client typing under a host mute is told once an interval. So
   * does one whose check throws, as when the database is down: its error is
   * answered, and the next try waits out the interval. Both are meant.
   */
  claim(userId: string, topic: string, name: string, now: number = performance.now()): boolean {
    this.expire(now);
    // A live topic holds colons itself, so the parts aren't joined by one.
    const key = JSON.stringify([userId, topic, name]);
    if (this.claimed.has(key)) {
      return false;
    }

    // Added at the end, where the latest claim belongs: an expired one of this key has just been removed.
    this.claimed.set(key, now);

    return true;
  }

  /** How many claims are held, none older than the interval at the last claim. */
  heldCount(): number {
    return this.claimed.size;
  }

  /** Removes the expired claims from the front, which keeps the map no larger than the last interval's signals. */
  private expire(now: number): void {
    for (const [key, at] of this.claimed) {
      if (now - at < LIVE_SIGNAL_INTERVAL_MS) {
        return;
      }

      this.claimed.delete(key);
    }
  }
}
