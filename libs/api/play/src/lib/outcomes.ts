import { PlayOutcome, PlayStatus } from '@bge/database';

/**
 * What the api answers for an outcome nobody recorded. The database stores
 * null, and the api never answers null, so a client has a value to label and
 * translate (#2007).
 */
export const OUTCOME_NOT_RECORDED = 'NotRecorded';

export interface ResolvedOutcome {
  outcome: PlayOutcome | typeof OUTCOME_NOT_RECORDED;

  /** Whether someone stated it, rather than it being worked out or missing. */
  stated: boolean;
}

/**
 * A play's result as it was recorded, which its outcomes are read from. Scores
 * aren't here: the lowest score wins some games.
 */
export interface RecordedResult {
  sides: readonly {
    id: string;
    outcome: PlayOutcome | null;
    placement: number | null;

    /** Who is on it. The database keeps a side whose last player moved or was removed. */
    players: readonly unknown[];
  }[];

  status: PlayStatus;
}

const FIRST_PLACE = 1;

const NOT_RECORDED: ResolvedOutcome = { outcome: OUTCOME_NOT_RECORDED, stated: false };

/**
 * Whether the placements say who won (#666): the play is completed, two or more
 * sides were in it, at least one came first, and nobody stated an outcome for
 * any side. An unfinished play has no winner yet, and a lone side has nobody to
 * have beaten. A side with nobody on it was not in the play, so it counts for
 * none of this.
 */
function placementsDecide({ sides, status }: RecordedResult): boolean {
  const inPlay = sides.filter(isInPlay);

  return (
    status === PlayStatus.Completed &&
    inPlay.length > 1 &&
    inPlay.some(({ placement }) => placement === FIRST_PLACE) &&
    inPlay.every(({ outcome }) => outcome === null)
  );
}

function isInPlay({ players }: RecordedResult['sides'][number]): boolean {
  return players.length > 0;
}

/**
 * Each side's outcome, by the side's id. A stated outcome stands whatever the
 * play's status. Otherwise, where the placements decide, the sides in first
 * place won and the rest lost, one with no placement included. Nothing is worked
 * out for a side with nobody on it.
 *
 * It is worked out on every read and never stored, so correcting a placement
 * corrects the winner.
 */
export function resolveSideOutcomes(play: RecordedResult): ReadonlyMap<string, ResolvedOutcome> {
  const decided = placementsDecide(play);

  return new Map(
    play.sides.map((side): [string, ResolvedOutcome] => {
      const { id, outcome, placement } = side;

      if (outcome !== null) {
        return [id, { outcome, stated: true }];
      }

      if (!decided || !isInPlay(side)) {
        return [id, NOT_RECORDED];
      }

      return [id, { outcome: placement === FIRST_PLACE ? PlayOutcome.Won : PlayOutcome.Lost, stated: false }];
    }),
  );
}

/**
 * One player's outcome: their own if they were given one, else their side's,
 * from {@link resolveSideOutcomes}. Null for someone who did not play.
 *
 * Throws when the player's side isn't among `sides`, even for a player with an
 * outcome of their own: the caller didn't load the play's sides, which is not
 * the same as an outcome nobody recorded.
 */
export function resolvePlayerOutcome(
  player: { outcome: PlayOutcome | null; sideId: string | null },
  sides: ReadonlyMap<string, ResolvedOutcome>,
): ResolvedOutcome | null {
  if (player.sideId === null) {
    return null;
  }

  const side = sides.get(player.sideId);
  if (side === undefined) {
    throw new Error(`Side ${player.sideId} is not among the outcomes given for its play`);
  }

  return player.outcome === null ? side : { outcome: player.outcome, stated: true };
}
