import { MutationEvent } from '@bge/actor-context';
import type { EventGame, EventGameNomination, EventGameVote } from '@bge/database';
import { ResourceType } from '@bge/database';
import type { LineupRemovalReason } from '@bge/notifications-service';
import { NominationEvent } from '../constants';

/**
 * Domain mutation events for game nominations, votes, and event-game rows
 * (#57 emit-site migration).
 *
 * Payloads carry ROW STATE (before/after snapshots) plus listener-facing
 * context fields; the acting actor, source, and correlationId live in CLS and
 * are read at handle time. The one exception is the acting user's id on
 * {@link NominationCreatedEvent}, {@link GameAddedToEventEvent} and
 * {@link GameRemovedFromEventEvent}, a context field for the listener that
 * spares them the notification, as the attendee events carry it (#769,
 * #1781, #1783). All events here are audited by default (opt out per class with
 * `@Auditable(false)`); only before/after reach the audit row, so context
 * fields stay out of persistence.
 */

type NominationCreatedSnapshot = Readonly<
  Pick<
    EventGameNomination,
    | 'id'
    | 'eventId'
    | 'occurrenceId'
    | 'platformGameId'
    | 'nominatedById'
    | 'suppliedFromId'
    | 'status'
    | 'votingDeadline'
  >
>;

export class NominationCreatedEvent extends MutationEvent<EventGameNomination> {
  static readonly eventName = NominationEvent.NominationCreated;
  declare readonly before: null;
  declare readonly after: NominationCreatedSnapshot;
  readonly subject = ResourceType.EventGameNomination;
  readonly subjectId: string;

