import { writeMoment } from './write-moment';

describe('writeMoment', () => {
  const NOW = new Date('2026-11-26T12:00:00.000Z');

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  // The stamp only orders the entry's writes, so the clock never follows one
  // that runs ahead: a lineup or a calendar date is judged by the real time.
  it.each([
    ['no earlier stamp', null, '2026-11-26T12:00:00.000Z'],
    ['an earlier stamp', '2026-11-26T11:59:59.999Z', '2026-11-26T12:00:00.000Z'],
    ['a stamp of this millisecond', '2026-11-26T12:00:00.000Z', '2026-11-26T12:00:00.001Z'],
    ['a stamp ahead of the clock', '2026-11-26T13:00:00.000Z', '2026-11-26T13:00:00.001Z'],
  ])('%s (#1592)', (_, last, stamp) => {
    expect(writeMoment(last === null ? null : new Date(last))).toEqual({ now: NOW, stamp: new Date(stamp) });
  });
});
