import type { Friendship } from '@bge/database';
import {
  Action,
  DatabaseService,
  FriendshipStatus,
  isPrismaDependentRecordNotFoundError,
  isPrismaUniqueConstraintError,
  Prisma,
  ResourceType,
} from '@bge/database';
import { t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { AbilityService, resolveScopeSubjectId, ScopeComposer } from '@bge/permissions';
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
import { CreateFriendRequestDto, ListFriendshipsQueryDto, RespondableFriendshipStatus } from './dto';
import { ExtendedNetworkProducer } from './extended-network/extended-network.producer';
import {
  FriendRequestedEvent,
  FriendshipRemovedEvent,
  FriendshipRespondedEvent,
  friendshipSnapshot,
} from './friendship.events';

/**
 * Both participants, as every friendship read returns them. Extracted to module
 * scope so the payload type below stays in step with what the queries select.
 */
const PARTICIPANT_INCLUDE = {
  requester: { select: { id: true, username: true, profile: { select: { avatarUrl: true, displayName: true } } } },
  addressee: { select: { id: true, username: true, profile: { select: { avatarUrl: true, displayName: true } } } },
} satisfies Prisma.FriendshipInclude;

/**
 * Times a request, a response or a removal reads the row and writes it, while other
 * writes keep moving the row between the two.
 */
const WRITE_ATTEMPTS = 3;

export type FriendshipWithParticipants = Prisma.FriendshipGetPayload<{ include: typeof PARTICIPANT_INCLUDE }>;

@Injectable()
export class FriendshipService {
  private readonly logger = new Logger(FriendshipService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
    private readonly extendedNetwork: ExtendedNetworkProducer,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Send a friend request. A friendship is always a single row per unordered
   * pair, so an existing row between the two users is rejected or repurposed
   * regardless of direction:
   * - Accepted / Pending   → rejected (already friends / request outstanding)
   * - Blocked              → rejected (either party has blocked the other)
   * - Declined / Withdrawn → repurposed into a fresh Pending request from the
   *   acting user.
   *
   * The reject-or-repurpose decision is a check-then-act, so the write lands
   * only on the row as it was read. A first request is a `create`, and a
   * concurrent one between the same two users hits the unique `pairKey`. A
   * repurposed row is updated only while its status, requester and answer
   * time are those read, so a concurrent request, answer or block is never
   * silently flipped back to `Pending`. Either miss reads the row and checks
   * it again, up to {@link WRITE_ATTEMPTS} times, and the last is a 409.
   * Pinning the row is also what makes the event's `before` the row actually
   * written over (#1649): a row read as absent and then created and declined
   * by someone else is repurposed on the next read, not recorded as a first
   * request. The whole operation is gated by `create` authority
   * (reactivation is a new request, not an edit of someone's existing row:
   * the `pairKey` can only match a row the acting user is already part of),
   * so it deliberately does not apply update-scoping.
   *
   * Once written, emits {@link FriendRequestedEvent} (#1649), with the
   * declined or withdrawn row it repurposed as `before`, or null for a first
   * request.
   */
  async create({ addresseeId, message }: CreateFriendRequestDto) {
    const now = new Date();
    const requesterId = this.abilityService.getActingUserId();

    if (requesterId === addresseeId) {
      throw new BadRequestException(t('errors.friendship.self_request'));
    }

    const addressee = await this.db.user.findUnique({
      where: { id: addresseeId },
      select: { id: true, preferences: { select: { allowFriendRequests: true } } },
    });

    if (!addressee) {
      throw new NotFoundException(t('errors.user.not_found', { id: addresseeId }));
    }

    // Absent preferences row → treat as the schema default (true).
    if (addressee.preferences?.allowFriendRequests === false) {
      throw new ForbiddenException(t('errors.friendship.requests_disabled'));
    }

    const pairKey = FriendshipService.pairKey(requesterId, addresseeId);
    // `message ?? null` clears any text left on a prior declined/withdrawn row
    // (Prisma treats `undefined` as "leave unchanged").
    const requestData = { requesterId, addresseeId, status: FriendshipStatus.Pending, message: message ?? null };

    for (let attempt = 1; ; attempt++) {
      const existing = await this.findBetween(requesterId, addresseeId);

      switch (existing?.status) {
        case FriendshipStatus.Accepted:
          throw new BadRequestException(t('errors.friendship.already_friends'));
        case FriendshipStatus.Pending:
          throw new BadRequestException(t('errors.friendship.already_pending'));
        case FriendshipStatus.Blocked:
          throw new ForbiddenException(t('errors.friendship.cannot_request'));
      }

      let requested: FriendshipWithParticipants;
      try {
        requested = existing
          ? await this.db.friendship.update({
              where: {
                id: existing.id,
                status: existing.status,
                requesterId: existing.requesterId,
                respondedAt: existing.respondedAt,
              },
              data: { ...requestData, respondedAt: null },
              include: PARTICIPANT_INCLUDE,
            })
          : await this.db.friendship.create({ data: { ...requestData, pairKey }, include: PARTICIPANT_INCLUDE });
      } catch (error) {
        const moved = isPrismaUniqueConstraintError(error) || isPrismaDependentRecordNotFoundError(error);

        if (moved && attempt < WRITE_ATTEMPTS) {
          continue;
        }

        if (moved) {
          throw new ConflictException(t('errors.friendship.already_exists'));
        }

        throw error;
      }

      this.eventEmitter.emit(
        FriendRequestedEvent.eventName,
        new FriendRequestedEvent(
          existing && friendshipSnapshot(existing),
          friendshipSnapshot(requested),
          now,
          requested.updatedAt,
        ),
      );

      return requested;
    }
  }

  /**
   * The acting user's friendships, in either direction, newest activity first,
   * optionally narrowed to one status. One page plus the total for the
   * envelope (#372).
   *
   * The scope is the acting user's friendships, and the ceiling only clips it
   * (#515). Before, the ceiling was the whole answer, so staff and the Owner,
   * who read every friendship on the server, got everyone's. The status filter
   * is a query parameter, so it sits beside the composed clause rather than
   * inside it.
   *
   * `resolveScopeSubjectId` refuses `plugin`, `system` and `external` actors:
   * "my friendships" has no meaning without a user, and the refusal must never
   * soften into an empty page. PROVISIONAL — #395.
   */
  async listForUser(query: ListFriendshipsQueryDto): Promise<PaginatedRows<FriendshipWithParticipants>> {
    const { status } = query;
    const userId = resolveScopeSubjectId(this.abilityService);

    return this.paginateFriendships(
      {
        AND: [
          this.scopeComposer.compose(ResourceType.Friendship, Action.read, {
            OR: [{ requesterId: userId }, { addresseeId: userId }],
          }),
          status ? { status } : {},
        ],
      },
      // `id` breaks ties on `updatedAt`: a batch status change stamps several
      // rows identically, which a tie-less sort lets drift across pages.
      [{ updatedAt: 'desc' }, { id: 'desc' }],
      query,
    );
  }

  /**
   * Incoming pending requests where the acting user is the addressee. The
   * scope already named the addressee, so composing it (#515) changes no rows;
   * it is what the envelope's guard checks for.
   *
   * Takes the bare page contract, not `ListFriendshipsQueryDto`: this set is
   * Pending by definition, so there is no status to filter on, and the route
   * binds a status-less DTO for the same reason.
   */
  async listIncomingRequests(query: PaginationQueryDto): Promise<PaginatedRows<FriendshipWithParticipants>> {
    const userId = resolveScopeSubjectId(this.abilityService);

    return this.paginateFriendships(
      this.scopeComposer.compose(ResourceType.Friendship, Action.read, {
        addresseeId: userId,
        status: FriendshipStatus.Pending,
      }),
      [{ createdAt: 'desc' }, { id: 'desc' }],
      query,
    );
  }

  /**
   * The shared read behind both list endpoints: one page of friendships plus
   * the total matching row count for the response envelope (#372). Scope and
   * sort key are each read's business; everything else here is invariant, and
   * shared so a fix to either cannot land on one read and miss the other.
   *
   * Rows and count share a REPEATABLE READ transaction: under the database
   * default each statement takes its own snapshot, and a request accepted
   * between the two — which this list is precisely the view of — makes
   * `hasMore` disagree with the rows actually sent.
   */
  private async paginateFriendships(
    where: Prisma.FriendshipWhereInput,
    orderBy: Prisma.FriendshipOrderByWithRelationInput[],
    pagination: PaginationQueryDto,
  ): Promise<PaginatedRows<FriendshipWithParticipants>> {
    const [rows, total] = await this.db.$transaction(
      [
        this.db.friendship.findMany({
          where,
          include: PARTICIPANT_INCLUDE,
          orderBy,
          skip: pagination.skip,
          take: pagination.pageSize,
        }),

        this.db.friendship.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    return { rows, total };
  }

  /**
   * Apply a status transition to a friendship. Enforces which participant may
   * apply which transition:
   * - Accepted / Declined — addressee only, from Pending
   * - Withdrawn           — requester only, from Pending
   * - Blocked             — either participant, from any non-Blocked state; the
   *   row is reoriented so the blocker becomes the `requester` (so only the
   *   blocker can later unblock via {@link remove}).
   *
   * The write lands only on the row as it was read: the same status, the
   * same requester and the same answer time. A row another write moved in
   * between is read and checked again, up to {@link WRITE_ATTEMPTS} times. So a response a concurrent one
   * overtook is refused on the row as it now stands: a withdrawal never undoes
   * an accept, and an accept never lands on a request asked again the other
   * way. A block, which can end a friendship from any status, lands on the
   * row as read again, so its event's `before` is the row it wrote over
   * (#1649).
   *
   * Once written, an accept or a block queues a rebuild of the extended network table
   * around both users (#497). Those are the responses that can add or end an
   * accepted friendship, the only kind of step the table counts. A decline or
   * a withdrawal moves a row that the guarded write proves was Pending, so it
   * queues nothing. A block can end a friendship from any status, so it
   * always queues; it takes effect at once, since the permissions check
   * blocks themselves.
   *
   * Once written, emits {@link FriendshipRespondedEvent} (#1649), with the
   * row it wrote over as `before` and as written as `after`.
   */
  async respond(id: string, status: RespondableFriendshipStatus) {
    const now = new Date();
    const userId = this.abilityService.getActingUserId();

    for (let attempt = 1; ; attempt++) {
      const friendship = await this.getParticipantFriendship(id);
      const data = this.responseData(friendship, status, userId, now);

      let updated: FriendshipWithParticipants;
      try {
        updated = await this.updateAsRead(friendship, data);
      } catch (error) {
        if (isPrismaDependentRecordNotFoundError(error) && attempt < WRITE_ATTEMPTS) {
          continue;
        }

        throw this.responseFailure(error, status, id);
      }

      this.eventEmitter.emit(
        FriendshipRespondedEvent.eventName,
        new FriendshipRespondedEvent(friendshipSnapshot(friendship), friendshipSnapshot(updated), now),
      );
      if (status === FriendshipStatus.Accepted || status === FriendshipStatus.Blocked) {
        // Not awaited: queueing never rejects, but it hangs while the queue's
        // Redis is unreachable, and the friendship is already written.
        void this.extendedNetwork.changed([updated.requesterId, updated.addresseeId]);
      }

      return updated;
    }
  }

  /**
   * Remove a friendship (unfriend, or unblock by the blocker). A blocked user
   * cannot delete the row to escape the block — only the blocker (recorded as
   * the `requester` of a Blocked row) may.
   *
   * The delete lands only on the row as it was read, the same status and the
   * same requester, and a row another write moved in between is read and
   * checked again, up to {@link WRITE_ATTEMPTS} times. A block written between
   * the read and the delete is then refused to the blocked user like any
   * other.
   *
   * Once written, an unfriend queues a rebuild of the extended network table around
   * both users (#497): it takes a reader out of the extended network only
   * when that rebuild runs. The status comes from the deleted row itself, so
   * an unblock or a removed request, which ends no accepted friendship,
   * queues nothing.
   *
   * Once deleted, emits {@link FriendshipRemovedEvent} (#1649), with the
   * deleted row as `before`.
   */
  async remove(id: string) {
    const now = new Date();
    const userId = this.abilityService.getActingUserId();

    for (let attempt = 1; ; attempt++) {
      const friendship = await this.getParticipantFriendship(id);

      if (friendship.status === FriendshipStatus.Blocked && friendship.requesterId !== userId) {
        throw new ForbiddenException(t('errors.friendship.cannot_remove_blocker'));
      }

      let removed: Friendship;
      try {
        removed = await this.db.friendship.delete({
          where: {
            id,
            requesterId: friendship.requesterId,
            status: friendship.status,
            // eslint-disable-next-line no-restricted-syntax -- single-row delete by id, not a collection read
            AND: this.abilityService.getCurrentResourceConditions(ResourceType.Friendship, Action.delete),
          },
        });
      } catch (error) {
        if (isPrismaDependentRecordNotFoundError(error) && attempt < WRITE_ATTEMPTS) {
          continue;
        }

        throw this.classifyWriteFailure(error, id);
      }

      this.eventEmitter.emit(
        FriendshipRemovedEvent.eventName,
        new FriendshipRemovedEvent(friendshipSnapshot(removed), now),
      );

      if (removed.status === FriendshipStatus.Accepted) {
        // Not awaited, as in `respond`.
        void this.extendedNetwork.changed([removed.requesterId, removed.addresseeId]);
      }

      return removed;
    }
  }

  /**
   * The write a response makes to the row as read, or its refusal: which
   * participant may apply which transition, and from which status.
   */
  private responseData(
    friendship: Friendship,
    status: RespondableFriendshipStatus,
    userId: string,
    now: Date,
  ): Prisma.FriendshipUpdateInput {
    const isAddressee = friendship.addresseeId === userId;
    const isRequester = friendship.requesterId === userId;

    const data: Prisma.FriendshipUpdateInput = { status, respondedAt: now };

    switch (status) {
      case FriendshipStatus.Accepted:
      case FriendshipStatus.Declined:
        if (!isAddressee) {
          throw new ForbiddenException(t('errors.friendship.only_recipient_responds'));
        }

        if (friendship.status !== FriendshipStatus.Pending) {
          throw new BadRequestException(t('errors.friendship.not_pending'));
        }

        break;

      case FriendshipStatus.Withdrawn:
        if (!isRequester) {
          throw new ForbiddenException(t('errors.friendship.only_sender_withdraws'));
        }

        if (friendship.status !== FriendshipStatus.Pending) {
          throw new BadRequestException(t('errors.friendship.not_pending'));
        }

        break;

      case FriendshipStatus.Blocked:
        if (friendship.status === FriendshipStatus.Blocked) {
          throw new BadRequestException(t('errors.friendship.already_blocked'));
        }

        // Reorient so the acting user (the blocker) is the requester.
        data.requester = { connect: { id: userId } };
        data.addressee = { connect: { id: isAddressee ? friendship.requesterId : friendship.addresseeId } };
        break;
    }

    return data;
  }

  /**
   * Writes `data` to a row the actor may change, only while the row is as
   * `read` found it. The requester and the answer time are pinned along with
   * the status: a request withdrawn and asked again the other way round is
   * Pending again, and a declined request asked again and declined again is
   * Declined again by the same requester, and the status alone can't tell
   * either from the one read. A block written over the second would record
   * the first answer as its event's `before` (#1649). A miss throws Prisma's
   * not-found error, for the caller to read the row again.
   */
  private updateAsRead(read: Friendship, data: Prisma.FriendshipUpdateInput) {
    return this.db.friendship.update({
      where: {
        id: read.id,
        requesterId: read.requesterId,
        status: read.status,
        respondedAt: read.respondedAt,
        // eslint-disable-next-line no-restricted-syntax -- single-row write by id, not a collection read
        AND: this.abilityService.getCurrentResourceConditions(ResourceType.Friendship, Action.update),
      },
      data,
      include: PARTICIPANT_INCLUDE,
    });
  }

  /**
   * The error for a response whose write missed on its last attempt. Read as
   * Pending each time, an accept, a decline or a withdrawal that still missed
   * was overtaken each time; any other miss is a row the actor may not change.
   */
  private responseFailure(error: unknown, status: RespondableFriendshipStatus, id: string) {
    if (status !== FriendshipStatus.Blocked && isPrismaDependentRecordNotFoundError(error)) {
      return new BadRequestException(t('errors.friendship.not_pending'));
    }

    return this.classifyWriteFailure(error, id);
  }

  /** Loads a friendship the acting user participates in, or throws 404. */
  private async getParticipantFriendship(id: string) {
    const friendship = await this.db.friendship.findUnique({
      where: {
        id,
        // eslint-disable-next-line no-restricted-syntax -- single-row fetch by id, not a collection read
        AND: this.abilityService.getCurrentResourceConditions(ResourceType.Friendship, Action.read),
      },
    });

    if (!friendship) {
      throw new NotFoundException(t('errors.friendship.not_found', { id }));
    }

    return friendship;
  }

  /** Finds the single friendship row between two users, in either direction. */
  private findBetween(a: string, b: string) {
    return this.db.friendship.findUnique({ where: { pairKey: FriendshipService.pairKey(a, b) } });
  }

  /** Canonical undirected-pair key — identical for both directions of a pair. */
  private static pairKey(a: string, b: string): string {
    return [a, b].sort().join(':');
  }

  /**
   * Sorts the failure of a scoped write to one friendship into the error the
   * route throws (#238). A 4xx, such as the 403 from building the write's
   * conditions when the actor has no access or a condition can't be built, is
   * the route's answer, returned as it came and not logged. The scoped `where`
   * matching no row the actor may modify is a refusal: logged at debug and
   * returned as a 403. Anything else is a failure: logged at error and
   * returned to be rethrown.
   */
  private classifyWriteFailure(error: unknown, id: string) {
    if (error instanceof HttpException && error.getStatus() < 500) {
      return error;
    }

    if (isPrismaDependentRecordNotFoundError(error)) {
      this.logger.debug(`Mutating friendship with id ${id}: the scoped write matched no row`);
      return new ForbiddenException(t('errors.friendship.forbidden_modify'));
    }

    logFailure(this.logger, `Error mutating friendship with id ${id}`, error);
    return error instanceof Error ? error : new Error(String(error));
  }
}
