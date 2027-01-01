import {
  Action,
  DatabaseService,
  EventGame,
  EventGameVote,
  EventOccurrence,
  EventParticipationStatus,
  GameAdditionMode,
  isPrismaDependentRecordNotFoundError,
  isPrismaUniqueConstraintError,
  NominationStatus,
  Prisma,
  ResourceType,
  ScheduledGameRole,
  VoteEligibility,
} from '@bge/database';
import { t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { AbilityService, resolveActingUserIdOrNull, ScopeComposer } from '@bge/permissions';
import type { PaginatedRows, PaginationQueryDto } from '@bge/shared';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import assert from 'node:assert';
import type { LineupGameSnapshot, LockedSupplier } from '../attendee/attendance';
import { LINEUP_GAME_SNAPSHOT_SELECT, lockSupplier } from '../attendee/attendance';
import type { AttendeeSummary } from '../attendee/attendee-summary';
import { readableAttendees } from '../attendee/attendee-summary';
import { LIVE_OFFER } from '../constants/live-offer.constant';
import { NOT_REMOVED } from '../constants/not-removed.constant';
import { PLATFORM_GAME_SUMMARY_SELECT } from '../constants/platform-game-summary.constant';
import { CastVoteDto } from '../dto/cast-vote.dto';
import { assertEventExists, requireEvent, resolveActingAttendeeId } from '../event-access.helpers';
import { ResolutionResult, VotingPolicy } from '../interfaces/vote.interface';
import { assertEventTakesPlanning } from '../lifecycle/event-lifecycle.helpers';
import type { LineupGame } from '../lineup/lineup-game';
import { LINEUP_GAME_SELECT, lineupGameSubject, toLineupGameRow, withSuppliers } from '../lineup/lineup-game';
import { readableLineupGamesByNomination } from '../lineup/lineup-scope';
import type { EffectivePolicy } from '../policy/effective-policy';
import { foldPolicy } from '../policy/effective-policy';
import { shareLiveEvent } from '../utils/lock-live-event.util';
import { GAME_VOTE_SLUG, voterGrantSelect } from '../vote/vote-grant';
import { AttendeeStub, VoteResolver } from '../vote/vote-resolver';
import { DirectAddGameDto } from './dto/direct-add-game.dto';
import { NominateGameDto } from './dto/nominate-game.dto';
import {
  GameAddedToEventEvent,
  NominationCreatedEvent,
  NominationResolvedEvent,
  NominationWithdrawnEvent,
  VoteCastEvent,
} from './events/nomination.events';
import { directAddRefusal, nominationNotFound, nominationStatusRefusal } from './nomination-refusals';

@Injectable()
export class EventGameNominationService {
  private readonly logger = new Logger(EventGameNominationService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly eventEmitter: EventEmitter2,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  /**
   * One page of an event's nominations plus the total for the response envelope.
   *
   * Unpaginated until #372: it returned every nomination on the event. Unlike
   * occurrences, this list has no natural ceiling at all — it grows with the
   * attendees, and each nomination accumulates votes — so paging it is the
   * point rather than a formality (#372). The response is a truncating
   * change, which pre-alpha allows without a shim.
   *
   * `id` breaks ties on `createdAt`: nominations created in one transaction
   * share a timestamp, and a tie-less sort lets them drift across page
   * boundaries between requests.
   *
   * The existence probe runs ahead of the read, so an event that does not exist
   * is a 404 rather than an empty page — with the same caveat as the occurrence
   * list: it is a separate statement, and a soft delete keeps the nominations,
   * so an event deleted between the probe and the read answers 200 with them.
   * That is a check-then-act window, not the rows-versus-count split the
   * transaction below closes.
   *
   * The scope is the path's event, composed with the caller's ceiling (#512).
   */
  async getNominations(eventId: string, pagination: PaginationQueryDto): Promise<PaginatedRows<NominationDetail>> {
    await assertEventExists(this.db, eventId);

    const where = this.scopeComposer.compose(ResourceType.EventGameNomination, Action.read, { eventId });

    const [rows, total] = await this.db.$transaction(
      [
        this.db.eventGameNomination.findMany({
          where,
          include: NOMINATION_INCLUDE,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: pagination.skip,
          take: pagination.pageSize,
        }),

        this.db.eventGameNomination.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    return { rows: await this.toNominationDetails(eventId, rows), total };
  }

  async getNomination(eventId: string, nominationId: string): Promise<NominationDetail> {
    await assertEventExists(this.db, eventId);

    const nomination = await this.db.eventGameNomination.findUnique({
      where: {
        id: nominationId,
        eventId,
        // eslint-disable-next-line no-restricted-syntax -- single-row fetch by id, not a collection read
        AND: this.abilityService.getCurrentResourceConditions(ResourceType.EventGameNomination, Action.read),
      },
      include: NOMINATION_INCLUDE,
    });

    assert(nomination, nominationNotFound(nominationId, eventId));
    return this.toNominationDetail(eventId, nomination);
  }

  async nominate(eventId: string, dto: NominateGameDto): Promise<NominationDetail> {
    const initiatedAt = new Date();
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);
    const event = await requireEvent(this.db, eventId);

    // An occurrence named in the body has to be one of this event's: the
    // effective policy is read through it, and a Direct-mode nomination is
    // elevated to an EventGame under it, so an occurrence of another event
    // would gate this create by that event's policy and write into it.
    if (dto.occurrenceId) {
      await this.requireOccurrence(eventId, dto.occurrenceId);
    }

    // The route's policy check judges a create by type alone; bind it to the
    // row about to be written — the event in the path, and that event's
    // household for the household-bound grants.
    this.abilityService.assertCurrentActorCan(Action.create, ResourceType.EventGameNomination, {
      eventId,
      event: { householdId: event.householdId },
    });

    const attendeeId = await resolveActingAttendeeId(this.db, this.abilityService, eventId);
    const policy = await this.getEffectivePolicy(eventId, dto.occurrenceId);

    if (policy.gameAdditionMode === GameAdditionMode.HostOnly) {
      throw new ForbiddenException(t('errors.nomination.host_only'));
    }

    let initialStatus: NominationStatus;
    let votingDeadline: Date | undefined;

    switch (policy.gameAdditionMode) {
      case GameAdditionMode.RequiresVote: {
        initialStatus = NominationStatus.Open;

        if (policy.votingWindowHours) {
          votingDeadline = new Date(Date.now() + policy.votingWindowHours * 60 * 60 * 1000);
        }

        break;
      }

      case GameAdditionMode.HostApproval: {
        initialStatus = NominationStatus.AwaitingApproval;
        break;
      }

      case GameAdditionMode.Direct: {
        initialStatus = NominationStatus.Passed;
        break;
      }

      default: {
        initialStatus = NominationStatus.Open;
      }
    }

    this.logger.debug(`Creating nomination for event ${eventId} with initial status ${initialStatus}`);

    // A Direct-mode nomination's game joins the lineup in the same
    // transaction, so the supplier the lock vouched for is the one the lineup
    // names.
    const { nomination, elevated, detail } = await this.db.$transaction(async (tx) => {
      // The event's 404 comes before the supplier's answer, so a request on
      // an event deleted since answers as a deleted event's write (#1065).
      // So does its refusal once it is cancelled or archived (#956).
      const supplier = await lockSupplier(tx, dto.suppliedFromId);
      await shareLiveEvent(tx, eventId);
      await assertEventTakesPlanning(tx, eventId);
      this.assertSupplies(supplier, eventId, dto.suppliedFromId, dto.platformGameId);

      const nomination = await tx.eventGameNomination.create({
        data: {
          event: { connect: { id: eventId } },
          occurrence: dto.occurrenceId ? { connect: { id: dto.occurrenceId } } : undefined,
          platformGame: { connect: { id: dto.platformGameId } },
          nominatedBy: { connect: { id: attendeeId } },
          suppliedFrom: { connect: { id: dto.suppliedFromId } },
          status: initialStatus,
          votingDeadline,
        },
        include: NOMINATION_INCLUDE,
      });

      const elevated =
        policy.gameAdditionMode === GameAdditionMode.Direct
          ? await this.elevateToEventGame(tx, nomination, eventId, dto.occurrenceId)
          : null;
      const detail = await this.toNominationDetail(eventId, nomination, policy.voteEligibility, tx);

      return { nomination, elevated, detail };
    });

    this.eventEmitter.emit(
      NominationCreatedEvent.eventName,
      new NominationCreatedEvent(
        {
          id: nomination.id,
          eventId: nomination.eventId,
          occurrenceId: nomination.occurrenceId,
          platformGameId: nomination.platformGameId,
          nominatedById: nomination.nominatedById,
          suppliedFromId: nomination.suppliedFromId,
          status: nomination.status,
          votingDeadline: nomination.votingDeadline,
        },
        actingUserId,
        initiatedAt,
      ),
    );

    if (elevated) {
      this.emitGameAdded(elevated, eventId, actingUserId);
    }

    return detail;
  }

  /**
   * Withdraws the acting attendee's own nomination.
   *
   * The first read answers the common refusals without a lock: a nomination
   * that isn't the actor's, or one whose status can't be withdrawn. The write
   * then locks the nomination's row and reads its status again, since a
   * settle, or a supplier leaving, can change it in between. A withdraw that
   * loses to a settle answers 400, as a request arriving second would, rather
   * than writing Withdrawn over the outcome. One that finds the nomination
   * paused since withdraws it from Paused, and its domain event says so
   * (#621).
   *
   * It takes the event's row first (`shareLiveEvent`), and refuses a deleted
   * event there (#1065), then the nomination's. Settle and the supplier sync
   * lock the nomination's row after everything else they hold, the event's
   * included, so it cannot wait in a cycle with either (#551).
   *
   * A cancelled or archived event still takes it: the nominator takes back
   * what they brought (#956).
   */
  async withdraw(eventId: string, nominationId: string): Promise<NominationDetail> {
    const initiatedAt = new Date();
    const attendeeId = await resolveActingAttendeeId(this.db, this.abilityService, eventId);

    const nomination = await this.db.eventGameNomination.findUnique({
      where: { id: nominationId, eventId },
      select: { id: true, nominatedById: true, status: true },
    });

    assert(nomination, nominationNotFound(nominationId, eventId));
    assert(
      nomination.nominatedById === attendeeId,
      new ForbiddenException(t('errors.nomination.only_nominator_withdraw')),
    );

    // A paused nomination is still the nominator's to pull, whoever supplies
    // it. Otherwise a game whose supplier left could not come off their list
    // until they came back (#551).
    const withdrawable: NominationStatus[] = [
      NominationStatus.Open,
      NominationStatus.AwaitingApproval,
      NominationStatus.Paused,
    ];
    // Checked on both reads, so a refusal under the lock names the status the
    // lock found, not the one first read (#1114).
    const assertWithdrawable = (status: NominationStatus) =>
      assert(withdrawable.includes(status), nominationStatusRefusal('NOMINATION_NOT_WITHDRAWABLE', status));
    assertWithdrawable(nomination.status);

    try {
      const { before, updated, detail } = await this.db.$transaction(async (tx) => {
        await shareLiveEvent(tx, eventId);

        const [current] = await tx.$queryRaw<{ status: NominationStatus }[]>(
          Prisma.sql`SELECT status FROM event_game_nominations WHERE id = ${nominationId} FOR NO KEY UPDATE`,
        );
        assert(current, nominationNotFound(nominationId, eventId));
        assertWithdrawable(current.status);

        const written = await tx.eventGameNomination.update({
          where: {
            id: nominationId,
            status: current.status,
            // eslint-disable-next-line no-restricted-syntax -- single-row write by id, not a collection read
            AND: this.abilityService.getCurrentResourceConditions(ResourceType.EventGameNomination, Action.update),
          },
          data: { status: NominationStatus.Withdrawn, pausedFrom: null },
          include: NOMINATION_INCLUDE,
        });

        return {
          before: current.status,
          updated: written,
          detail: await this.toNominationDetail(eventId, written, undefined, tx),
        };
      });

      this.eventEmitter.emit(
        NominationWithdrawnEvent.eventName,
        new NominationWithdrawnEvent(
          { id: nominationId, eventId, status: before },
          { id: updated.id, eventId: updated.eventId, status: updated.status },
          initiatedAt,
        ),
      );

      return detail;
    } catch (error) {
      // A refusal under the lock is the answer to a lost race, as the same
      // refusal from the first read is, not a server error. Only a client
      // error: a 5xx is a failure, and gets the error log below (#238).
      if (error instanceof HttpException && error.getStatus() < 500) {
        throw error;
      }

      if (isPrismaDependentRecordNotFoundError(error)) {
        this.logger.debug(
          `Withdrawing nomination ${nominationId} for event ${eventId}: the scoped write matched no row`,
        );
        throw new ForbiddenException(t('errors.nomination.forbidden_withdraw'));
      }

      logFailure(this.logger, `Error withdrawing nomination ${nominationId} for event ${eventId}`, error);
      throw error;
    }
  }

  async castVote(eventId: string, nominationId: string, dto: CastVoteDto): Promise<EventGameVote> {
    const initiatedAt = new Date();
    const attendeeId = await resolveActingAttendeeId(this.db, this.abilityService, eventId);

    // The route's policy check judges the vote by type alone, and an event
    // role is rendered once per attendance, so a vote grant from any event the
    // actor attends passes it. Bind it to the vote about to be written: the
    // actor's attendee row in this event.
    this.abilityService.assertCurrentActorCan(Action.create, ResourceType.EventGameVote, {
      eventGameNominationId: nominationId,
      attendeeId,
      attendee: { userId: this.abilityService.getActingUserId(), eventId },
    });

    const nomination = await this.db.eventGameNomination.findUnique({
      where: { id: nominationId, eventId },
      select: { id: true, status: true },
    });

    assert(nomination, nominationNotFound(nominationId, eventId));
    assert(
      nomination.status === NominationStatus.Open,
      nominationStatusRefusal('NOMINATION_NOT_OPEN', nomination.status),
    );

    try {
      const { vote, existingVote } = await this.writeVote(eventId, nominationId, attendeeId, dto);

      this.eventEmitter.emit(
        VoteCastEvent.eventName,
        new VoteCastEvent(
          existingVote
            ? {
                id: existingVote.id,
                voteType: existingVote.voteType,
                priority: existingVote.priority,
                comment: existingVote.comment,
              }
            : null,
          existingVote
            ? { id: vote.id, voteType: vote.voteType, priority: vote.priority, comment: vote.comment }
            : {
                id: vote.id,
                eventGameNominationId: vote.eventGameNominationId,
                attendeeId: vote.attendeeId,
                voteType: vote.voteType,
                priority: vote.priority,
                comment: vote.comment,
              },
          initiatedAt,
        ),
      );

      return vote;
    } catch (error: unknown) {
      // The re-check's refusal, as the first check would have given it, and
      // the 404 of an event deleted since (#1065): rethrown, not logged as a
      // failure (#238).
      if (error instanceof HttpException && error.getStatus() < 500) {
        throw error;
      }

      // Anything else (a 5xx, a database outage, a bug) is a server failure,
      // not a bad request: logged, and passed on as itself, so the client
      // gets a 5xx rather than a 400 (#238).
      logFailure(this.logger, `Failed to cast vote for nomination ${nominationId} in event ${eventId}`, error);
      throw error;
    }
  }

  /**
   * Writes the attendee's vote on the nomination, under the event's share lock
   * and the nomination's, and returns it with the vote it replaced, if any.
   *
   * Two votes from the same attendee at once (a double submit, a client's
   * retry) both read no vote, and the second create breaks the
   * (nomination, attendee) unique key: P2002, which aborts its transaction.
   * The other vote is committed by then, so the write runs once more, in a
   * fresh transaction, and lands as an update of it. The vote is recorded
   * either way; without this the second request got a 500 for it (#238).
   * The table has no other unique key besides its generated id, so a P2002
   * here is that race.
   */
  private async writeVote(
    eventId: string,
    nominationId: string,
    attendeeId: string,
    dto: CastVoteDto,
  ): Promise<{
    existingVote: Pick<EventGameVote, 'id' | 'voteType' | 'priority' | 'comment'> | null;
    vote: EventGameVote;
  }> {
    const write = () =>
      this.db.$transaction(async (tx) => {
        await shareLiveEvent(tx, eventId);
        await assertEventTakesPlanning(tx, eventId);

        // A nomination pauses when its supplier leaves, in the leaving
        // transaction (#551), and a paused nomination takes no votes. The
        // check in castVote can be overtaken; under the share lock, a vote waits for
        // that transaction and then sees the pause.
        const [current] = await tx.$queryRaw<{ status: NominationStatus }[]>(Prisma.sql`
        SELECT status FROM event_game_nominations WHERE id = ${nominationId} FOR SHARE
      `);

        // A row gone under the lock was deleted since the first read: 404,
        // rather than a state sentence for a status it no longer has (#1114).
        assert(current, nominationNotFound(nominationId, eventId));

        if (current.status !== NominationStatus.Open) {
          throw nominationStatusRefusal('NOMINATION_NOT_OPEN', current.status);
        }

        // Pre-read classifies create vs update for the audit before-snapshot.
        // The unique (nomination, attendee) key means only the same attendee can
        // race this row (double-submit / retry). The upsert can also run as a
        // read then a create rather than a native ON CONFLICT, so two at once
        // can both create; the losing create raises P2002, which the retry
        // below answers by running again, as an update.
        const existingVote = await tx.eventGameVote.findUnique({
          where: {
            eventGameNominationId_attendeeId: {
              eventGameNominationId: nominationId,
              attendeeId,
            },
          },
          select: { id: true, voteType: true, priority: true, comment: true },
        });

        const vote = await tx.eventGameVote.upsert({
          where: {
            eventGameNominationId_attendeeId: {
              eventGameNominationId: nominationId,
              attendeeId,
            },
          },
          create: {
            nomination: { connect: { id: nominationId } },
            attendee: { connect: { id: attendeeId } },
            voteType: dto.voteType,
            priority: dto.priority,
            comment: dto.comment,
          },
          update: {
            voteType: dto.voteType,
            priority: dto.priority,
            comment: dto.comment,
          },
        });

        return { vote, existingVote };
      });

    try {
      return await write();
    } catch (error) {
      if (!isPrismaUniqueConstraintError(error)) {
        throw error;
      }

      this.logger.debug(
        `Vote on nomination ${nominationId} by attendee ${attendeeId}: a concurrent vote was created first; writing again as an update`,
      );
      return write();
    }
  }

  async resolveNomination(
    eventId: string,
    nominationId: string,
  ): Promise<{ nomination: NominationDetail; resolution: ResolutionResult }> {
    const initiatedAt = new Date();
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);
    const nomination = await this.db.eventGameNomination.findUnique({
      where: { id: nominationId, eventId },
      select: {
        id: true,
        status: true,
        platformGameId: true,
        occurrenceId: true,
        suppliedFromId: true,
      },
    });

    assert(nomination, nominationNotFound(nominationId, eventId));
    assert(
      nomination.status === NominationStatus.Open,
      nominationStatusRefusal('NOMINATION_NOT_RESOLVABLE', nomination.status),
    );

    try {
      const { updated, elevated, decision, detail } = await this.settle(
        eventId,
        nomination,
        NominationStatus.Open,
        async (tx, occurrenceId) => {
          const policy = await this.getEffectivePolicy(eventId, occurrenceId ?? undefined, tx);
          const resolution = await this.countVotes(tx, eventId, nomination.id, policy);
          // The resolver's status is stored as it is, so a vote short of
          // quorum doesn't pass, whatever its few votes say (#798).
          return {
            outcome: resolution.status,
            resolution,
            voteEligibility: policy.voteEligibility,
          };
        },
      );

      this.eventEmitter.emit(
        NominationResolvedEvent.eventName,
        new NominationResolvedEvent(
          { id: nominationId, eventId, platformGameId: nomination.platformGameId, status: nomination.status },
          { id: updated.id, eventId: updated.eventId, platformGameId: updated.platformGameId, status: updated.status },
          elevated?.eventGame.id ?? null,
          initiatedAt,
        ),
      );

      if (elevated) {
        this.emitGameAdded(elevated, eventId, actingUserId);
      }

      return { nomination: detail, resolution: decision.resolution };
    } catch (error) {
      // A refusal under the lock (the nomination gone, or settled first) is
      // the answer to a lost race, as in withdraw, not a server error (#1114,
      // #238).
      if (error instanceof HttpException && error.getStatus() < 500) {
        throw error;
      }

      if (isPrismaDependentRecordNotFoundError(error)) {
        this.logger.debug(`Resolving nomination ${nominationId} for event ${eventId}: the scoped write matched no row`);
        throw new ForbiddenException(t('errors.nomination.forbidden_resolve'));
      }

      logFailure(this.logger, `Error resolving nomination ${nominationId} for event ${eventId}`, error);
      throw error;
    }
  }

  hostApprove(eventId: string, nominationId: string): Promise<NominationDetail> {
    return this.handleHostDecision(eventId, nominationId, NominationStatus.Approved);
  }

  hostReject(eventId: string, nominationId: string): Promise<NominationDetail> {
    return this.handleHostDecision(eventId, nominationId, NominationStatus.Rejected);
  }

  private async handleHostDecision(
    eventId: string,
    nominationId: string,
    decision: NominationStatus,
  ): Promise<NominationDetail> {
    const initiatedAt = new Date();
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);
    if (decision !== NominationStatus.Approved && decision !== NominationStatus.Rejected) {
      throw new BadRequestException(t('errors.nomination.invalid_resolution'));
    }

    const nomination = await this.db.eventGameNomination.findUnique({
      where: { id: nominationId, eventId },
      select: {
        id: true,
        status: true,
        platformGameId: true,
        occurrenceId: true,
        suppliedFromId: true,
      },
    });

    assert(nomination, nominationNotFound(nominationId, eventId));
    assert(
      nomination.status === NominationStatus.AwaitingApproval,
      nominationStatusRefusal('NOMINATION_NOT_AWAITING_APPROVAL', nomination.status),
    );

    try {
      const { updated, elevated, detail } = await this.settle(
        eventId,
        nomination,
        NominationStatus.AwaitingApproval,
        async () => ({ outcome: decision }),
      );

      this.eventEmitter.emit(
        NominationResolvedEvent.eventName,
        new NominationResolvedEvent(
          { id: nominationId, eventId, platformGameId: nomination.platformGameId, status: nomination.status },
          { id: updated.id, eventId: updated.eventId, platformGameId: updated.platformGameId, status: updated.status },
          elevated?.eventGame.id ?? null,
          initiatedAt,
        ),
      );

      if (elevated) {
        this.emitGameAdded(elevated, eventId, actingUserId);
      }

      return detail;
    } catch (error) {
      // A refusal under the lock (the nomination gone, or settled first) is
      // the answer to a lost race, as in withdraw, not a server error (#1114,
      // #238).
      if (error instanceof HttpException && error.getStatus() < 500) {
        throw error;
      }

      if (isPrismaDependentRecordNotFoundError(error)) {
        this.logger.debug(
          `Applying host decision ${decision} for nomination ${nominationId}: the scoped write matched no row`,
        );
        throw new ForbiddenException(t('errors.nomination.forbidden_decide'));
      }

      logFailure(this.logger, `Error applying host decision ${decision} for nomination ${nominationId}`, error);
      throw error;
    }
  }

  async directAddGame(eventId: string, dto: DirectAddGameDto): Promise<LineupGame> {
    const initiatedAt = new Date();
    const actingUserId = resolveActingUserIdOrNull(this.abilityService);
    const event = await requireEvent(this.db, eventId);

    // An occurrence-level game carries no eventId of its own: its event is the
    // occurrence's. Resolve the occurrence within the event first, so the
    // subject checked below describes the row that will be written rather
    // than the event the request named, and an occurrence of some other event
    // is not found here.
    const occurrence = dto.occurrenceId ? await this.requireOccurrence(eventId, dto.occurrenceId) : null;

    // The route's policy check judges a create by type alone; bind it to the
    // row about to be written, on whichever of its two parents it hangs off.
    this.abilityService.assertCurrentActorCan(
      Action.create,
      ResourceType.EventGame,
      lineupGameSubject(eventId, event.householdId, occurrence?.id ?? null),
    );

    const attendeeId = await resolveActingAttendeeId(this.db, this.abilityService, eventId);
    const policy = await this.getEffectivePolicy(eventId, dto.occurrenceId);

    if (policy.gameAdditionMode !== GameAdditionMode.Direct && policy.gameAdditionMode !== GameAdditionMode.HostOnly) {
      throw directAddRefusal(policy.gameAdditionMode);
    }

    // The supplier's attendee is read under the attendee read ceiling, as the
    // lineup read serves it (#799), and before the commit: read after it, a
    // failed read would report an add that happened as one that didn't, and
    // a retry would add the game twice.
    const { eventGame, lineupGame } = await this.db.$transaction(async (tx) => {
      // The event's 404, and its refusal once cancelled or archived, come
      // before the supplier's answer, as in a nomination (#1065, #956).
      const supplier = await lockSupplier(tx, dto.suppliedById);
      await shareLiveEvent(tx, eventId);
      await assertEventTakesPlanning(tx, eventId);
      this.assertSupplies(supplier, eventId, dto.suppliedById, dto.platformGameId);

      const created = await tx.eventGame.create({
        data: {
          event: dto.occurrenceId ? undefined : { connect: { id: eventId } },
          occurrence: dto.occurrenceId ? { connect: { id: dto.occurrenceId } } : undefined,
          platformGame: { connect: { id: dto.platformGameId } },
          suppliedBy: { connect: { id: dto.suppliedById } },
          addedBy: { connect: { id: attendeeId } },
          role: dto.role ?? ScheduledGameRole.Primary,
          sortOrder: dto.sortOrder ?? 0,
          notes: dto.notes,
          maxPlayTime: dto.maxPlayTime,
        },
        select: { ...LINEUP_GAME_SNAPSHOT_SELECT, ...LINEUP_GAME_SELECT },
      });
      const [named] = await withSuppliers(tx, this.scopeComposer, [toLineupGameRow(created)]);

      return { eventGame: created, lineupGame: named };
    });

    this.eventEmitter.emit(
      GameAddedToEventEvent.eventName,
      new GameAddedToEventEvent(this.toEventGameSnapshot(eventGame), eventId, actingUserId, initiatedAt),
    );

    return lineupGame;
  }

  /**
   * Writes the EventGame a nomination becomes. The actor is not checked for
   * `create:event_game` here, on purpose: elevation is the outcome of the
   * nomination workflow, not a create request. The event's policy elevates a
   * Direct-mode nomination the moment it is made, and a resolved or approved
   * vote elevates through the `update:event_game_nomination:*` grants, which
   * EventModerator holds without `create:event_game`. The gates are the
   * nomination grants the callers check; `directAddGame` is the create
   * request and carries the EventGame check itself. An occurrence named here
   * has already been resolved within this event by the caller, and the
   * caller's transaction holds the supplier's lock (`lockSupplier`).
   *
   * The write's own clock, for {@link emitGameAdded}: adding the game to the
   * lineup is a step of its own, after the nomination's.
   */
  private async elevateToEventGame(
    tx: Prisma.TransactionClient,
    nomination: Pick<NominationRow, 'id' | 'platformGameId' | 'suppliedFromId'>,
    eventId: string,
    occurrenceId?: string,
  ): Promise<LineupAddition> {
    const initiatedAt = new Date();
    const eventGame = await tx.eventGame.create({
      data: {
        event: occurrenceId ? undefined : { connect: { id: eventId } },
        occurrence: occurrenceId ? { connect: { id: occurrenceId } } : undefined,
        platformGame: { connect: { id: nomination.platformGameId } },
        suppliedBy: { connect: { id: nomination.suppliedFromId } },
        nomination: { connect: { id: nomination.id } },
        role: ScheduledGameRole.Primary,
      },
    });

    return { eventGame, initiatedAt };
  }

  /**
   * Emits the {@link GameAddedToEventEvent} for a nomination's game added to
   * the lineup, once its transaction has committed. It names the user who
   * acted, not the nominator: a host who approves or resolves someone else's
   * nomination is the one left out of the notification (#1781).
   */
  private emitGameAdded(elevated: LineupAddition, eventId: string, actingUserId: string | null): void {
    this.eventEmitter.emit(
      GameAddedToEventEvent.eventName,
      new GameAddedToEventEvent(
        this.toEventGameSnapshot(elevated.eventGame),
        eventId,
        actingUserId,
        elevated.initiatedAt,
      ),
    );
  }

  /**
   * Moves a nomination from `expected` to the outcome `decide` gives, adding
   * its game to the lineup when the outcome passes it.
   *
   * The caller checked the status before this transaction, and a nomination
   * can pause since: its supplier leaving the event pauses it in the leaving
   * transaction (#551). So the supplier is locked first, the order the
   * leaving transaction takes them in, then the nomination is locked and
   * checked again. One that has since paused, or been withdrawn, answers as
   * the first check would have.
   *
   * The event's row is locked between the two (`shareLiveEvent`), as every
   * write to its dates locks it first, and a nomination of an event deleted
   * since answers 404 there (#1065). Removing a date clears it from the
   * nominations that name it while holding the date's row, and adding the
   * game to that date's lineup waits on the same row: with only the
   * nomination locked, each could wait on the other. The date the nomination
   * names is read again under its lock: if the date was removed in the
   * meantime, the nomination is the event's now, and so is the game it adds.
   *
   * `decide` runs under the nomination's lock and is given that date, so an
   * outcome it reads from the votes is the one the nomination settles on
   * ({@link countVotes}), under the rule of the date it names. A decision that
   * carries the vote rule it read spares the answer reading it again.
   *
   * A cancelled or archived event refuses it, whatever the outcome (#956).
   *
   * The answer, `detail`, is read in the same transaction
   * ({@link toNominationDetails}), so a failed read rolls the outcome back.
   */
  private async settle<Decision extends { outcome: NominationStatus; voteEligibility?: VoteEligibility }>(
    eventId: string,
    nomination: Pick<NominationRow, 'id' | 'platformGameId' | 'suppliedFromId'>,
    expected: NominationStatus,
    decide: (tx: Prisma.TransactionClient, occurrenceId: string | null) => Promise<Decision>,
  ): Promise<{
    decision: Decision;
    detail: NominationDetail;
    elevated: LineupAddition | null;
    updated: NominationRow;
  }> {
    return this.db.$transaction(async (tx) => {
      const supplier = await lockSupplier(tx, nomination.suppliedFromId);
      await shareLiveEvent(tx, eventId);
      const [current] = await tx.$queryRaw<{ occurrenceId: string | null; status: NominationStatus }[]>(Prisma.sql`
        SELECT status, occurrence_id AS "occurrenceId" FROM event_game_nominations WHERE id = ${nomination.id} FOR UPDATE
      `);

      // Gone under the lock: 404, as in castVote (#1114).
      assert(current, nominationNotFound(nomination.id, eventId));

      if (current.status !== expected) {
        throw nominationStatusRefusal(
          expected === NominationStatus.Open ? 'NOMINATION_NOT_RESOLVABLE' : 'NOMINATION_NOT_AWAITING_APPROVAL',
          current.status,
        );
      }

      const decision = await decide(tx, current.occurrenceId);
      const elevates = LINEUP_STATUSES.includes(decision.outcome);

      if (elevates) {
        this.assertSupplies(supplier, eventId, nomination.suppliedFromId, nomination.platformGameId);
      }

      const updated = await tx.eventGameNomination.update({
        where: {
          id: nomination.id,
          // eslint-disable-next-line no-restricted-syntax -- single-row write by id, not a collection read
          AND: this.abilityService.getCurrentResourceConditions(ResourceType.EventGameNomination, Action.update),
        },
        data: { status: decision.outcome },
        include: NOMINATION_INCLUDE,
      });

      // After the update, whose where holds the grant: a caller without it
      // gets their 403 and learns nothing of the event's state. The refusal
      // rolls the update back (#956).
      await assertEventTakesPlanning(tx, eventId);

      const elevated = elevates
        ? await this.elevateToEventGame(tx, nomination, eventId, current.occurrenceId ?? undefined)
        : null;
      const detail = await this.toNominationDetail(eventId, updated, decision.voteEligibility, tx);

      return { updated, elevated, decision, detail };
    });
  }

  /**
   * A nomination's votes counted against the event's attendees, on the
   * transaction holding the nomination's lock ({@link settle}). A vote is
   * written under a share lock on the same row (`castVote`), so none lands
   * while they're read, and the count is the one the nomination settles on.
   *
   * Each voter is judged as the attendees' read has them, so the votes and
   * the pool judge the same people. A voter missing from that read was
   * removed, and their vote doesn't count.
   */
  private async countVotes(
    tx: Prisma.TransactionClient,
    eventId: string,
    nominationId: string,
    policy: VotingPolicy,
  ): Promise<ResolutionResult> {
    const votes = await tx.eventGameVote.findMany({
      where: { eventGameNominationId: nominationId },
      select: { voteType: true, attendeeId: true },
    });
    const attendees = await this.getEventAttendees(tx, eventId);

    const voterById = new Map(attendees.map((attendee) => [attendee.id, attendee]));
    return VoteResolver.resolve(
      votes.flatMap(({ voteType, attendeeId }) => {
        const voter = voterById.get(attendeeId);
        return voter ? [{ voteType, voter }] : [];
      }),
      policy,
      attendees,
    );
  }

  private async requireOccurrence(eventId: string, occurrenceId: string): Promise<Pick<EventOccurrence, 'id'>> {
    const occurrence = await this.db.eventOccurrence.findUnique({
      where: { id: occurrenceId, eventId },
      select: { id: true },
    });

    assert(occurrence, new NotFoundException(t('errors.occurrence.not_found', { occurrenceId, eventId })));
    return occurrence;
  }

  /**
   * What makes a game-list entry a valid supplier, for a nomination, a direct
   * add and a nomination's game joining the lineup alike:
   *
   * - It belongs to an attendee of this event, and none of the entry, its
   *   collection entry or the attendee was removed: a game removed from its
   *   owner's collection is supplied by nobody (#1221). Otherwise it is not
   *   found, as any row outside the event is: this keeps a write in one event
   *   from naming another event's attendee as bringing the game.
   * - It is for the game being added, so no one is recorded as bringing a
   *   game their entry is not for.
   * - Its attendee is attending, or may be (#551). Someone who is not
   *   attending supplies no game: leaving paused or deleted the ones they
   *   did, and this keeps new ones from taking their place.
   */
  private assertSupplies(
    supplier: LockedSupplier | null,
    eventId: string,
    gameListId: string,
    platformGameId: string,
  ): asserts supplier is LockedSupplier {
    if (
      supplier?.eventId !== eventId ||
      supplier.attendeeRemovedAt !== null ||
      supplier.entryRemovedAt !== null ||
      supplier.collectionRemovedAt !== null
    ) {
      throw new NotFoundException(t('errors.nomination.supplier_not_found', { gameListId }));
    }

    if (supplier.platformGameId !== platformGameId) {
      throw new BadRequestException(t('errors.nomination.supplier_mismatch'));
    }

    if (supplier.status === EventParticipationStatus.NotAttending) {
      throw new ConflictException(t('errors.nomination.supplier_not_attending'));
    }
  }

  /** Scalar snapshot of a created EventGame row for {@link GameAddedToEventEvent}. */
  private toEventGameSnapshot(eventGame: LineupGameSnapshot): GameAddedToEventEvent['after'] {
    return {
      id: eventGame.id,
      eventId: eventGame.eventId,
      occurrenceId: eventGame.occurrenceId,
      platformGameId: eventGame.platformGameId,
      suppliedById: eventGame.suppliedById,
      nominationId: eventGame.nominationId,
      addedById: eventGame.addedById,
      role: eventGame.role,
    };
  }

  private async getEffectivePolicy(
    eventId: string,
    occurrenceId?: string,
    client: Prisma.TransactionClient = this.db,
  ): Promise<EffectivePolicy> {
    const eventPolicy = await client.eventPolicy.findUnique({
      where: { eventId },
    });

    const occPolicy = occurrenceId
      ? await client.eventOccurrencePolicy.findUnique({
          where: { occurrenceId },
        })
      : null;

    return foldPolicy(eventPolicy, occPolicy);
  }

  /**
   * The nominations as every route serves them:
   *
   * - Each vote is marked with whether it counts: whether its voter is
   *   eligible now, under the rule of the nomination's own date or the
   *   event's (#551). A vote that does not count is still served, so everyone
   *   sees how its voter voted, and that it does not count.
   * - Who made each nomination, and whose offered game supplies it, are read
   *   once for all of them under the attendee read ceiling (#1213). An
   *   attendee the actor can't read is `null`, its id kept beside it. One who
   *   left is still named.
   * - The lineup game each nomination became, `elevatedTo`, is read as the
   *   lineup read reads it (#799). It is `null` when the game isn't in the
   *   lineup, or the actor can't read the lineup or the game's date. Only a
   *   nomination whose outcome added its game ({@link LINEUP_STATUSES}) can
   *   have one, so no other is read for.
   *
   * A write already holding the nominations' policy passes its eligibility
   * rule, and the policy isn't read again. The reads run side by side.
   *
   * A write passes its transaction as `db`, so the reads run before its
   * commit and find a lineup game it added. Read after the commit, a failed
   * read would report a write that happened as one that didn't, and a retry
   * would make it again.
   */
  private async toNominationDetails(
    eventId: string,
    nominations: readonly NominationRow[],
    voteEligibility?: VoteEligibility,
    db: Prisma.TransactionClient = this.db,
  ): Promise<NominationDetail[]> {
    const datesOf = (rows: readonly NominationRow[]) => [
      ...new Set(rows.flatMap(({ occurrenceId }) => (occurrenceId === null ? [] : [occurrenceId]))),
    ];
    const inLineup = nominations.filter(({ status }) => LINEUP_STATUSES.includes(status));

    const [eligibilityOf, attendees, lineupGames] = await Promise.all([
      voteEligibility === undefined
        ? this.voteEligibilityRule(db, eventId, datesOf(nominations))
        : () => voteEligibility,
      readableAttendees(
        db,
        this.scopeComposer,
        nominations.flatMap(({ nominatedById, suppliedFrom }) => [nominatedById, suppliedFrom.attendeeId]),
      ),
      readableLineupGamesByNomination(db, this.scopeComposer, eventId, {
        nominationIds: inLineup.map(({ id }) => id),
        dateIds: datesOf(inLineup),
      }),
    ]);

    return nominations.map(({ votes, suppliedFrom, ...nomination }) => ({
      ...nomination,
      votes: markVotes(votes, eligibilityOf(nomination)),
      nominatedBy: attendees.get(nomination.nominatedById) ?? null,
      suppliedFrom: { ...suppliedFrom, attendee: attendees.get(suppliedFrom.attendeeId) ?? null },
      elevatedTo: lineupGames.get(nomination.id) ?? null,
    }));
  }

  /** {@link toNominationDetails} for one nomination. */
  private async toNominationDetail(
    eventId: string,
    nomination: NominationRow,
    voteEligibility?: VoteEligibility,
    db: Prisma.TransactionClient = this.db,
  ): Promise<NominationDetail> {
    const [detail] = await this.toNominationDetails(eventId, [nomination], voteEligibility, db);
    return detail;
  }

  /**
   * The rule that marks a nomination's votes: its own date's, where the date
   * sets one, or the event's (#551). `dateIds` are the dates the nominations
   * name, and each policy is read once.
   */
  private async voteEligibilityRule(
    db: Prisma.TransactionClient,
    eventId: string,
    dateIds: string[],
  ): Promise<(nomination: Pick<NominationRow, 'occurrenceId'>) => VoteEligibility> {
    const [eventPolicy, occPolicies] = await Promise.all([
      db.eventPolicy.findUnique({ where: { eventId } }),
      dateIds.length > 0 ? db.eventOccurrencePolicy.findMany({ where: { occurrenceId: { in: dateIds } } }) : [],
    ]);

    const occPolicyById = new Map(occPolicies.map((occPolicy) => [occPolicy.occurrenceId, occPolicy]));

    return ({ occurrenceId }) => {
      const occPolicy = occurrenceId === null ? null : (occPolicyById.get(occurrenceId) ?? null);
      return foldPolicy(eventPolicy, occPolicy).voteEligibility;
    };
  }

  /** The event's attendees, as the resolver counts its pool. Removed attendees are no part of it. */
  private async getEventAttendees(
    tx: Prisma.TransactionClient,
    eventId: string,
  ): Promise<(AttendeeStub & { id: string })[]> {
    return tx.eventAttendee.findMany({
      where: { eventId, ...NOT_REMOVED },
      select: { id: true, ...VOTER_SELECT },
    });
  }
}

/** A nomination's game added to the lineup, with the clock its domain event carries. */
interface LineupAddition {
  eventGame: EventGame;
  initiatedAt: Date;
}

/**
 * The outcomes that add a nomination's game to the lineup: a vote that
 * passed, or a host's approval ({@link EventGameNominationService.settle}),
 * and a Direct-mode nomination, which is made Passed. Only a nomination in
 * one of them can have a lineup game.
 */
const LINEUP_STATUSES: readonly NominationStatus[] = [NominationStatus.Passed, NominationStatus.Approved];

/** Each vote marked with whether it counts under the rule given, its voter's state dropped. */
function markVotes(votes: NominationRow['votes'], voteEligibility: VoteEligibility): NominationDetail['votes'] {
  return votes.map(({ attendee, ...vote }) => ({
    ...vote,
    eligible: VoteResolver.isEligibleVoter(attendee, voteEligibility),
  }));
}

/**
 * What decides whether a voter's vote counts (`VoteResolver.isEligibleVoter`).
 * One live offer is enough to tell whether they offer games, so no more are
 * read. An offer whose collection entry was removed is not live, so a voter
 * whose only offered game was removed from their collection doesn't count as
 * offering games until it is added back (#1221). Their account and their
 * event role's grant of the game vote decide it too (#759).
 */
const VOTER_SELECT = {
  status: true,
  removedAt: true,
  availableGames: { where: LIVE_OFFER, select: { id: true }, take: 1 },
  ...voterGrantSelect(GAME_VOTE_SLUG),
} as const satisfies Prisma.EventAttendeeSelect;

/**
 * A nomination as every route reads it. Who made it and whose offered game
 * supplies it are attendees, read on their own under the attendee read
 * ceiling (`toNominationDetails`): a nested select carries no read ceiling
 * (#1213).
 */
const NOMINATION_INCLUDE = {
  platformGame: { select: PLATFORM_GAME_SUMMARY_SELECT },
  suppliedFrom: {
    select: {
      id: true,
      attendeeId: true,
      collection: {
        select: {
          platformGame: {
            select: {
              id: true,
              game: { select: { id: true, title: true, subtitle: true } },
              platform: { select: { id: true, name: true } },
            },
          },
        },
      },
    },
  },
  // Unbounded: every vote of every nomination on the page. #372 capped the
  // outer list; capping or aggregating this is #404, because it changes what the
  // endpoint serves rather than how it wraps it.
  votes: {
    select: {
      id: true,
      attendeeId: true,
      voteType: true,
      priority: true,
      comment: true,
      // Read to mark the vote, then dropped (`toNominationDetails`).
      attendee: { select: VOTER_SELECT },
    },
  },
} as const satisfies Prisma.EventGameNominationInclude;

type NominationRow = Prisma.EventGameNominationGetPayload<{ include: typeof NOMINATION_INCLUDE }>;

/**
 * A nomination as every route serves it: each vote marked with whether it
 * counts (#551), who made it and who supplies it, each `null` for an actor who
 * can't read that attendee (#1213), and the lineup game it became, `null` when
 * there is none the actor can read (#799).
 */
export type NominationDetail = Omit<NominationRow, 'votes' | 'suppliedFrom'> & {
  elevatedTo: { id: string; occurrenceId: string | null } | null;
  nominatedBy: AttendeeSummary | null;
  suppliedFrom: NominationRow['suppliedFrom'] & { attendee: AttendeeSummary | null };
  votes: (Omit<NominationRow['votes'][number], 'attendee'> & { eligible: boolean })[];
};
