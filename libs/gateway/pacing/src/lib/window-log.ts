import type { TrafficClass, WindowConfig } from './types.js';

/** Calls the window counts, and when it stops counting them. */
interface Entry {
  cost: number;
  expiresAt: number;
}

/**
 * One window's sliding log: each call it counts stays until it is a period
 * old, and the window's margin with it, so no period of that length ever holds more than `max`, however the
 * upstream counts. A token bucket of the same size can let nearly twice that
 * through (#1006).
 *
 * Every method takes `now`, from `performance.now()`.
 */
export class WindowLog {
  /** How long a call stays counted: the period and the margin. */
  readonly spanMs: number;

  /** Soonest to expire first. */
  private readonly entries: Entry[] = [];

  /** The configured `max`, or less once the upstream has named a lower one. */
  private max: number;

  /** The cost of every entry together. */
  private used = 0;

  constructor(readonly config: WindowConfig) {
    this.max = config.max;
    this.spanMs = config.periodMs + (config.marginMs ?? 0);
  }

  /** When `cost` fits: `now` when it already does, and Infinity when it never can. */
  readyAt(now: number, cost: number, trafficClass: TrafficClass): number {
    const capacity = this.capacity(trafficClass);

    if (cost > capacity) {
      return Infinity;
    }

    this.dropExpired(now);

    let excess = this.used + cost - capacity;
    let readyAt = now;

    for (const entry of this.entries) {
      if (excess <= 0) {
        break;
      }

      excess -= entry.cost;
      readyAt = entry.expiresAt;
    }

    return readyAt;
  }

  record(now: number, cost: number): void {
    this.dropExpired(now);
    this.add(cost, now + this.spanMs);
  }

  /** Lowers `max` to what the upstream named. It never raises it, nor goes below one call. */
  narrow(max: number): void {
    this.max = Math.max(1, Math.min(this.max, max));
  }

  /**
   * Counts as many calls as leave `remaining`, until the upstream starts
   * counting again, even when that is past the window's own period. Calls
   * already counted are among them, so one that would expire sooner is held
   * until then, and none is ever let go early. With no reset named, those keep
   * their own time and only the missing ones are added.
   */
  fillTo(now: number, remaining: number, resetAfterMs?: number): void {
    this.dropExpired(now);

    const counted = this.max - remaining;

    if (resetAfterMs === undefined) {
      this.add(counted - this.used, now + this.spanMs);
      return;
    }

    const resetAt = now + resetAfterMs;
    const missing = counted - this.usedUntil(resetAt);

    this.takeOldest(missing, resetAt);
    this.add(missing, resetAt);
  }

  /**
   * Counts the calls `other` does, each from when it was made, for a window
   * added after them. One that `other` holds for a later reset counts from
   * `now` at the latest.
   */
  countFrom(other: WindowLog, now: number): void {
    for (const { cost, expiresAt } of other.entries) {
      this.add(cost, Math.min(now, expiresAt - other.spanMs) + this.spanMs);
    }

    this.dropExpired(now);
  }

  isEmpty(now: number): boolean {
    this.dropExpired(now);

    return this.entries.length === 0;
  }

  /**
   * How many calls of the class the window holds. The reserve always leaves
   * background calls one place, or a narrowed window would stop them for good.
   */
  private capacity(trafficClass: TrafficClass): number {
    return trafficClass === 'live' ? this.max : this.max - Math.min(this.config.liveReserve, this.max - 1);
  }

  /** The cost of the entries still counted just before `time`. */
  private usedUntil(time: number): number {
    return this.entries.reduce((used, { cost, expiresAt }) => (expiresAt >= time ? used + cost : used), 0);
  }

  /**
   * Takes out up to `cost` of what expires before `time`, oldest first: the
   * newest calls are the ones the upstream may not have counted yet.
   */
  private takeOldest(cost: number, time: number): void {
    let left = cost;

    while (left > 0 && this.entries.length > 0 && this.entries[0].expiresAt < time) {
      const [oldest] = this.entries;
      const taken = Math.min(oldest.cost, left);

      oldest.cost -= taken;
      this.used -= taken;
      left -= taken;

      if (oldest.cost === 0) {
        this.entries.shift();
      }
    }
  }

  /** Counts `cost` until `expiresAt`, in its place: one the upstream resets early expires before calls counted ahead of it. */
  private add(cost: number, expiresAt: number): void {
    if (cost <= 0) {
      return;
    }

    let index = this.entries.length;

    while (index > 0 && this.entries[index - 1].expiresAt > expiresAt) {
      index -= 1;
    }

    this.entries.splice(index, 0, { cost, expiresAt });
    this.used += cost;
  }

  private dropExpired(now: number): void {
    const firstCounted = this.entries.findIndex(({ expiresAt }) => expiresAt > now);
    const expired = this.entries.splice(0, firstCounted === -1 ? this.entries.length : firstCounted);

    for (const { cost } of expired) {
      this.used -= cost;
    }
  }
}
