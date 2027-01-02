import { WindowLog } from './window-log.js';

// Four calls in any second, one of them kept for live calls.
const fourASecond = () => new WindowLog({ max: 4, periodMs: 1000, liveReserve: 1 });

const withRecords = (...times: number[]) => {
  const log = fourASecond();

  for (const time of times) {
    log.record(time, 1);
  }

  return log;
};

describe('WindowLog (#1006)', () => {
  it('lets a live call use the whole window and a background call all but the reserve', () => {
    const log = withRecords(0, 0, 0);

    expect(log.readyAt(0, 1, 'background')).toBe(1000);
    expect(log.readyAt(0, 1, 'live')).toBe(0);
  });

  // A bucket refilled at four a second holds almost four again at 999 ms, and
  // would let nearly eight calls into one second.
  it('never lets more than max into any period, where a token bucket would', () => {
    const log = withRecords(0, 0, 0, 0);

    expect(log.readyAt(999, 1, 'live')).toBe(1000);

    expect(log.readyAt(1000, 4, 'live')).toBe(1000);
    log.record(1000, 4);
    expect(log.readyAt(1000, 1, 'live')).toBe(2000);
  });

  it('says when the exact cost fits', () => {
    const log = withRecords(0, 100, 200, 300);

    expect(log.readyAt(300, 2, 'live')).toBe(1100);
  });

  it('answers Infinity for a cost it can never hold', () => {
    const log = fourASecond();

    expect(log.readyAt(0, 5, 'live')).toBe(Infinity);
    expect(log.readyAt(0, 4, 'background')).toBe(Infinity);
  });

  it('narrows but never widens, and keeps a place for background', () => {
    const log = fourASecond();

    log.narrow(2);
    log.narrow(3);

    expect(log.readyAt(0, 1, 'background')).toBe(0);
    expect(log.readyAt(0, 2, 'live')).toBe(0);
    expect(log.readyAt(0, 3, 'live')).toBe(Infinity);

    log.narrow(1);

    expect(log.readyAt(0, 1, 'background')).toBe(0);
  });

  it('never narrows below one call', () => {
    const log = fourASecond();

    log.narrow(0);

    expect(log.readyAt(0, 1, 'live')).toBe(0);
  });

  it('fills to what the upstream reports, and never empties', () => {
    const filled = fourASecond();

    filled.fillTo(0, 1, 500);
    expect(filled.readyAt(0, 1, 'live')).toBe(0);
    filled.record(0, 1);
    expect(filled.readyAt(0, 1, 'live')).toBe(500);

    const halfUsed = withRecords(0, 0);

    halfUsed.fillTo(0, 1, 500);
    expect(halfUsed.readyAt(0, 1, 'live')).toBe(0);
    expect(halfUsed.readyAt(0, 2, 'live')).toBe(500);

    const counted = withRecords(0, 0);

    counted.fillTo(0, 4);
    expect(counted.readyAt(0, 2, 'live')).toBe(0);
    expect(counted.readyAt(0, 3, 'live')).toBe(1000);
  });

  it('an entry that resets sooner than the calls before it frees its place on time', () => {
    const log = withRecords(0);

    log.fillTo(100, 0, 200);

    expect(log.readyAt(100, 1, 'live')).toBe(300);
    expect(log.readyAt(300, 3, 'live')).toBe(300);
    expect(log.readyAt(300, 4, 'live')).toBe(1000);
  });

  // The upstream is then counting over a longer period than it was configured
  // with, and refuses calls until that one resets.
  it('fills until a reset later than its own period', () => {
    const log = fourASecond();

    log.fillTo(100, 0, 5000);

    expect(log.readyAt(100, 1, 'live')).toBe(5100);
    expect(log.readyAt(5100, 4, 'live')).toBe(5100);
  });

  it('fills for its own period when no reset is named', () => {
    const log = fourASecond();

    log.fillTo(100, 0);

    expect(log.readyAt(100, 1, 'live')).toBe(1100);
  });

  describe('a reset later than calls already counted would expire', () => {
    it('holds those calls until the reset', () => {
      const log = withRecords(0, 0, 0, 0);

      log.fillTo(900, 0, 900);

      expect(log.readyAt(900, 1, 'live')).toBe(1800);
      expect(log.readyAt(1800, 4, 'live')).toBe(1800);
    });

    // Two counted here and one that wasn't make the three the upstream counts.
    it('counts none of them twice', () => {
      const log = withRecords(0, 0);

      log.fillTo(900, 1, 900);

      expect(log.readyAt(900, 1, 'live')).toBe(900);
      expect(log.readyAt(900, 2, 'live')).toBe(1800);
    });

    // The upstream may not have counted the newest calls yet.
    it('holds the oldest when more are counted than the upstream says', () => {
      const log = withRecords(0, 500);

      log.fillTo(600, 3, 950);

      expect(log.readyAt(600, 2, 'live')).toBe(600);
      expect(log.readyAt(600, 3, 'live')).toBe(1500);
      expect(log.readyAt(600, 4, 'live')).toBe(1550);
    });

    it('holds part of a cost admitted together', () => {
      const log = fourASecond();
      log.record(0, 3);

      log.fillTo(900, 2, 900);

      expect(log.readyAt(900, 1, 'live')).toBe(900);
      expect(log.readyAt(900, 3, 'live')).toBe(1800);
      expect(log.readyAt(900, 2, 'live')).toBe(1000);
    });
  });

  it('calls already counted keep their own time when no reset is named', () => {
    const log = withRecords(0, 0);

    log.fillTo(500, 1);

    expect(log.readyAt(500, 1, 'live')).toBe(500);
    expect(log.readyAt(500, 2, 'live')).toBe(1000);
    expect(log.readyAt(500, 3, 'live')).toBe(1000);
    expect(log.readyAt(500, 4, 'live')).toBe(1500);
  });

  it('counts a call for its margin past the period', () => {
    const log = new WindowLog({ max: 1, periodMs: 1000, marginMs: 100, liveReserve: 0 });

    log.record(0, 1);

    expect(log.readyAt(0, 1, 'live')).toBe(1100);
    log.fillTo(1100, 0);
    expect(log.readyAt(1100, 1, 'live')).toBe(2200);
  });

  it('is empty once every call in it is a period old', () => {
    const log = withRecords(0);

    expect(log.isEmpty(999)).toBe(false);
    expect(log.isEmpty(1000)).toBe(true);
  });
});
