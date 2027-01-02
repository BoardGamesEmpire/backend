import type { LayerConfig, TrafficClass, UpstreamSignal } from './types.js';
import { WindowLog } from './window-log.js';

/**
 * What one layer counts, for one upstream account or for the whole upstream:
 * its windows, its calls in flight, and a block after a 429 (#1006).
 *
 * Every method that takes `now` is given `performance.now()`.
 */
export class Counter {
  private blockedUntil = -Infinity;
  private inFlight = 0;

  /** Shortest period first. There is always one: a layer with no windows is refused. */
  private readonly windows: WindowLog[];

  constructor(readonly layer: LayerConfig) {
    this.windows = layer.windows.map((config) => new WindowLog(config));
    this.sortWindows();
  }

  /** The shortest window's period and margin. Read it each time it's needed: a `limit` can add a shorter window. */
  get shortestSpanMs(): number {
    return this.windows[0].spanMs;
  }

  /** When every window has room for `cost` and no block is in force. Infinity when a window never can. */
  windowsReadyAt(now: number, cost: number, trafficClass: TrafficClass): number {
    return Math.max(now, this.blockedUntil, ...this.windows.map((window) => window.readyAt(now, cost, trafficClass)));
  }

  /** Whether a call of the class may open beside those in flight. Always, when the layer caps none. */
  hasSlot(trafficClass: TrafficClass): boolean {
    const { inFlight } = this.layer;

    if (!inFlight) {
      return true;
    }

    return this.inFlight < (trafficClass === 'live' ? inFlight.max : inFlight.max - inFlight.liveReserve);
  }

  /** Counts an admission: its cost in every window, and one slot whatever its cost. */
  take(now: number, cost: number): void {
    for (const window of this.windows) {
      window.record(now, cost);
    }

    this.inFlight += 1;
  }

  release(): void {
    this.inFlight -= 1;
  }

  observe(now: number, signal: UpstreamSignal): void {
    switch (signal.kind) {
      case 'limit':
        this.applyLimit(now, signal.max, signal.periodMs);
        break;

      case 'remaining':
        this.windowCounting(signal.resetAfterMs).fillTo(now, signal.remaining, signal.resetAfterMs);
        break;

      case 'throttled':
        this.blockedUntil = Math.max(this.blockedUntil, now + (signal.retryAfterMs ?? this.shortestSpanMs));
        break;
    }
  }

  /** Whether dropping the counter would lose no count: empty windows, nothing in flight and no block in force. */
  isIdle(now: number): boolean {
    return this.inFlight === 0 && now >= this.blockedUntil && this.windows.every((window) => window.isEmpty(now));
  }

  /**
   * Narrows the window of that period. With none, adds one, since the upstream
   * has just named a limit the layer didn't know of. It keeps the shortest
   * window's reserve and margin, and counts the calls already made, as far back
   * as the longest window goes.
   */
  private applyLimit(now: number, max: number, periodMs: number): void {
    const known = this.windows.find((window) => window.config.periodMs === periodMs);

    if (known) {
      known.narrow(max);
      return;
    }

    const { liveReserve, marginMs } = this.windows[0].config;

    const added = new WindowLog({ liveReserve, marginMs, max, periodMs });

    added.countFrom(this.windows[this.windows.length - 1], now);
    this.windows.push(added);
    this.sortWindows();
  }

  /**
   * The window a count of the calls left is most likely about: the shortest
   * that could still be counting when it resets, or the longest when none could.
   */
  private windowCounting(resetAfterMs = 0): WindowLog {
    return (
      this.windows.find((window) => window.config.periodMs >= resetAfterMs) ?? this.windows[this.windows.length - 1]
    );
  }

  private sortWindows(): void {
    this.windows.sort((a, b) => a.config.periodMs - b.config.periodMs);
  }
}