  constructor(
    after: NominationCreatedSnapshot,
    /**
     * The user who nominated, left out of the notification (#1783). `null`
     * when the actor is not a user. Context for listeners, not audited.
     */
    public readonly actingUserId: string | null,
    initiatedAt: Date,
  ) {
    super(null, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/** Changed subset (`status`) plus `eventId` for listeners. */
type NominationStatusSnapshot = Readonly<Pick<EventGameNomination, 'id' | 'eventId' | 'status'>>;

export class NominationWithdrawnEvent extends MutationEvent<EventGameNomination> {
  static readonly eventName = NominationEvent.NominationWithdrawn;
  declare readonly before: NominationStatusSnapshot;
  declare readonly after: NominationStatusSnapshot;
  readonly subject = ResourceType.EventGameNomination;
  readonly subjectId: string;

  constructor(before: NominationStatusSnapshot, after: NominationStatusSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/** Changed subset (`status`) plus the row fields resolution listeners key off. */
type NominationResolvedSnapshot = Readonly<Pick<EventGameNomination, 'id' | 'eventId' | 'platformGameId' | 'status'>>;

/** A nomination left the Open/AwaitingApproval state (vote resolution or host decision). */
export class NominationResolvedEvent extends MutationEvent<EventGameNomination> {
  static readonly eventName = NominationEvent.NominationResolved;
  declare readonly before: NominationResolvedSnapshot;
  declare readonly after: NominationResolvedSnapshot;
  readonly subject = ResourceType.EventGameNomination;
  readonly subjectId: string;

  constructor(
    before: NominationResolvedSnapshot,
    after: NominationResolvedSnapshot,
    /** EventGame row created by this resolution, when it passed — context, not nomination row state. */
    public readonly elevatedToEventGameId: string | null,
    initiatedAt: Date,
  ) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * A nomination paused because the attendee supplying its game is out of the
 * event (#551), or removed the game from their collection (#1221). Its own
 * name, apart from {@link NominationResumedEvent}, so the audit notifier's
 * per-name dedupe cannot mask one behind the other.
 */
export class NominationPausedEvent extends MutationEvent<EventGameNomination> {
  static readonly eventName = NominationEvent.NominationPaused;
  declare readonly before: NominationStatusSnapshot;
  declare readonly after: NominationStatusSnapshot;
  readonly subject = ResourceType.EventGameNomination;
  readonly subjectId: string;

  constructor(before: NominationStatusSnapshot, after: NominationStatusSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * A paused nomination returned to the status it paused from, its supplier
 * back in the event (#551) or its game back in their collection (#1221).
 */
export class NominationResumedEvent extends MutationEvent<EventGameNomination> {
  static readonly eventName = NominationEvent.NominationResumed;
  declare readonly before: NominationStatusSnapshot;
  declare readonly after: NominationStatusSnapshot;
  readonly subject = ResourceType.EventGameNomination;
  readonly subjectId: string;

  constructor(before: NominationStatusSnapshot, after: NominationStatusSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

type VoteCastSnapshot = Readonly<Partial<EventGameVote> & Pick<EventGameVote, 'id'>>;

/**
 * Upsert of an EventGameVote: create-shaped on the first vote
 * (`before === null`, full-row after), update-shaped on a changed vote
 * (changed subset on both sides).
 */
export class VoteCastEvent extends MutationEvent<EventGameVote> {
  static readonly eventName = NominationEvent.VoteCast;
  declare readonly before: VoteCastSnapshot | null;
  declare readonly after: VoteCastSnapshot;
  readonly subject = ResourceType.EventGameVote;
  readonly subjectId: string;

  constructor(before: VoteCastSnapshot | null, after: VoteCastSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

type EventGameAddedSnapshot = Readonly<
  Pick<
    EventGame,
    'id' | 'eventId' | 'occurrenceId' | 'platformGameId' | 'suppliedById' | 'nominationId' | 'addedById' | 'role'
  >
>;

/** An EventGame row was created — via direct add or elevation from a passed nomination. */
export class GameAddedToEventEvent extends MutationEvent<EventGame> {
  static readonly eventName = NominationEvent.GameAddedToEvent;
  declare readonly before: null;
  declare readonly after: EventGameAddedSnapshot;
  readonly subject = ResourceType.EventGame;
  readonly subjectId: string;

  constructor(
    after: EventGameAddedSnapshot,
    /** Parent event id — the row's own `eventId` is null for occurrence-scoped games. */
    public readonly eventId: string,
    /**
     * The user who acted: the direct adder, the nominator of a nomination
     * passed as it was made, or whoever approved or resolved it, never the
     * nominator then (#1781). `null` when the actor is not a user. Context
     * for listeners, not audited.
     */
    public readonly actingUserId: string | null,
    initiatedAt: Date,
  ) {
    super(null, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * A game left the lineup: an EventGame row was deleted, for one of five
 * reasons (#769): a host removed it, the attendee supplying it left the event
 * (#551), a date write found nobody bringing it, the attendee supplying it
 * removed the game from their collection (#1221), or its date was removed
 * from the event (#1310). Its own name, apart from {@link GameAddedToEventEvent}.
 */
export class GameRemovedFromEventEvent extends MutationEvent<EventGame> {
  static readonly eventName = NominationEvent.GameRemovedFromEvent;
  declare readonly before: EventGameAddedSnapshot;
  declare readonly after: null;
  readonly subject = ResourceType.EventGame;
  readonly subjectId: string;

  constructor(
    before: EventGameAddedSnapshot,
    /** Parent event id — the row's own `eventId` is null for occurrence-scoped games. */
    public readonly eventId: string,
    /** Why the game left. Context for listeners, not audited (#769). */
    public readonly reason: LineupRemovalReason,
    /**
     * The user who acted: the host who removed it, or whoever answered the
     * RSVP, removed the attendee, wrote or removed the date, or removed the
     * game from their collection (#1221). `null` when the actor is not a user.
     * Context for listeners, not audited (#769).
     */
    public readonly actingUserId: string | null,
    initiatedAt: Date,
    /**
     * Whether its lineup was still ahead (`lineupStillAhead`). `false` only
     * for a game deleted with a date that was off or had started: it is
     * audited as any other, but nobody is told (#1310). Context for listeners,
     * not audited.
     */
    public readonly wasAhead = true,
  ) {
    super(before, null, initiatedAt);
    this.subjectId = before.id;
  }
}
