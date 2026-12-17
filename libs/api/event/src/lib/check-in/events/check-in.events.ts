import { MutationEvent } from '@bge/actor-context';
import type { EventCheckIn } from '@bge/database';
import { ResourceType } from '@bge/database';
import { CheckInEvents } from '../constants';

/**
 * Domain mutation events for check-ins (#1748). Both are audited, as every
 * mutation event is by default, and neither notifies anyone: nothing listens
 * for them but the audit log.
 */

/** The whole row: a check-in has no column the audit log shouldn't keep. */
type CheckInSnapshot = Readonly<
  Pick<EventCheckIn, 'id' | 'occurrenceId' | 'attendeeId' | 'checkedInAt' | 'checkedInById'>
>;

/** An attendee checked in to a date, by themselves or by a host (#1748). */
export class CheckedInEvent extends MutationEvent<EventCheckIn> {
  static readonly eventName = CheckInEvents.CheckedIn;
  declare readonly before: null;
  declare readonly after: CheckInSnapshot;
  readonly subject = ResourceType.EventCheckIn;
  readonly subjectId: string;

  constructor(after: CheckInSnapshot, initiatedAt: Date) {
    super(null, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * A host undid a check-in (#1748): a hard delete, modeled before-only. The
 * snapshot is the row as it was read under the write's lock, so the audit
 * entry keeps who was checked in, when and by whom.
 */
export class CheckInUndoneEvent extends MutationEvent<EventCheckIn> {
  static readonly eventName = CheckInEvents.CheckInUndone;
  declare readonly before: CheckInSnapshot;
  declare readonly after: null;
  readonly subject = ResourceType.EventCheckIn;
  readonly subjectId: string;

  constructor(before: CheckInSnapshot, initiatedAt: Date) {
    super(before, null, initiatedAt);
    this.subjectId = before.id;
  }
}
