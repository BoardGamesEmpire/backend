import { PlayScoreMeasure } from '@bge/database';
import { scoreTotals } from './score-totals';

const { Score, Time } = PlayScoreMeasure;

/** Score parts for the side `id`, one for each value. */
const scores = (sideId: string, ...values: number[]) => values.map((value) => ({ measure: Score, sideId, value }));

/** Time parts for the side `id`, one for each value, in seconds. */
const times = (sideId: string, ...values: number[]) => values.map((value) => ({ measure: Time, sideId, value }));

describe('scoreTotals (#2009)', () => {
  it('counts every part once, whatever it was scored for', () => {
    // Two rounds and an end-of-game bonus: one total, not one by round and
    // another by category.
    const totals = scoreTotals([{ id: 'red', score: 35 }], scores('red', 10, 20, 5));

    expect(totals.get('red')).toEqual({ agrees: true, score: 35, time: null });
  });

  it('answers a mismatch, and does not throw', () => {
    const totals = scoreTotals([{ id: 'red', score: 35 }], scores('red', 10, 20));

    expect(totals.get('red')).toEqual({ agrees: false, score: 30, time: null });
  });

  it('totals the parts of a side with no final score, and has nothing to compare', () => {
    const totals = scoreTotals([{ id: 'red', score: null }], scores('red', 10, 20));

    expect(totals.get('red')).toEqual({ agrees: null, score: 30, time: null });
  });

  it.each([null, 0, 35])('has no total for a side with no parts, and nothing to compare a final %s with', (score) => {
    const totals = scoreTotals([{ id: 'red', score }], []);

    expect(totals.get('red')).toEqual({ agrees: null, score: null, time: null });
  });

  it('totals times apart from scores', () => {
    const totals = scoreTotals([{ id: 'red', score: 3 }], [...scores('red', 3), ...times('red', 61.5, 58.5)]);

    expect(totals.get('red')).toEqual({ agrees: true, score: 3, time: 120 });
  });

  it('compares a final score with the score parts alone, so times with no scores have nothing to compare', () => {
    const totals = scoreTotals([{ id: 'red', score: 120 }], times('red', 61.5, 58.5));

    expect(totals.get('red')).toEqual({ agrees: null, score: null, time: 120 });
  });

  it('allows for rounding: 0.1 and 0.2 are 0.3', () => {
    const totals = scoreTotals([{ id: 'red', score: 0.3 }], scores('red', 0.1, 0.2));

    expect(0.1 + 0.2).not.toBe(0.3);
    expect(totals.get('red')).toEqual({ agrees: true, score: 0.3, time: null });
  });

  it('tells two scores apart when they differ by more than rounding', () => {
    const totals = scoreTotals([{ id: 'red', score: 0.3 }], scores('red', 0.1, 0.20001));

    expect(totals.get('red')).toEqual({ agrees: false, score: 0.30001, time: null });
  });

  it('allows for more rounding in a very large score, which holds fewer decimals', () => {
    const parts = scores('red', ...Array.from({ length: 10 }, () => 1_000_000_000.1));
    const added = parts.reduce((total, { value }) => total + value, 0);

    expect(added.toFixed(6)).not.toBe('10000000001.000000');
    expect(scoreTotals([{ id: 'red', score: 10_000_000_001 }], parts).get('red')).toEqual({
      agrees: true,
      score: 10_000_000_001,
      time: null,
    });
  });

  it('tells two whole scores apart however large they are', () => {
    const final = 9_000_000_000_000_000;
    const totals = scoreTotals([{ id: 'red', score: final }], scores('red', final, 1));

    expect(totals.get('red')).toEqual({ agrees: false, score: final + 1, time: null });
  });

  it('totals parts of 0 as 0, which is not the same as no parts', () => {
    const totals = scoreTotals([{ id: 'red', score: 0 }], scores('red', 0, 0));

    expect(totals.get('red')).toEqual({ agrees: true, score: 0, time: null });
  });

  it('answers 0, and never -0, for a total that rounds to zero from below', () => {
    const totals = scoreTotals([{ id: 'red', score: -0 }], scores('red', -0.0000001));

    expect(Object.is(totals.get('red')?.score, 0)).toBe(true);
    expect(totals.get('red')?.agrees).toBe(true);
  });

  it('keeps each side to its own parts, and answers for every side given', () => {
    const totals = scoreTotals(
      [
        { id: 'red', score: 10 },
        { id: 'blue', score: 5 },
        { id: 'green', score: null },
      ],
      [...scores('red', 10), ...scores('blue', 2, 2)],
    );

    expect([...totals]).toEqual([
      ['red', { agrees: true, score: 10, time: null }],
      ['blue', { agrees: false, score: 4, time: null }],
      ['green', { agrees: null, score: null, time: null }],
    ]);
  });

  it("throws when a part's side isn't among the sides given", () => {
    expect(() => scoreTotals([{ id: 'red', score: null }], scores('blue', 1))).toThrow(
      'Side blue is not among the sides given for its play',
    );
  });
});
