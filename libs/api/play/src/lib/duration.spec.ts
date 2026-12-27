import { playDuration } from './duration';

describe('playDuration (#2007)', () => {
  it.each([
    ['totals every sitting', [90, 45], 135],
    ['totals the lengths it has when one was not recorded', [90, null], 90],
    ['keeps a recorded length of 0', [0], 0],
    ['is not recorded when no sitting has a length', [null, null], null],
    ['is not recorded for no sittings', [], null],
  ])('%s', (_name, lengths, expected) => {
    expect(playDuration(lengths.map((durationMinutes) => ({ durationMinutes })))).toBe(expected);
  });
});
