import { PlayOutcome, PlayStatus } from '@bge/database';
import type { RecordedResult } from './outcomes';
import { OUTCOME_NOT_RECORDED, resolvePlayerOutcome, resolveSideOutcomes } from './outcomes';

const { Won, Lost, Drew } = PlayOutcome;
const UNFINISHED = [PlayStatus.InProgress, PlayStatus.Paused, PlayStatus.Abandoned];

const workedOut = (outcome: PlayOutcome) => ({ outcome, stated: false });
const stated = (outcome: PlayOutcome) => ({ outcome, stated: true });
const notRecorded = { outcome: OUTCOME_NOT_RECORDED, stated: false };

/** A play whose sides are named by their place in the list, `0`, `1` and so on, each with one player on it. */
const play = (
  placements: readonly (number | null)[],
  outcomes: readonly (PlayOutcome | null)[] = [],
  status: PlayStatus = PlayStatus.Completed,
): RecordedResult => ({
  sides: placements.map((placement, index) => ({
    id: `${index}`,
    outcome: outcomes[index] ?? null,
    placement,
    players: [{}],
  })),
  status,
});

/** The same play with nobody left on the sides at `emptied`. */
const emptying = (result: RecordedResult, ...emptied: number[]): RecordedResult => ({
  ...result,
  sides: result.sides.map((side, index) => (emptied.includes(index) ? { ...side, players: [] } : side)),
});

const outcomesOf = (result: RecordedResult) => [...resolveSideOutcomes(result).values()];

describe('resolveSideOutcomes (#666, #2007)', () => {
  describe('worked out from placements', () => {
    it.each([
      ['a winner and the rest', [1, 2, 3], [Won, Lost, Lost]],
      ['a tie for first, which shares the win', [1, 1, 3], [Won, Won, Lost]],
      ['only the winner placed', [1, null, null], [Won, Lost, Lost]],
    ])('%s', (_name, placements, expected) => {
      expect(outcomesOf(play(placements))).toEqual(expected.map(workedOut));
    });

    it('follows a corrected placement', () => {
      expect(outcomesOf(play([1, 2]))).toEqual([workedOut(Won), workedOut(Lost)]);
      expect(outcomesOf(play([2, 1]))).toEqual([workedOut(Lost), workedOut(Won)]);
    });
  });

  describe('not recorded', () => {
    it.each([
      ['nobody placed first', [2, 3]],
      ['no placements', [null, null]],
      ['a single side', [1]],
    ])('%s', (_name, placements) => {
      expect(outcomesOf(play(placements))).toEqual(placements.map(() => notRecorded));
    });

    it.each(UNFINISHED)('placements on a play that is %s', (status) => {
      expect(outcomesOf(play([1, 2], [], status))).toEqual([notRecorded, notRecorded]);
    });

    it('has no outcomes for a play with no sides', () => {
      expect(outcomesOf(play([]))).toEqual([]);
    });
  });

  // The database keeps a side when its last player moves or is removed.
  describe('a side with nobody on it, which was not in the play', () => {
    it('leaves a lone side in first place with nobody to have beaten', () => {
      expect(outcomesOf(emptying(play([1, null, null]), 1, 2))).toEqual([notRecorded, notRecorded, notRecorded]);
    });

    it('beats nobody, even in first place', () => {
      expect(outcomesOf(emptying(play([1, 2, 3]), 0))).toEqual([notRecorded, notRecorded, notRecorded]);
    });

    it('neither won nor lost where the other sides did', () => {
      expect(outcomesOf(emptying(play([1, 2, 3]), 2))).toEqual([workedOut(Won), workedOut(Lost), notRecorded]);
    });

    it('stops nothing being worked out with an outcome stated for it', () => {
      expect(outcomesOf(emptying(play([1, 2, null], [null, null, Won]), 2))).toEqual([
        workedOut(Won),
        workedOut(Lost),
        stated(Won),
      ]);
    });
  });

  describe('stated', () => {
    it('keeps a stated draw over a tie for first', () => {
      expect(outcomesOf(play([1, 1], [Drew, Drew]))).toEqual([stated(Drew), stated(Drew)]);
    });

    it('works nothing out for the other sides once one is stated', () => {
      expect(outcomesOf(play([1, 2], [Won, null]))).toEqual([stated(Won), notRecorded]);
      expect(outcomesOf(play([1, 2], [null, Won]))).toEqual([notRecorded, stated(Won)]);
    });

    it('keeps a single side that won, as a cooperative game does', () => {
      expect(outcomesOf(play([null], [Won]))).toEqual([stated(Won)]);
    });

    it.each(UNFINISHED)('keeps an outcome stated on a play that is %s', (status) => {
      expect(outcomesOf(play([1, 2], [Drew, Drew], status))).toEqual([stated(Drew), stated(Drew)]);
    });
  });
});

describe('resolvePlayerOutcome (#666, #2007)', () => {
  const sides = resolveSideOutcomes(play([1, 2]));

  it("follows the player's side", () => {
    expect(resolvePlayerOutcome({ outcome: null, sideId: '0' }, sides)).toEqual(workedOut(Won));
    expect(resolvePlayerOutcome({ outcome: null, sideId: '1' }, sides)).toEqual(workedOut(Lost));
  });

  it("puts a player's own outcome in place of their side's, and still works out the side's", () => {
    expect(resolvePlayerOutcome({ outcome: Lost, sideId: '0' }, sides)).toEqual(stated(Lost));
    expect(sides.get('0')).toEqual(workedOut(Won));
  });

  it('gives none to someone who did not play, whatever outcome comes with them', () => {
    expect(resolvePlayerOutcome({ outcome: null, sideId: null }, sides)).toBeNull();
    expect(resolvePlayerOutcome({ outcome: Won, sideId: null }, sides)).toBeNull();
  });

  it.each([null, Won])(
    "throws when the player's side was not loaded, with an outcome of their own of %s",
    (outcome) => {
      expect(() => resolvePlayerOutcome({ outcome, sideId: 'elsewhere' }, sides)).toThrow('elsewhere');
    },
  );
});
