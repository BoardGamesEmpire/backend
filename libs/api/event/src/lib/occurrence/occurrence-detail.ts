import type { EventOccurrence } from '@bge/database';
import { serveOccurrencePolicy } from '../policy/policy-ceiling';
import type { OccurrencePolicyRow, OccurrencePolicyView } from '../policy/policy-view';
import type { LiveClock, LiveFields } from './live-state';
import { withLiveState } from './live-state';
import type { VotesAndGames } from './votes-and-games';

/**
 * An occurrence as every occurrence route serves it, reads and writes alike:
 * the shape it had when the votes and games were embedded in it, plus its
 * live state, worked out on read and never stored (#1747).
 */
export type OccurrenceDetail = EventOccurrence &
  LiveFields &
  VotesAndGames & {
    policy: OccurrencePolicyView | null;
  };

/**
 * A date as a write answers with it (#1747): the row it wrote, with its live
 * state worked out on `clock`, its own policy served under the event policy's
 * ceiling (#1211), and the votes and games read for it before the write. The
 * clock is the one the write read in its transaction, so the answer and a
 * read made just after agree.
 */
export function toOccurrenceDetail(
  row: EventOccurrence & { policy: OccurrencePolicyRow | null },
  { availabilityVotes, canReadPolicy, games }: VotesAndGames & { canReadPolicy: boolean },
  clock: LiveClock,
): OccurrenceDetail {
  return {
    ...withLiveState(row, clock),
    policy: serveOccurrencePolicy(row.policy, canReadPolicy),
    availabilityVotes,
    games,
  };
}
