import type { Prisma } from '@bge/database';
import { Action, DatabaseService, OccurrenceStatus, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { AbilityService, resolveActingUserIdOrNull, ScopeComposer } from '@bge/permissions';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import assert from 'node:assert';
import { assertEventNotArchived } from '../../lifecycle/event-lifecycle.helpers';
import { canReadEventPolicy } from '../../policy/policy-ceiling';
import { POLICY_VIEW_INCLUDE } from '../../policy/policy-view';
import { lockLiveEventDates } from '../../utils/lock-live-event.util';
import { OccurrenceEvents } from '../constants';
import { readDateWithinCeiling, rethrowDateWriteFailure } from '../date-write';
import { OccurrenceLiveChangedEvent } from '../events/occurrence.events';
import type { LiveStateDate } from '../live-state';
import {
  deriveLiveState,
  LIVE_STATE_DATE_SELECT,
  OccurrenceLiveState,
  openWindowPosition,
  readLiveClock,
} from '../live-state';
import type { OccurrenceDetail } from '../occurrence-detail';
import { toOccurrenceDetail } from '../occurrence-detail';
import { withVotesAndGames } from '../votes-and-games';
import { assertLiveStateNotEnded } from './assert-date-not-ended';
import {
  occurrenceAlreadyLive,
  occurrenceNotConfirmed,
  occurrenceNotEnded,
  occurrenceNotLive,
  occurrenceOpenTooEarly,
  occurrenceOpenTooLate,
} from './live-refusals';

/**
 * A host opens, ends and reopens a date of an event (#1747). The date's row
 * keeps the latest of each and who did it; whether it is live, and until
 * when, is worked out from those on every read (`deriveLiveState`), so
 * nothing here schedules the automatic end.
 *
 * A service of its own beside `EventOccurrenceService`'s status
 * changes, since these change no status: a live date stays Confirmed. It
 * answers with the date as every occurrence route serves it, through the same
 * votes-and-games read and {@link toOccurrenceDetail}.
 */
@Injectable()
export class OccurrenceLiveService {
  private readonly logger = new Logger(OccurrenceLiveService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly eventEmitter: EventEmitter2,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  /**
   * Opens a Confirmed date that nobody has opened, inside its window: from 12
   * hours before its start until 12 hours after its scheduled end, or at any
   * time for a date with no start (#1747). It goes live now.
   */
  openOccurrence(eventId: string, occurrenceId: string): Promise<OccurrenceDetail> {
    return this.change(eventId, occurrenceId, OPEN);
  }

  /** Ends a live date now (#1747). A host can reopen it. */
  endOccurrence(eventId: string, occurrenceId: string): Promise<OccurrenceDetail> {
    return this.change(eventId, occurrenceId, END);
  }

  /**
   * Reopens a Confirmed date that has ended, by a host's end or on its own
   * (#1747). It is live again, and its automatic end counts from now.
   *
   * There is deliberately no window, unlike the open's: a reopening is a
   * host's own decision, the audit log records it, and the date ends on its
   * own `liveDateAutoEndHours` later, so a late one can't leave a date live
   * for long.
   */
  reopenOccurrence(eventId: string, occurrenceId: string): Promise<OccurrenceDetail> {
    return this.change(eventId, occurrenceId, REOPEN);
  }

  /**
   * Makes one of the three changes, as a date's status change is made
   * (`EventOccurrenceService.transitionStatus`).
   *
   * The write takes the event's row lock, `FOR NO KEY UPDATE`, as every write
   * to its dates does, the event's cancel included, and reads the date and the
   * setting under it, so the checks judge the date the write meets. They judge
   * it at `decidedAt`, the time the lock was taken, and the write stamps that
   * time, as `readLiveClock` sets out: a change that committed while this one
   * waited is never stamped after this one's, so an end can't precede the
   * reopening it ends. Two hosts opening at once take turns, and the second is
   * told the date is live already, rather than moving when it went live.
   *
   * The ceiling is built from the column the change stamps, which the route's
   * check names too. The open permission lists the live columns, and the edit
   * and status permissions list none of them, so a grant to edit or cancel a
   * date passes neither (#979). It is decided before any of the date's state
   * is: the read under the lock carries it, so a caller who may not change
   * this date gets 403, never a 400 that tells them whether it is live, as a
   * removal answers (#677). The write repeats it, and repeats the state the
   * change needs, as a status change's write repeats the status it read, so an
   * open's `openedAt` is stamped once and never moved (#1747). The lock already
   * keeps every other writer of the live columns out while this one runs: a
   * check-in, which stamps the open of a date nobody opened, holds the event's
   * row as a share (`shareLiveEvent`, #1748), and a share and this lock take
   * turns. So the repeated state is a second guard, not the one the change
   * relies on.
   */
  private async change(eventId: string, occurrenceId: string, change: LiveChange): Promise<OccurrenceDetail> {
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);

    // Only the id: this read answers 404 and names the date whose votes and
    // games are read next. Its state is read under the lock, within the
    // ceiling.
    const found = await this.db.eventOccurrence.findUnique({
      where: { id: occurrenceId, eventId },
      select: { id: true },
    });
    assert(found, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));

    // Read before the write, which changes neither, so a failed read leaves
    // the date as it was.
    const [{ availabilityVotes, games }] = await withVotesAndGames(this.db, this.scopeComposer, [found]);

    try {
      const { before, updated, canReadPolicy, clock } = await this.db.$transaction(async (tx) => {
        await lockLiveEventDates(tx, eventId);
        const decidedAt = new Date();

        // eslint-disable-next-line no-restricted-syntax -- single-row read and write by id, not a collection read
        const ceiling = this.abilityService.getCurrentResourceConditions(
          ResourceType.EventOccurrence,
          Action.update,
          change.column,
        );

        const current = await readDateWithinCeiling(
          tx,
          { eventId, occurrenceId },
          ceiling,
          { id: true, ...LIVE_STATE_DATE_SELECT },
          'common.forbidden.update',
        );

        // An archived event is put away, so none of its dates goes live or
        // ends (#1747). After the ceiling, as every refusal of state is.
        await assertEventNotArchived(tx, eventId);

        const clock = await readLiveClock(tx, decidedAt);
        // Worked out once, so every check of the change reads the same state.
        change.check(current, deriveLiveState(current, clock).liveState, clock.now);

        // Under the lock, as the status changes read it (#1211).
        const canReadPolicy = await canReadEventPolicy(tx, this.abilityService, eventId);

        const written = await tx.eventOccurrence.update({
          where: { id: occurrenceId, eventId, AND: ceiling, ...change.guard },
          data: change.data(clock.now, actingUserId),
          include: { policy: { include: POLICY_VIEW_INCLUDE } },
        });

        return { before: current, updated: written, canReadPolicy, clock };
      });

      this.eventEmitter.emit(
        change.domainEvent,
        new OccurrenceLiveChangedEvent(
          {
            id: occurrenceId,
            eventId,
            openedAt: before.openedAt,
            endedAt: before.endedAt,
            reopenedAt: before.reopenedAt,
          },
          {
            id: updated.id,
            eventId: updated.eventId,
            openedAt: updated.openedAt,
            endedAt: updated.endedAt,
            reopenedAt: updated.reopenedAt,
          },
          { occurrenceLabel: updated.label, actingUserId, via: 'host' },
          clock.now,
        ),
      );

      // On the clock the write decided under, so the answer and a read made
      // just after agree.
      return toOccurrenceDetail(updated, { availabilityVotes, canReadPolicy, games }, clock);
    } catch (error) {
      rethrowDateWriteFailure(
        this.logger,
        error,
        `${change.verb} occurrence ${occurrenceId} of event ${eventId}`,
        'common.forbidden.update',
      );
    }
  }
}

