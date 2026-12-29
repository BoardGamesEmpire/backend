/** How long each side of a round is timed for, over as many runs as fill it. */
const WINDOW_MS = 50;

const ROUNDS = 5;

/**
 * How many times longer `run` takes for a length `factor` times as long:
 * about `factor` when time grows in proportion to length, and about its square
 * when time grows with the square. A ratio rather than a time, so a slow or
 * busy machine doesn't decide it.
 *
 * Each side is the fastest of five rounds, taken in turn with the other
 * side's, and each round averages as many runs as fill 50 ms. One run can take
 * well under a millisecond, so a few back to back fit inside one burst from
 * another test worker: CI measured 8 and 9 for cases that measure 3 to 4 when
 * the runner is idle. A window the longer side barely fills once is as unfair
 * the other way: the shorter side averages the fastest runs of a gap between
 * bursts, and the longer one can't fit in it.
 *
 * Time only the code under test. Other work that grows in proportion to length
 * hides the square: a whole chat message whose tokens were resolved in
 * quadratic time measured 24 for a factor of 16, not 256 (#1797).
 */
export function growth(run: (length: number) => unknown, length: number, factor: number): number {
  const timeEach = (n: number): number => {
    const started = performance.now();
    let runs = 0;
    let elapsed: number;
    do {
      run(n);
      runs++;
      elapsed = performance.now() - started;
    } while (elapsed < WINDOW_MS);

    return elapsed / runs;
  };

  let short = Infinity;
  let long = Infinity;
  for (let round = 0; round < ROUNDS; round++) {
    short = Math.min(short, timeEach(length));
    long = Math.min(long, timeEach(length * factor));
  }

  return long / short;
}
