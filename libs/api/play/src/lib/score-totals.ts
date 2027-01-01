import { PlayScoreMeasure } from '@bge/database';

/** What a side's score parts come to, and whether that is its final score. */
export interface SideTotals {
  /** Whether the parts' total is the final score. Null when either is missing. */
  agrees: boolean | null;

  /** The total of the score parts, or null when there are none. */
  score: number | null;

  /** The total of the time parts in seconds, or null when there are none. */
  time: number | null;
}

/** Which total a part adds to. A new measure doesn't compile until it has one. */
const TOTAL_OF = {
  [PlayScoreMeasure.Score]: 'score',
  [PlayScoreMeasure.Time]: 'time',
} as const satisfies Record<PlayScoreMeasure, keyof SideTotals>;

/** The most decimals a total keeps, and a comparison looks at. */
const DECIMALS = 6;

/**
 * How many digits of a total to trust, before and after the point together. A
 * float holds 15, and adding many of them wears away the last.
 */
const DIGITS = 14;

/**
 * A score or a time as it is answered and compared. Scores can have fractions,
 * and adding them leaves a remainder far below anything a game counts: 0.1 and
 * 0.2 make 0.30000000000000004. The remainder grows with the number, so one of
 * 100 million or more keeps fewer decimals. Whole numbers are never rounded.
 */
function rounded(value: number): number {
  const whole = Math.trunc(Math.abs(value)).toString().length;
  const decimals = Math.min(DECIMALS, Math.max(0, DIGITS - whole));

  // A total just below zero rounds to -0, which prints as "-0" and is not 0 to
  // `Object.is`. Adding 0 turns it into 0 and leaves every other number alone.
  return Number(value.toFixed(decimals)) + 0;
}

/**
 * Each side's totals, by the side's id, for every side given (#2009).
 *
 * Every part counts once, whatever it names: a round, a category, a player,
 * several of them or none. So a play recorded as seven rounds and an end-of-game
 * bonus has one total. Scores and times are totalled apart, and only the scores
 * are compared with the side's final score.
 *
 * A total that differs from the final score is answered and not refused:
 * someone who records both a total for each round and one for each category has
 * counted the play twice, and is shown that. It is worked out on every read and
 * never stored, so correcting a part corrects the total.
 *
 * Throws when a part's side isn't among `sides`: the caller didn't load the
 * play's sides, which is not the same as a side with no parts.
 */
export function scoreTotals(
  sides: readonly { id: string; score: number | null }[],
  parts: readonly { measure: PlayScoreMeasure; sideId: string; value: number }[],
): ReadonlyMap<string, SideTotals> {
  const sums = new Map<string, Pick<SideTotals, 'score' | 'time'>>(
    sides.map(({ id }) => [id, { score: null, time: null }]),
  );

  for (const { measure, sideId, value } of parts) {
    const sum = sums.get(sideId);
    if (sum === undefined) {
      throw new Error(`Side ${sideId} is not among the sides given for its play`);
    }

    const counted = TOTAL_OF[measure];
    sum[counted] = (sum[counted] ?? 0) + value;
  }

  return new Map(
    sides.map(({ id, score: final }): [string, SideTotals] => {
      const sum = sums.get(id);
      const score = sum?.score == null ? null : rounded(sum.score);
      const time = sum?.time == null ? null : rounded(sum.time);

      return [id, { agrees: score === null || final === null ? null : score === rounded(final), score, time }];
    }),
  );
}