/** One of a host's three changes to a date's live state (#1747). */
interface LiveChange {
  /**
   * Refuses the change, by throwing, for the date whose live state is
   * `liveState` at `now`.
   */
  check(date: LiveStateDate, liveState: OccurrenceLiveState, now: Date): void;

  /** The column the change stamps: the route checks it, and the write's ceiling is built from it. */
  column: 'openedAt' | 'endedAt' | 'reopenedAt';

  /** What the write sets, at `now`, for the user who acted, or `null` when the actor is not a user (#802). */
  data(now: Date, actingUserId: string | null): Prisma.EventOccurrenceUncheckedUpdateInput;

  domainEvent:
    OccurrenceEvents.OccurrenceOpened | OccurrenceEvents.OccurrenceEnded | OccurrenceEvents.OccurrenceReopened;

  /**
   * What the write repeats of the state the check read, beside its ceiling, so
   * it matches no row once another writer has changed that state (#1747). Left
   * out where the state has no single value to repeat: a reopening is allowed
   * for an end that was stamped and for one nothing stamped.
   */
  guard?: Pick<Prisma.EventOccurrenceWhereInput, 'openedAt' | 'endedAt'>;

  /** How the log lines name the change. */
  verb: 'Opening' | 'Ending' | 'Reopening';
}

/**
 * The date's status alone decides whether it can go live: a cancelled event's
 * dates are Cancelled, under the same lock (#795, #1747).
 */
function assertConfirmed(date: LiveStateDate): void {
  if (date.status !== OccurrenceStatus.Confirmed) {
    throw occurrenceNotConfirmed(date.status);
  }
}

const OPEN: LiveChange = {
  check(date, liveState, now) {
    // Opening an ended date again would move when it went live; a reopening
    // starts its automatic end over instead. Judged before the status, so a
    // date cancelled while it was live is told it has ended, in the words for
    // a cancelled date, where "it can't go live" would be wrong of a date that
    // did, as a check-in answers it (#1747).
    assertLiveStateNotEnded(date, liveState);
    assertConfirmed(date);

    if (liveState === OccurrenceLiveState.Live) {
      throw occurrenceAlreadyLive();
    }

    const window = openWindowPosition(date, now);

    if (window.position === 'TooEarly') {
      throw occurrenceOpenTooEarly(window.opensAt);
    }

    if (window.position === 'Passed') {
      throw occurrenceOpenTooLate(window.closesAt);
    }
  },
  column: 'openedAt',
  guard: { openedAt: null },
  data: (now, actingUserId) => ({ openedAt: now, openedById: actingUserId }),
  domainEvent: OccurrenceEvents.OccurrenceOpened,
  verb: 'Opening',
};

const END: LiveChange = {
  check(date, liveState) {
    assertLiveStateNotEnded(date, liveState);

    if (liveState !== OccurrenceLiveState.Live) {
      throw occurrenceNotLive();
    }
  },
  column: 'endedAt',
  guard: { endedAt: null },
  data: (now, actingUserId) => ({ endedAt: now, endedById: actingUserId }),
  domainEvent: OccurrenceEvents.OccurrenceEnded,
  verb: 'Ending',
};

// A reopening clears the end and stamps its own time, which the automatic
// end then counts from (#1747).
const REOPEN: LiveChange = {
  check(date, liveState) {
    assertConfirmed(date);

    if (liveState !== OccurrenceLiveState.Ended) {
      throw occurrenceNotEnded();
    }
  },
  column: 'reopenedAt',
  data: (now, actingUserId) => ({ reopenedAt: now, reopenedById: actingUserId, endedAt: null, endedById: null }),
  domainEvent: OccurrenceEvents.OccurrenceReopened,
  verb: 'Reopening',
};
