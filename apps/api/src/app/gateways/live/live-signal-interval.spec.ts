import { LiveSignalInterval } from './live-signal-interval';

const USER = 'user-1';
const TOPIC = 'event:event-1:chat';

describe('LiveSignalInterval (#1549)', () => {
  let interval: LiveSignalInterval;

  beforeEach(() => {
    interval = new LiveSignalInterval();
  });

  // A client may send every 3 seconds. The half second is for one that arrives early.
  it('takes one claim in 2.5 seconds, and the next at 2.5 (#1549)', () => {
    expect(interval.claim(USER, TOPIC, 'typing', 1_000)).toBe(true);
    expect(interval.claim(USER, TOPIC, 'typing', 3_499)).toBe(false);
    expect(interval.claim(USER, TOPIC, 'typing', 3_500)).toBe(true);
  });

  it('counts a claim refused inside the interval for nothing (#1549)', () => {
    interval.claim(USER, TOPIC, 'typing', 0);
    interval.claim(USER, TOPIC, 'typing', 2_000);

    expect(interval.claim(USER, TOPIC, 'typing', 2_500)).toBe(true);
  });

  it.each<[string, [string, string, string]]>([
    ['another user', ['user-2', TOPIC, 'typing']],
    ['another live topic', [USER, 'event:event-2:chat', 'typing']],
    ['another signal', [USER, TOPIC, 'waving']],
  ])('claims for %s apart (#1549)', (_what, [userId, topic, name]) => {
    interval.claim(USER, TOPIC, 'typing', 0);

    expect(interval.claim(userId, topic, name, 0)).toBe(true);
    expect(interval.claim(userId, topic, name, 1)).toBe(false);
  });

  // A live topic holds colons itself, so parts joined with one would let two claims share a key.
  it('keeps apart parts that would read alike once joined (#1549)', () => {
    expect(interval.claim('a', 'b:c', 'd', 0)).toBe(true);
    expect(interval.claim('a', 'b', 'c:d', 0)).toBe(true);
    expect(interval.claim('a:b', 'c', 'd', 0)).toBe(true);
  });

  it('holds nothing older than the last interval once a later claim is made (#1549)', () => {
    interval.claim('user-1', TOPIC, 'typing', 0);
    interval.claim('user-2', TOPIC, 'typing', 1_000);
    interval.claim('user-3', TOPIC, 'typing', 2_000);
    expect(interval.heldCount()).toBe(3);

    interval.claim('user-4', TOPIC, 'typing', 3_600);

    // user-1's and user-2's claims have expired; user-3's hasn't.
    expect(interval.heldCount()).toBe(2);
  });

  // A claim made again moves its key behind those made since, or the expired ones behind it would never be reached.
  it('drops expired claims behind one claimed again (#1549)', () => {
    interval.claim('user-1', TOPIC, 'typing', 0);
    interval.claim('user-2', TOPIC, 'typing', 100);
    interval.claim('user-1', TOPIC, 'typing', 2_500);

    interval.claim('user-3', TOPIC, 'typing', 2_600);

    expect(interval.heldCount()).toBe(2);
  });

  it('reads a clock of its own when given no time (#1549)', () => {
    expect(interval.claim(USER, TOPIC, 'typing')).toBe(true);
    expect(interval.claim(USER, TOPIC, 'typing')).toBe(false);
  });
});
