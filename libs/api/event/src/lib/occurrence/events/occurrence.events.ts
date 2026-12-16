import { MutationEvent } from '@bge/actor-context';
import type { EventAvailabilityVote, EventOccurrence } from '@bge/database';
import { ResourceType } from '@bge/database';
import { OccurrenceEvents } from '../constants';

/**
 * Domain mutation events for event occurrences and availability votes (#57
 * emit-site migration).
 *
 * Payloads carry ROW STATE (before/after snapshots) plus listener-facing
 * context fields; the acting actor, source, and correlationId live in CLS and
 * are read at handle time — never on the payload. All events here are audited
 * by default (opt out per class with `@Auditable(false)`); only before/after
 * reach the audit row, so context fields stay out of persistence.
 */

type OccurrenceAddedSnapshot = Readonly<
  Pick<EventOccurrence, 'id' | 'eventId' | 'label' | 'startDate' | 'endDate' | 'location' | 'status' | 'sortOrder'>
>;

export class OccurrenceAddedEvent extends MutationEvent<EventOccurrence> {
  static readonly eventName = OccurrenceEvents.OccurrenceAdded;
  declare readonly before: null;
  declare readonly after: OccurrenceAddedSnapshot;
  readonly subject = ResourceType.EventOccurrence;
  readonly subjectId: string;

  constructor(after: OccurrenceAddedSnapshot, initiatedAt: Date) {
    super(null, after, initiatedAt);
    this.subjectId = after.id;
  }
}

type OccurrenceUpdatedSnapshot = Readonly<Partial<EventOccurrence> & Pick<EventOccurrence, 'id'>>;

/** before/after carry the changed subset only (plus `id`). */
export class OccurrenceUpdatedEvent extends MutationEvent<EventOccurrence> {
  static readonly eventName = OccurrenceEvents.OccurrenceUpdated;
  declare readonly before: OccurrenceUpdatedSnapshot;
  declare readonly after: OccurrenceUpdatedSnapshot;
  readonly subject = ResourceType.EventOccurrence;
  readonly subjectId: string;

  constructor(before: OccurrenceUpdatedSnapshot, after: OccurrenceUpdatedSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

type OccurrenceRemovedSnapshot = Readonly<
  Pick<EventOccurrence, 'id' | 'eventId' | 'label' | 'startDate' | 'endDate' | 'status'>
>;

/**
 * A hard delete of a date (#677), modeled before-only. The snapshot is the row
 * as the delete returned it, so the audit entry keeps what the date was.
 */
export class OccurrenceRemovedEvent extends MutationEvent<EventOccurrence> {
  static readonly eventName = OccurrenceEvents.OccurrenceRemoved;
  declare readonly before: OccurrenceRemovedSnapshot;
  declare readonly after: null;
  readonly subject = ResourceType.EventOccurrence;
  readonly subjectId: string;

  constructor(before: OccurrenceRemovedSnapshot, initiatedAt: Date) {
    super(before, null, initiatedAt);
    this.subjectId = before.id;
  }
}

/** Changed subset (`status`) plus `eventId`, which occurrence-change listeners key off. */
type OccurrenceStatusSnapshot = Readonly<Pick<EventOccurrence, 'id' | 'eventId' | 'status'>>;

/**
 * A status transition (Proposed→Confirmed/Declined, Confirmed→Cancelled).
 * One class serves all three transitions, so there is deliberately NO static
 * `eventName`: the emit site selects the matching `OccurrenceEvents` member
 * from the target status and the audit listener records whichever name was
 * actually emitted.
 */
export class OccurrenceStatusChangedEvent extends MutationEvent<EventOccurrence> {
  declare readonly before: OccurrenceStatusSnapshot;
  declare readonly after: OccurrenceStatusSnapshot;
  readonly subject = ResourceType.EventOccurrence;
  readonly subjectId: string;
  readonly occurrenceLabel: string | null;
  readonly actingUserId: string | null;

  constructor(
    before: OccurrenceStatusSnapshot,
    after: OccurrenceStatusSnapshot,
    /**
     * Context for listeners, kept out of the audit entry: the date's label, and
     * the user who acted, or `null` when the actor is not a user (#802).
     */
    context: { actingUserId: string | null; occurrenceLabel: string | null },
    initiatedAt: Date,
  ) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
    this.occurrenceLabel = context.occurrenceLabel;
    this.actingUserId = context.actingUserId;
  }
}

/** The live columns a date's open, end and reopen change, plus `eventId`, which listeners key off (#1747). */
type OccurrenceLiveSnapshot = Readonly<Pick<EventOccurrence, 'id' | 'eventId' | 'openedAt' | 'endedAt' | 'reopenedAt'>>;

/**
 * A date's {@link OccurrenceLiveSnapshot}, taken from a row that may carry
 * more, so the audit entry keeps the live columns alone (#1747, #1748).
 */
export function liveSnapshotOf(row: Pick<EventOccurrence, keyof OccurrenceLiveSnapshot>): OccurrenceLiveSnapshot {
  const { id, eventId, openedAt, endedAt, reopenedAt } = row;

  return { id, eventId, openedAt, endedAt, reopenedAt };
}

/**
 * How a date's live state changed (#1747): a host's open, end or reopen, or
 * the first check-in to a date nobody has opened, which opens it (#1748). One
 * class serves them all, so there is deliberately NO static `eventName`, as
 * with {@link OccurrenceStatusChangedEvent}: the emit site picks the
 * `OccurrenceEvents` member and the audit listener records whichever name was
 * emitted.
 */
export class OccurrenceLiveChangedEvent extends MutationEvent<EventOccurrence> {
  declare readonly before: OccurrenceLiveSnapshot;
  declare readonly after: OccurrenceLiveSnapshot;
  readonly subject = ResourceType.EventOccurrence;
  readonly subjectId: string;
  readonly occurrenceLabel: string | null;
  readonly actingUserId: string | null;
  readonly via: OccurrenceLiveChangeVia;

  constructor(
    before: OccurrenceLiveSnapshot,
    after: OccurrenceLiveSnapshot,
    /**
     * Context for listeners, kept out of the audit entry: the date's label,
     * the user who acted, or `null` when the actor is not a user (#802), and
     * the way the change came, since only a host's open tells anyone (#1747,
     * #1748).
     */
    context: { actingUserId: string | null; occurrenceLabel: string | null; via: OccurrenceLiveChangeVia },
    initiatedAt: Date,
  ) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
    this.occurrenceLabel = context.occurrenceLabel;
    this.actingUserId = context.actingUserId;
    this.via = context.via;
  }
}

/** The way a date's live state changed: a host's action, or a check-in that made it live (#1747, #1748). */
export type OccurrenceLiveChangeVia = 'host' | 'check_in';

type AvailabilityVoteSnapshot = Readonly<Partial<EventAvailabilityVote> & Pick<EventAvailabilityVote, 'id'>>;

/**
 * Upsert of an EventAvailabilityVote: create-shaped on the first vote
 * (`before === null`, full-row after), update-shaped on a re-vote (changed
 * `response` subset on both sides).
 */
export class AvailabilityVoteSubmittedEvent extends MutationEvent<EventAvailabilityVote> {
  static readonly eventName = OccurrenceEvents.AvailabilityVoteSubmitted;
  declare readonly before: AvailabilityVoteSnapshot | null;
  declare readonly after: AvailabilityVoteSnapshot;
  readonly subject = ResourceType.EventAvailabilityVote;
  readonly subjectId: string;

  constructor(before: AvailabilityVoteSnapshot | null, after: AvailabilityVoteSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}
