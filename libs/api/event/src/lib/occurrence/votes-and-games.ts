import type { Prisma } from '@bge/database';
import { Action, ResourceType } from '@bge/database';
import type { ScopeComposer } from '@bge/permissions';
import type { LineupGame } from '../lineup/lineup-game';
import { LINEUP_GAME_SELECT, withSuppliers } from '../lineup/lineup-game';
import { AVAILABILITY_VOTE_SLUG, countsAsVoter, voterGrantSelect } from '../vote/vote-grant';

/**
 * The votes and games every occurrence route serves a date with (#560). Read
 * by {@link withVotesAndGames}, which the occurrence service and the live
 * service (#1747) both answer through.
 */
export interface VotesAndGames {
  availabilityVotes: OccurrenceVote[];
  games: LineupGame[];
}

/**
 * The occurrences, each with its availability votes and games, read under
 * the votes' and the games' own ceilings (#560). Every occurrence route
 * answers through here, the writes as well as the reads, but the create:
 * a new occurrence has neither. A host's open, end and reopen answer through
 * here too (#1747).
 *
 * Reading an occurrence, or writing one, is not reading its votes or its
 * games. A friend of the host, or a household guest, reads the event's
 * occurrences but neither of the other two: each vote names the attendee
 * who cast it, and the user behind them, which is who attends the event.
 * Every catalog role that writes an occurrence reads both, but an API key or
 * a plugin can hold the write alone. Embedded in the occurrence, both went
 * to whoever could read or write it. Clipping them inside the `include`
 * would fail open (#559), so each is its own read with its ceiling in the
 * top-level `where`, and is matched to its occurrence here. A caller with no
 * read on votes or games gets `[]` for them.
 *
 * A read route reads them after its occurrences, outside the page's
 * snapshot, since which occurrences to read them for is that read's answer.
 * A vote cast in between can appear; it is one on an occurrence the caller
 * was served. A write reads them before its statement, since the id is in
 * the path. Read after the commit, a failed read would report a write that
 * happened as one that didn't, and a retried update would emit its event,
 * and so write its audit row, a second time.
 *
 * Unbounded, as the embed was: every vote and game on every occurrence
 * given. The page size caps the occurrences, not their votes (#404).
 */
export async function withVotesAndGames<TOccurrence extends { id: string }>(
  db: Prisma.TransactionClient,
  scopeComposer: ScopeComposer,
  occurrences: TOccurrence[],
): Promise<(TOccurrence & VotesAndGames)[]> {
  if (occurrences.length === 0) {
    return [];
  }

  const occurrenceId = { in: occurrences.map((occurrence) => occurrence.id) };

  const [votes, games] = await Promise.all([
    db.eventAvailabilityVote.findMany({
      where: scopeComposer.compose(ResourceType.EventAvailabilityVote, Action.read, { occurrenceId }),
      select: { ...OCCURRENCE_VOTE_SELECT, occurrenceId: true },
      orderBy: OCCURRENCE_VOTE_ORDER,
    }),
    db.eventGame.findMany({
      where: scopeComposer.compose(ResourceType.EventGame, Action.read, { occurrenceId }),
      select: LINEUP_GAME_SELECT,
      orderBy: OCCURRENCE_GAME_ORDER,
    }),
  ]);

  // The suppliers' attendees are read after the games, since the games say
  // whose they are, and under the attendee ceiling, as the offered games'
  // are (#799).
  const namedGames = await withSuppliers(db, scopeComposer, games);

  const votesByOccurrence = groupByOccurrence(votes);
  const gamesByOccurrence = groupByOccurrence(namedGames);

  return occurrences.map((occurrence) => ({
    ...occurrence,
    availabilityVotes: (votesByOccurrence.get(occurrence.id) ?? []).map(toOccurrenceVote),
    games: gamesByOccurrence.get(occurrence.id) ?? [],
  }));
}

/**
 * Each vote as the occurrence routes read it: the response, the attendee who
 * cast it, their user, whether they are still in the event, and whether their
 * event role holds the availability vote (#759), which
 * {@link toOccurrenceVote} turns into the vote's `eligible` mark.
 */
const OCCURRENCE_VOTE_SELECT = {
  id: true,
  attendeeId: true,
  response: true,

  attendee: {
    select: { status: true, removedAt: true, ...voterGrantSelect(AVAILABILITY_VOTE_SLUG) },
  },
} as const satisfies Prisma.EventAvailabilityVoteSelect;

type OccurrenceVoteRow = Prisma.EventAvailabilityVoteGetPayload<{ select: typeof OCCURRENCE_VOTE_SELECT }>;

/**
 * A vote as the occurrence routes serve it: the response, the attendee who
 * cast it and their user, and whether it counts. It counts while its voter
 * is in the event (#551) and their event role holds the availability vote
 * (#759), as in the availability summary; one who left, or whose role lost
 * the vote, keeps the vote, marked as not counting.
 */
export type OccurrenceVote = Omit<OccurrenceVoteRow, 'attendee'> & {
  attendee: Pick<OccurrenceVoteRow['attendee'], 'userId'>;
  eligible: boolean;
};

/** The vote as served, from its row: the voter's state and the date it was grouped under are dropped. */
function toOccurrenceVote({ id, attendeeId, response, attendee }: OccurrenceVoteRow): OccurrenceVote {
  return { id, attendeeId, response, attendee: { userId: attendee.userId }, eligible: countsAsVoter(attendee) };
}

// In the order each attendee first voted. A changed vote keeps its place, and
// `id` breaks ties between votes cast in the same millisecond.
const OCCURRENCE_VOTE_ORDER = [
  { createdAt: 'asc' },
  { id: 'asc' },
] satisfies Prisma.EventAvailabilityVoteOrderByWithRelationInput[];

// In the host's order. `id` breaks ties on `sortOrder`, which defaults to 0,
// as it does for the occurrences themselves.
const OCCURRENCE_GAME_ORDER = [
  { sortOrder: 'asc' },
  { id: 'asc' },
] satisfies Prisma.EventGameOrderByWithRelationInput[];

/**
 * Rows grouped under the occurrence each belongs to, in the order given, each
 * row whole: a lineup game carries its `occurrenceId` wherever it is served
 * (#799), and a vote drops it as it is served ({@link toOccurrenceVote}).
 */
export function groupByOccurrence<TRow extends { occurrenceId: string | null }>(rows: TRow[]): Map<string, TRow[]> {
  const groups = new Map<string, TRow[]>();

  for (const row of rows) {
    if (row.occurrenceId === null) {
      continue;
    }

    const group = groups.get(row.occurrenceId) ?? [];
    group.push(row);
    groups.set(row.occurrenceId, group);
  }

  return groups;
}
