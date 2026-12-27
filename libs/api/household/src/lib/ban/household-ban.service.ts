import {
  Action,
  DatabaseService,
  foreignKeyIdentity,
  HUMAN_USER_WHERE,
  identifiesConstraint,
  InviteType,
  isPrismaDependentRecordNotFoundError,
  isPrismaForeignKeyConstraintError,
  lockUserKeyShare,
  Prisma,
  ResourceType,
} from '@bge/database';
import { t } from '@bge/i18n';
import { gateWithholdsByAddress, InviteService } from '@bge/invites';
import { AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import { PaginatedRows, PaginationQueryDto } from '@bge/shared';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { CreateHouseholdBanDto, UpdateHouseholdBanDto } from '../dto';
import { HouseholdEventPublisher } from '../events/household-event.publisher';
import {
  HouseholdBanCreatedEvent,
  HouseholdBanLiftedEvent,
  HouseholdBanUpdatedEvent,
  MembershipEndCause,
} from '../events/household.events';
import { assertHouseholdExists, lockHouseholdForRoleTransition } from '../household-access.helpers';
import { readRoster } from '../invite/household-authority';
import { HouseholdNotificationListener } from '../listeners/household-notification.listener';
import { HouseholdMemberService } from '../member/household-member.service';
import { isBannedWithin } from './household-ban.helpers';
import type { HouseholdBanView } from './household-ban.read-shape';
import { HOUSEHOLD_BAN_SELECT, toHouseholdBanView } from './household-ban.read-shape';

/** The ban routes' actions on a household's bans. */
type BanAction = typeof Action.create | typeof Action.read | typeof Action.update | typeof Action.delete;

/**
 * Bans a user from a household, changes a ban's reason, lifts a ban, and
 * lists a household's bans (#782). A ban is the household's lasting refusal:
 * the invite create and the admission read it (`household-ban.helpers.ts`).
 * Nobody is notified of a ban, the banned user included. A banned user who
 * reaches an admission anyway is refused, plainly and under a stable code.
 *
 * A ban, a change of its reason and a lift each publish a domain event after
 * commit, with the reason, so the household's audit entries record it (#245).
 * None has a webhook event type: a webhook would send the reason to an
 * outside address. A ban that ends a membership publishes that end too, whose
 * webhook carries ids only and no cause.
 */
@Injectable()
export class HouseholdBanService {
  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
    private readonly permissions: PermissionsService,
    private readonly invites: InviteService,
    private readonly members: HouseholdMemberService,
    private readonly notifier: HouseholdNotificationListener,
    private readonly publisher: HouseholdEventPublisher,
  ) {}

  /**
   * Bans a user from the household, in one transaction:
   *
   * 1. Banning yourself is refused with 400, before anything is read.
   * 2. The caller must hold `create` on a ban from THIS household, asked of
   *    the roster before any lock, so a caller with no say here is refused
   *    without holding the user's row or the household's.
   * 3. The user's own row is held `FOR KEY SHARE`. Deleting their account
   *    locks it, then reaches their invites; revoking those first would leave
   *    each waiting on the other (#1655). Once the account is gone, step 5 is
   *    404. Then the household row is locked for a role transition. Removing a
   *    member takes the same lock, and an admission's share lock waits on it,
   *    so an accept queued behind the ban finds its invite revoked.
   * 4. The question is asked again of the roster read under the lock, and
   *    that answer decides.
   * 5. The user must exist and be a registered user: 404 otherwise. A user already
   *    banned is 409; the lock serializes two bans of the same user.
   * 6. A member is removed, under the caller's own `manage` scope on the
   *    member: a household admin who may not remove a household admin or an
   *    owner may not ban one either (403), and the last owner is refused
   *    (400). Leaving's revokes come with it (#747), and the game shares
   *    leaving ends (#810). A non-member's invites
   *    are revoked the same way: those that name them by id, and those they
   *    sent.
   * 7. The open invites to their address are withheld, never revoked, so no
   *    inviter learns whose address it was.
   * 8. The ban is recorded.
   *
   * After commit a removed member's ability cache is evicted, and then come,
   * in order: the revoked invites; a removed member's membership end, with
   * the ban as its cause (#245); the ended game shares; and the ban itself,
   * with its reason (#245). A refusal at any step writes nothing and
   * publishes nothing.
   */
  async ban(householdId: string, dto: CreateHouseholdBanDto): Promise<HouseholdBanView> {
    const bannerId = this.abilityService.getActingUserId();

    if (dto.userId === bannerId) {
      throw new BadRequestException(t('errors.household.ban_self'));
    }

    const initiatedAt = new Date();
    const { ban, removed, revoked, endedShares } = await this.db.$transaction(async (tx) => {
      await this.assertBanAuthority(tx, householdId, Action.create);
      await lockUserKeyShare(tx, dto.userId);
      await lockHouseholdForRoleTransition(tx, householdId);
      await this.assertBanAuthority(tx, householdId, Action.create);

      const target = await tx.user.findUnique({
        where: { id: dto.userId, ...HUMAN_USER_WHERE },
        select: { id: true, email: true },
      });

      if (!target) {
        throw new NotFoundException(t('errors.user.not_found', { id: dto.userId }));
      }

      if (await isBannedWithin(tx, householdId, target.id)) {
        throw new ConflictException(t('errors.household.already_banned', { householdId }));
      }

      const removed = await this.members.removeUserWithin(tx, householdId, target.id);
      const revoked =
        removed?.revoked ?? (await this.invites.revokeOutstandingOfUserWithin(tx, { householdId }, target.id)).events;

      await this.invites.withholdOutstandingToAddressWithin(tx, { householdId }, target.email);

      const ban = await this.recordBan(tx, {
        householdId,
        userId: target.id,
        bannedById: bannerId,
        reason: dto.reason ?? null,
      });

      // Only a member shares a game into the household, so a non-member has
      // no shares to end.
      return { ban, removed, revoked, endedShares: removed?.endedShares ?? [] };
    });

    // The household just left a removed member's ability surface.
    if (removed) {
      await this.permissions.invalidateUser(ban.user.id);
    }

    this.invites.emit(revoked);

    if (removed) {
      this.members.emitMemberRemoved(removed, MembershipEndCause.Banned, initiatedAt);
    }

    this.members.emitGameSharesEnded(endedShares, initiatedAt);
    this.publisher.publish(
      new HouseholdBanCreatedEvent(
        { householdId, userId: ban.user.id, banId: ban.id, reason: ban.reason },
        initiatedAt,
      ),
    );

    return toHouseholdBanView(ban);
  }

  /**
   * Sets, replaces or clears a ban's reason (`null` clears it), asked of the
   * roster before and after the household lock a ban takes, so a demotion
   * that lands first is seen. 404 when the user isn't banned.
   *
   * After commit the old and the new reason are published (#245), only when
   * they differ: a write that leaves the reason as it was publishes nothing
   * (#728).
   */
  async updateReason(householdId: string, userId: string, dto: UpdateHouseholdBanDto): Promise<HouseholdBanView> {
    const initiatedAt = new Date();
    const { existing, ban } = await this.db.$transaction(async (tx) => {
      const existing = await this.findBanAsAuthority(tx, householdId, userId, Action.update);

      const ban = await this.writeToBan(householdId, userId, () =>
        tx.householdBan.update({
          where: { id: existing.id },
          data: { reason: dto.reason },
          select: HOUSEHOLD_BAN_SELECT,
        }),
      );

      return { existing, ban };
    });

    if (existing.reason !== ban.reason) {
      this.publisher.publish(
        new HouseholdBanUpdatedEvent(
          { householdId, userId, banId: existing.id, reason: existing.reason },
          { householdId, userId, banId: ban.id, reason: ban.reason },
          initiatedAt,
        ),
      );
    }

    return toHouseholdBanView(ban);
  }

  /**
   * Lifts a ban, asked as {@link updateReason} asks, and hands it back as it
   * was. Every way back in opens again: the user may be invited by id, an
   * admission lets them in, and the open invites to their address that the
   * ban withheld are released, all but those #278's gate would still
   * withhold from their inviter.
   *
   * After commit the lifted ban is published with its reason (#245), and
   * then the user is told of each released invite their inbox now lists, as
   * of one just sent. The released invites are not recorded (#245): the
   * lift's own audit entry records why they changed, and a release is no
   * invite transition, since a withheld invite stays open throughout.
   *
   * The lift takes the household lock a ban takes, not the share lock: an invite
   * create by address holds the share lock while it reads the ban, so with
   * only a share lock here, an invite that read the ban before this commit
   * could store itself withheld after the release had run, and stay so.
   */
  async lift(householdId: string, userId: string): Promise<HouseholdBanView> {
    const initiatedAt = new Date();
    const { ban, released } = await this.db.$transaction(async (tx) => {
      const existing = await this.findBanAsAuthority(tx, householdId, userId, Action.delete);

      await this.writeToBan(householdId, userId, () => tx.householdBan.delete({ where: { id: existing.id } }));

      return { ban: existing, released: await this.releaseWithheldWithin(tx, householdId, userId) };
    });

    this.publisher.publish(
      new HouseholdBanLiftedEvent({ householdId, userId, banId: ban.id, reason: ban.reason }, initiatedAt),
    );
    await this.notifier.onInvitesReleased(released);

    return toHouseholdBanView(ban);
  }

  /**
   * Releases the open invites into the household to the user's address that
   * are withheld, keeping those the gate would withhold from their inviter
   * now (#278). Read by the address the user holds now, which is the one
   * their inbox matches.
   */
  private async releaseWithheldWithin(tx: Prisma.TransactionClient, householdId: string, userId: string) {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { email: true } });

    // The ban's row cascades with the user, so a lift that found it finds them.
    if (!user) {
      return [];
    }

    return this.invites.releaseWithheldToAddressWithin(tx, { householdId }, user.email, (invite) =>
      gateWithholdsByAddress(tx, InviteType.Household, invite.inviterId, user.email),
    );
  }

  /**
   * One page of the household's bans, newest first. The caller must hold
   * `read` on this household's bans, asked of the instance: the route's
   * type-only check passes an owner or admin of SOME household. The rows then
   * compose under the same grant.
   *
   * The household's liveness is asked after that, as the invite list asks it:
   * the liveness guard passes an actor that may not read Household, a key
   * holding only `read` on bans among them, and a soft delete keeps the bans.
   * Only a caller who may read them learns that the household is gone.
   *
   * REPEATABLE READ, so `total` and the rows come from one snapshot (#230).
   * `id` breaks ties on `createdAt`, so a row cannot cross a page boundary
   * between two requests.
   */
  async list(householdId: string, query: PaginationQueryDto): Promise<PaginatedRows<HouseholdBanView>> {
    await this.assertBanAuthority(this.db, householdId, Action.read);
    await assertHouseholdExists(this.db, householdId);

    const where = this.scopeComposer.compose(ResourceType.HouseholdBan, Action.read, { householdId });

    const [rows, total] = await this.db.$transaction(
      [
        this.db.householdBan.findMany({
          where,
          select: HOUSEHOLD_BAN_SELECT,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: query.skip,
          take: query.pageSize,
        }),

        this.db.householdBan.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    return { rows: rows.map(toHouseholdBanView), total };
  }

  /**
   * The ban an update or a lift acts on: `action` asked of the roster before
   * and after the household's lock, each time about the ban as it was read
   * just before. Both take the lock a ban takes: a lift for the reason
   * {@link lift} gives, and a reason change because two of them must not read
   * the same reason, or the audit entry records a change that wasn't one, or
   * misses one (#245). 404 when the user isn't banned, told only to a caller
   * the answer under the lock lets through.
   *
   * The question names the ban by its id, as invite revoke names the invite
   * (#164): an API key scoped to one ban holds its grant only on that id, and
   * a denial scoped to one ban matches only an instance that names it.
   */
  private async findBanAsAuthority(
    tx: Prisma.TransactionClient,
    householdId: string,
    userId: string,
    action: typeof Action.update | typeof Action.delete,
  ) {
    const before = await this.findBan(tx, householdId, userId);
    await this.assertBanAuthority(tx, householdId, action, before?.id);

    await lockHouseholdForRoleTransition(tx, householdId);

    const ban = await this.findBan(tx, householdId, userId);
    await this.assertBanAuthority(tx, householdId, action, ban?.id);

    if (!ban) {
      throw this.banNotFound(householdId, userId);
    }

    return ban;
  }

  private findBan(tx: Prisma.TransactionClient, householdId: string, userId: string) {
    return tx.householdBan.findUnique({
      where: { householdId_userId: { householdId, userId } },
      select: HOUSEHOLD_BAN_SELECT,
    });
  }

  /**
   * Runs a write to a ban that was read a moment before. Two lifts sent at
   * once, as a double-click sends them, both find the ban under the
   * household's lock, and the write that lands second finds it gone. It
   * answers 404, as a read that found it gone does, rather than a 500.
   */
  private async writeToBan<T>(householdId: string, userId: string, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (error) {
      if (isPrismaDependentRecordNotFoundError(error)) {
        throw this.banNotFound(householdId, userId);
      }

      throw error;
    }
  }

  /**
   * Inserts the ban. The banned user's row is held from step 3 of {@link ban},
   * so they can't be deleted before this. Should the insert's foreign key fail
   * all the same, the answer is 404, as for a user never found, rather than a
   * 500.
   */
  private async recordBan(tx: Prisma.TransactionClient, data: Prisma.HouseholdBanUncheckedCreateInput) {
    try {
      return await tx.householdBan.create({ data, select: HOUSEHOLD_BAN_SELECT });
    } catch (error) {
      // Whoever bans them can have gone too, which the api answers for every
      // write (#1824).
      const overActor = identifiesConstraint(
        foreignKeyIdentity(error),
        ['household_bans_banned_by_id_fkey'],
        ['banned_by_id'],
        ['bannedById'],
      );

      if (isPrismaForeignKeyConstraintError(error) && !overActor) {
        throw new NotFoundException(t('errors.user.not_found', { id: data.userId }));
      }

      throw error;
    }
  }

  private banNotFound(householdId: string, userId: string): NotFoundException {
    return new NotFoundException(t('errors.household.ban_not_found', { userId, householdId }));
  }

  /**
   * Asks whether the acting user may `action` a ban from this household, of
   * the household's whole roster as `client` reads it, as the invite routes
   * ask: a roster cut down to the caller's own row would pass a `none` or
   * `every` clause it should refuse. An action on an existing ban names it by
   * `banId`.
   */
  private async assertBanAuthority(
    client: DatabaseService | Prisma.TransactionClient,
    householdId: string,
    action: BanAction,
    banId?: string,
  ): Promise<void> {
    const members = await readRoster(client, householdId);
    const named = banId === undefined ? {} : { id: banId };

    this.abilityService.assertCurrentActorCan(action, ResourceType.HouseholdBan, {
      ...named,
      householdId,
      household: { members },
    });
  }
}
