import { PlayRole } from '@bge/database';

/**
 * The sides of a play sent without any: one for each person who played, in the
 * order given (#666). A game master and a spectator are on no side.
 *
 * It is wrong for a cooperative game until someone puts the players on one
 * side. Leaving the sides unknown instead would keep most simple plays out of
 * every count of who played with or against whom.
 */
export function defaultSides<P extends { role: PlayRole }>(players: readonly P[]): P[][] {
  return players.filter(({ role }) => role === PlayRole.Player).map((player) => [player]);
}
