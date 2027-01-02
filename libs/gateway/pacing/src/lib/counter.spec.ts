import { Counter } from './counter.js';
import type { LayerConfig } from './types.js';

const counter = (layer: Partial<LayerConfig> = {}) =>
  new Counter({
    name: 'store',
    per: 'upstream',
    routes: '*',
    windows: [{ max: 10, periodMs: 1000, liveReserve: 3 }],
    ...layer,
  });

/** Ten a second and a hundred a minute, listed longest first. */
const burstAndSustain = () =>
  counter({
    windows: [
      { max: 100, periodMs: 60_000, liveReserve: 0 },
      { max: 10, periodMs: 1000, liveReserve: 0 },
    ],
  });

describe('Counter (#1006)', () => {
  it('is ready when the last of its windows is', () => {
    const both = counter({
      windows: [
        { max: 1, periodMs: 1000, liveReserve: 0 },
        { max: 2, periodMs: 60_000, liveReserve: 0 },
      ],
    });

    both.take(0, 1);
    expect(both.windowsReadyAt(0, 1, 'live')).toBe(1000);

    both.take(1000, 1);
    expect(both.windowsReadyAt(1000, 1, 'live')).toBe(60_000);
  });

  it('keeps in-flight slots for live calls', () => {
    const two = counter({ inFlight: { max: 2, liveReserve: 1 } });

    two.take(0, 1);
    expect(two.hasSlot('background')).toBe(false);
    expect(two.hasSlot('live')).toBe(true);

    two.take(0, 1);
    expect(two.hasSlot('live')).toBe(false);

    two.release();
    expect(two.hasSlot('live')).toBe(true);
  });

  it('has a slot for every call when it caps none', () => {
    const uncapped = counter();

    uncapped.take(0, 10);

    expect(uncapped.hasSlot('background')).toBe(true);
  });

  describe('a 429', () => {
    it('blocks until the retry-after, and for the shortest window without one', () => {
      const named = burstAndSustain();
      named.observe(100, { kind: 'throttled', retryAfterMs: 2500 });
      expect(named.windowsReadyAt(100, 1, 'live')).toBe(2600);

      const unnamed = burstAndSustain();
      unnamed.observe(100, { kind: 'throttled' });
      expect(unnamed.windowsReadyAt(100, 1, 'live')).toBe(1100);
    });

    it('without a retry-after, lasts for the margin too', () => {
      const padded = counter({ windows: [{ max: 4, periodMs: 1000, marginMs: 100, liveReserve: 0 }] });

      padded.observe(0, { kind: 'throttled' });

      expect(padded.windowsReadyAt(0, 1, 'live')).toBe(1100);
    });

    it('a shorter block never cuts a longer one', () => {
      const blocked = counter();

      blocked.observe(0, { kind: 'throttled', retryAfterMs: 5000 });
      blocked.observe(100, { kind: 'throttled', retryAfterMs: 200 });

      expect(blocked.windowsReadyAt(100, 1, 'live')).toBe(5000);
    });

    it('a shorter window a limit added sets the wait of a 429 that names none', () => {
      const learned = counter();

      learned.observe(0, { kind: 'limit', max: 5, periodMs: 200 });
      learned.observe(0, { kind: 'throttled' });

      expect(learned.shortestSpanMs).toBe(200);
      expect(learned.windowsReadyAt(0, 1, 'live')).toBe(200);
    });
  });

  describe('a limit', () => {
    it('narrows the window of its own period, and no other', () => {
      const narrowed = burstAndSustain();

      narrowed.observe(0, { kind: 'limit', max: 20, periodMs: 60_000 });

      expect(narrowed.windowsReadyAt(0, 10, 'live')).toBe(0);
      narrowed.take(0, 10);
      narrowed.take(1000, 10);
      expect(narrowed.windowsReadyAt(2000, 1, 'live')).toBe(60_000);
    });

    it('for a period it has no window for adds one, which counts the calls already made', () => {
      const added = counter();

      added.take(0, 2);
      added.observe(100, { kind: 'limit', max: 3, periodMs: 5000 });

      expect(added.windowsReadyAt(100, 1, 'live')).toBe(100);
      expect(added.windowsReadyAt(100, 2, 'live')).toBe(5000);
    });

    it('a shorter window it adds leaves out the calls older than its period', () => {
      const added = counter();

      added.take(0, 1);
      added.take(400, 1);
      added.observe(600, { kind: 'limit', max: 2, periodMs: 500 });

      expect(added.windowsReadyAt(600, 1, 'live')).toBe(600);
      expect(added.windowsReadyAt(600, 2, 'live')).toBe(900);
    });

    // The shorter window has let go of the first call by then.
    it('a window it adds counts what the longest window does', () => {
      const added = burstAndSustain();

      added.take(0, 1);
      added.observe(2000, { kind: 'limit', max: 1, periodMs: 5000 });

      expect(added.windowsReadyAt(2000, 1, 'live')).toBe(5000);
    });

    // A call held for a reported reset expires later than it would have, which
    // must not make it look like one still to come.
    it('a window it adds counts a call held for a later reset from now at the latest', () => {
      const added = counter();

      added.observe(0, { kind: 'remaining', remaining: 0, resetAfterMs: 8000 });
      added.observe(0, { kind: 'limit', max: 2, periodMs: 5000 });

      expect(added.windowsReadyAt(7999, 1, 'live')).toBe(8000);
      expect(added.windowsReadyAt(8000, 2, 'live')).toBe(8000);
    });

    // The upstream names its own period, and knows nothing of the margin.
    it('narrows a window that has a margin, and leaves the margin on', () => {
      const padded = counter({ windows: [{ max: 4, periodMs: 1000, marginMs: 100, liveReserve: 0 }] });

      padded.observe(0, { kind: 'limit', max: 3, periodMs: 1000 });
      padded.take(0, 3);

      expect(padded.windowsReadyAt(0, 1, 'live')).toBe(1100);
    });

    it("a window it adds has the shortest window's margin", () => {
      const padded = counter({ windows: [{ max: 4, periodMs: 1000, marginMs: 100, liveReserve: 0 }] });

      padded.observe(0, { kind: 'limit', max: 1, periodMs: 5000 });
      padded.take(0, 1);

      expect(padded.windowsReadyAt(0, 1, 'live')).toBe(5100);
    });

    it('an added window smaller than the reserve still leaves a place for background', () => {
      const added = counter();

      added.observe(0, { kind: 'limit', max: 2, periodMs: 500 });

      expect(added.windowsReadyAt(0, 1, 'background')).toBe(0);
      expect(added.windowsReadyAt(0, 2, 'background')).toBe(Infinity);
    });
  });

  // The upstream says when it starts counting again, not which limit it counts.
  describe('a count of the calls left', () => {
    it.each([
      ['the shortest window that holds the reset', 500, 500],
      ['a longer window when the reset is past the shortest', 30_000, 30_000],
      ['the longest window when the reset is past them all', 120_000, 120_000],
      ['the shortest window when no reset is given', undefined, 1000],
    ])('fills %s', (_, resetAfterMs, readyAt) => {
      const filled = burstAndSustain();

      filled.observe(0, { kind: 'remaining', remaining: 0, resetAfterMs });

      expect(filled.windowsReadyAt(0, 1, 'live')).toBe(readyAt);
    });
  });

  it('is idle only with empty windows, no call in flight and no block', () => {
    const used = counter();
    expect(used.isIdle(0)).toBe(true);

    used.take(0, 1);
    used.release();
    expect(used.isIdle(999)).toBe(false);
    expect(used.isIdle(1000)).toBe(true);

    const slow = counter();
    slow.take(0, 1);
    expect(slow.isIdle(1000)).toBe(false);
    slow.release();
    expect(slow.isIdle(1000)).toBe(true);

    const blocked = counter();
    blocked.observe(0, { kind: 'throttled', retryAfterMs: 5000 });
    expect(blocked.isIdle(4999)).toBe(false);
    expect(blocked.isIdle(5000)).toBe(true);
  });
});
