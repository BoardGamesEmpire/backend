import { nextStamp } from './next-stamp';

describe('nextStamp', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-26T12:00:00.000Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ['no earlier stamp', null, '2026-11-26T12:00:00.000Z'],
    ['an earlier stamp', '2026-11-26T11:59:59.999Z', '2026-11-26T12:00:00.000Z'],
    ['a stamp of this millisecond', '2026-11-26T12:00:00.000Z', '2026-11-26T12:00:00.001Z'],
    ['a stamp ahead of the clock', '2026-11-26T13:00:00.000Z', '2026-11-26T13:00:00.001Z'],
  ])('%s (#1592)', (_, last, expected) => {
    expect(nextStamp(last === null ? null : new Date(last))).toEqual(new Date(expected));
  });
});
