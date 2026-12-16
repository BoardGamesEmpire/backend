import type { ThrottleState } from './throttle-decision';
import { decideThrottle } from './throttle-decision';

const SECOND = 1000;
const HOUR = 3_600 * SECOND;
const NOW = 1_800_000_000_000;

/** The wait of each throttle in a row, when the DataGateway names none. */
function fallbackWaits(throttles: number): number[] {
  const waits: number[] = [];
  let previous: ThrottleState | undefined;

  for (let index = 0; index < throttles; index += 1) {
    const decision = decideThrottle(NOW, undefined, previous, 24 * HOUR, 0);
    if (decision.kind !== 'delay') {
      throw new Error('expected a delay');
    }

    waits.push(decision.until - NOW);
    previous = decision.state;
  }

  return waits;
}

describe('decideThrottle (#928)', () => {
  it('delays the first throttle until the wait the DataGateway asked for, and starts the count', () => {
    expect(decideThrottle(NOW, 30 * SECOND, undefined, 24 * HOUR, 0)).toEqual({
      kind: 'delay',
      until: NOW + 30 * SECOND,
      state: { attempt: 0, throttledSince: NOW, throttleCount: 1 },
    });
  });

  it('keeps the first throttle’s time and counts each throttle in a row', () => {
    const later = NOW + 10 * 60 * SECOND;

    expect(
      decideThrottle(later, 30 * SECOND, { attempt: 0, throttledSince: NOW, throttleCount: 3 }, 24 * HOUR, 0),
    ).toEqual({
      kind: 'delay',
      until: later + 30 * SECOND,
      state: { attempt: 0, throttledSince: NOW, throttleCount: 4 },
    });
  });

  // A delay keeps attemptsMade; an attempt that fails and is retried raises it.
  // A state saved under another attempt is from before that failure (#928).
  it('starts the count and the clock again when the state was saved under another attempt', () => {
    const later = NOW + 3 * HOUR;

    expect(
      decideThrottle(later, undefined, { attempt: 0, throttledSince: NOW - 23 * HOUR, throttleCount: 6 }, 24 * HOUR, 1),
    ).toEqual({
      kind: 'delay',
      until: later + 5 * SECOND,
      state: { attempt: 1, throttledSince: later, throttleCount: 1 },
    });
  });

  it('backs off by doubling from 5 seconds when no wait is named, and holds at 5 minutes', () => {
    expect(fallbackWaits(9)).toEqual([5, 10, 20, 40, 80, 160, 300, 300, 300].map((seconds) => seconds * SECOND));
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])(
    'treats a wait of %s as none given, and backs off instead',
    (retryAfterMs) => {
      expect(decideThrottle(NOW, retryAfterMs, undefined, 24 * HOUR, 0)).toMatchObject({
        kind: 'delay',
        until: NOW + 5 * SECOND,
      });
    },
  );

  it('gives up when the wait would end past the first throttle plus the longest throttled wait', () => {
    const since = NOW - 59 * 60 * SECOND;

    expect(
      decideThrottle(NOW, 2 * 60 * SECOND, { attempt: 0, throttledSince: since, throttleCount: 5 }, HOUR, 0),
    ).toEqual({
      kind: 'give-up',
    });
  });

  it('delays a wait that ends exactly at the limit', () => {
    const since = NOW - 59 * 60 * SECOND;

    expect(
      decideThrottle(NOW, 60 * SECOND, { attempt: 0, throttledSince: since, throttleCount: 5 }, HOUR, 0),
    ).toMatchObject({
      kind: 'delay',
    });
  });

  // A wait that alone passes the limit fails at once, instead of delaying a job
  // for days only to fail it when it wakes (#928).
  it('gives up on a first throttle whose wait alone is longer than the limit', () => {
    expect(decideThrottle(NOW, 3 * 24 * HOUR, undefined, 24 * HOUR, 0)).toEqual({ kind: 'give-up' });
  });

  it('gives up when even the backoff would pass a limit shorter than it', () => {
    expect(decideThrottle(NOW, undefined, undefined, 1, 0)).toEqual({ kind: 'give-up' });
  });
});
