import { emitAfterCommit } from '@bge/actor-context';
import {
  constraintIdentity,
  DatabaseService,
  identifiesConstraint,
  InviteStatus,
  InviteType,
  isIdentifiedConstraint,
  isPrismaUniqueConstraintError,
  Prisma,
} from '@bge/database';
import { t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomBytes } from 'node:crypto';
import type { ContextualInviteType } from './constants/invite.constants';
import {
  DEFAULT_INVITE_TTL_MS,
  INVITE_TOKEN_BYTES,
  INVITE_TOKEN_MINT_ATTEMPTS,
  INVITE_TOKEN_UNIQUE_COLUMNS,
  INVITE_TOKEN_UNIQUE_INDEX,
  isContextualInviteType,
  OUTSTANDING_INVITE_STATUSES,
  OUTSTANDING_INVITE_UNIQUE_COLUMNS,
  OUTSTANDING_INVITE_UNIQUE_FIELDS,
  OUTSTANDING_INVITE_UNIQUE_INDEXES,
} from './constants/invite.constants';
import type {
  InviteDomainEvent,
  InviteSnapshot,
  InviteTransitionEvent,
  InviteTransitionEventClass,
} from './events/invite.events';
import {
  InviteAcceptedEvent,
  InviteApprovedEvent,
  InviteCreatedEvent,
  InviteDeclinedEvent,
  InviteExpiredEvent,
  InviteRevokedEvent,
  InviteWithdrawnEvent,
  toInviteSnapshot,
} from './events/invite.events';
import type {
  ApproveInviteParams,
  CreateInviteParams,
  ExpireOutstandingInvitesParams,
  InviteAcceptance,
  InviteApproval,
  InviteContextScope,
  InviteCreation,
  InviteDeclination,
  InviteOffer,
  InviteOutcome,
  InvitePartyLookup,
  InviteRevocation,
  InviteScopeOf,
  InviteTarget,
  InviteWithdrawal,
  OutstandingInviteExpiry,
  OutstandingInviteRevocation,
  OutstandingInviteWithholding,
  RespondToInviteParams,
  RevokeInviteParams,
  WithdrawInviteParams,
} from './interfaces';
import { isOutstandingInviteStatus, withEffectiveInviteStatus } from './invite-expiry';
import { inviteNotOutstanding } from './invite-refusals';
import type { InvitePartyView, InviteTransitionRow } from './read-shapes';
import { CONTEXT_INVITE_SELECT, INVITE_SNAPSHOT_SELECT, PARTY_INVITE_SELECT, TRANSITION_SELECT } from './read-shapes';

/**
 * A client for a read that takes no lock. The party read runs on the lib's own
 * client; a transition's read runs on the caller's transaction so the guarded
 * update that follows sees the same row. Either is correct for the lookup
 * itself, which is why both are admitted here and nowhere else.
 */
type ReadClient = DatabaseService | Prisma.TransactionClient;

/**
 * Trims and lower-cases an address, and treats an empty one as absent. The
 * partial unique index on `(household_id, invitee_email)` compares the column
 * as stored, so this is what makes `Sam@Example.test` and `sam@example.test`
 * the same outstanding invite.
 *
 * Exported so a caller comparing an invite's address with an account's
 * compares it as the lib stores it (#278's gate).
 */
export function normalizeInviteeEmail(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase();

  return normalized ? normalized : null;
}

/**
 * What {@link InviteService.findAcceptableWithin} reads: the row a transition
 * reads, plus whether it was sent to wait for an approver. Internal to the
 * lib, like the transition's own select.
 */
const ACCEPTABLE_SELECT = { ...TRANSITION_SELECT, needsApproval: true } as const satisfies Prisma.InviteSelect;

/** The column each invite type that names a context names it by. */
const CONTEXT_COLUMN = {
  [InviteType.Household]: 'householdId',
  [InviteType.Event]: 'eventId',
} as const satisfies Record<ContextualInviteType, 'householdId' | 'eventId'>;

/**
 * How an invitee reaches an invite without its link: named by id, or by an
 * address the consumer vouches is theirs (#163). An invite by address matches
 * only while it names no account and is not withheld (#278): the mark exists
 * to keep the invite from whoever holds the address.
 */
function inviteeReach(actingUserId: string, vouchedEmail: string | null): Prisma.InviteWhereInput[] {
  const reach: Prisma.InviteWhereInput[] = [{ inviteeId: actingUserId }];

  if (vouchedEmail !== null) {
    reach.push({ inviteeId: null, inviteeEmail: vouchedEmail, withheld: false });
  }

  return reach;
}

/**
 * The invites a user has received, as a `where` fragment a listing filters by
 * (#163's inbox). They are the rows the user reaches as invitee by id, through
 * the same rule the party read and the invitee's transitions apply, so every
 * row listed is one its reader can answer by id. An invite they sent is never
 * one they received, even when the address on it is their own.
 *
 * Pair it with a status and expiry filter; this says only whose invites they are.
 */
export function receivedInviteWhere(actingUserId: string, vouchedEmail?: string | null): Prisma.InviteWhereInput {
  return {
    inviterId: { not: actingUserId },
    OR: inviteeReach(actingUserId, normalizeInviteeEmail(vouchedEmail)),
  };
}

/**
 * Narrows a transition row to one of the client shapes, key by key.
 *
 * Every key of both shapes is on `TRANSITION_SELECT` (`read-shapes.spec.ts`
 * pins the subset), so this never reads a missing key; the cast says only that
 * the result has the shape's type, which the key-by-key copy guarantees. A
 * spread of the row would hand the caller the snapshot scalars as well, and
 * the context shape exists precisely to withhold some of those.
 */
function project<Select extends Prisma.InviteSelect>(
  row: InviteTransitionRow,
  select: Select,
): Prisma.InviteGetPayload<{ select: Select }> {
  const source: Record<string, unknown> = row;
  const view: Record<string, unknown> = {};

  for (const key of Object.keys(select)) {
    view[key] = source[key];
  }

  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the payload of a generic `Select` is a type TypeScript can't evaluate, so it can't check the key-by-key copy against it (#1321)
  return view as Prisma.InviteGetPayload<{ select: Select }>;
}

/**
 * One status transition, as each of the five public transitions describes
 * itself to {@link InviteService.transitionWithin}.
 *
 * Every transition binds its read to something: a party's to the acting user,
 * a context authority's to the context the caller's authority covers. The
 * union makes an unbound read unwritable, since such a read would move
 * whatever row the id named, whoever was authorized over it.
 */
type TransitionSpec<Select extends Prisma.InviteSelect, Event extends InviteTransitionEvent> = {
  /**
   * Whether the actor is the one this transition needs, once the row is read:
   * the invitee, the inviter, or for a revoke anyone but the inviter. Throws 403.
   */
  readonly assertRole?: (row: InviteTransitionRow) => void;

  /** The statuses the transition may start from. Throws 409 otherwise; runs again on a guard miss. */
  readonly assertStatus: (row: InviteTransitionRow) => void;

  readonly data: (now: Date) => Prisma.InviteUncheckedUpdateManyInput;
  readonly event: InviteTransitionEventClass<Event>;
  readonly target: InviteTarget;
  readonly view: Select;
} & (
  | {
      /** The acting user when the transition is a party's. Scopes the read: a stranger gets a miss. */
      readonly partyOf: string;

      /** The type the consumer handles. Scopes the read: an invite of another type gets a miss. */
      readonly type: InviteType;

      /** An address the consumer vouches is the acting user's, normalized. Widens the read to invites by it. */
      readonly vouchedEmail?: string | null;
    }
  | {
      /** The context the caller's authority covers when the transition is a context authority's. Scopes the read: an id from another context gets a miss. */
      readonly scope: InviteContextScope;
    }
);

/**
 * The polymorphic invite lifecycle (#161), as primitives a context owner
 * drives inside its own transaction.
 *
 * ## The seam
 *
 * Every write is a `*Within(tx, …)` taking the caller's
 * `Prisma.TransactionClient`, the shape of `HouseholdMemberService.addMemberWithin`.
 * The consumer owns the transaction because it owns the post-commit duties
 * that go with it: admitting the member an accept implies, invalidating
 * ability caches, emitting its own domain events. Each primitive hands back
 * the row as the caller may show it and the domain event to announce; the
 * caller emits that event AFTER commit through {@link emit}, so a rollback
 * never announces a transition it undid.
 *
 * ## Who may do what
 *
 * A party's read or transition binds its `where` to the acting user as
 * inviter or invitee, so a stranger meets a miss rather than a refusal. An
 * email-only invite, which has no invitee id, is reached by the token its link
 * carries instead, or by an address the consumer vouches is the acting user's
 * (#163). Context authority is the consumer's to assert before
 * calling: an owner or admin revoking, an approver approving. The lib never
 * checks a household or event role, and needs no `read` grant on `Invite` to
 * do its work. It does refuse a revoke by the invite's own inviter, who
 * withdraws it instead. What it does bind is the context that assertion was about: a
 * context transition takes the `scope` the caller's authority covers and
 * carries it into the read, so an invite id from another context meets the
 * same miss a stranger does.
 *
 * ## How a transition is made safe
 *
 * The row is read, refused for the right reason if it cannot move, and then
 * updated with its CURRENT status in the `where`. A concurrent transition
 * between the read and the update leaves that guard unmatched; the row is
 * re-read and the miss reported as the transition it now refuses, never as an
 * overwrite of the rival's result. Reading first rather than updating first is
 * what lets every domain event carry the status the row actually left, which
 * a decline from either outstanding status cannot otherwise know.
 *
 * ## Expiry
 *
 * Reads compute it (`effectiveInviteStatus`); a transition that meets an
 * outstanding row past its date persists `Expired` and refuses. That stamp is
 * written on the lib's own connection rather than the caller's transaction,
 * because the refusal is thrown and rolls the caller's transaction back, and
 * the refusal never waits on it. A create stamps the expired rivals the new
 * row would otherwise collide with, inside the caller's transaction, ahead
 * of its insert. `expireOutstandingWithin` persists the rows nobody touched,
 * for #165's sweep.
 */
@Injectable()
export class InviteService {
  private readonly logger = new Logger(InviteService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * An invite as one of its parties sees it, with its status as it stands
   * right now: an outstanding row past its date reads `Expired` whatever the
   * row still says, and nothing is written. The invitee reaches an email-only
   * invite by the token its link carries, or by id through an address the
   * consumer vouches for; a stranger, by any route, gets 404 rather than
   * confirmation that the invite exists.
   */
  async findForParty({ target, actingUserId, vouchedEmail }: InvitePartyLookup): Promise<InvitePartyView> {
    const row = await this.loadForParty(this.db, target, actingUserId, normalizeInviteeEmail(vouchedEmail));

    return withEffectiveInviteStatus(project(row, PARTY_INVITE_SELECT));
  }

  /**
   * The context an invite of the party's belongs to, read on the caller's
   * transaction BEFORE it locks that context (#163). An accept that admits a
   * member locks the household row before it moves the invite (README, "The
   * seam"), and the party view leaves the household's id out, so the consumer
   * learns which row to lock here.
   *
   * Bound as the party's transitions are, and to the type the consumer
   * handles: a stranger, or an invite of another type, meets the 404 the
   * transition would give, before any context is named to them. The role and
   * status checks are the transition's. No lock is taken, so the order the
   * consumer locks in is its own.
   *
   * A consumer that locks nothing has no use for it: a transition binds the
   * type in its own read (#164).
   */
  async findPartyScopeWithin<Type extends ContextualInviteType>(
    tx: Prisma.TransactionClient,
    { target, actingUserId, vouchedEmail }: InvitePartyLookup,
    type: Type,
  ): Promise<InviteScopeOf<Type>> {
    const row = await tx.invite.findFirst({
      where: { ...this.partyWhere(target, actingUserId, normalizeInviteeEmail(vouchedEmail)), type },
      select: { id: true, householdId: true, eventId: true },
    });

    if (!row) {
      return this.refuseMissing(target);
    }

    const column = CONTEXT_COLUMN[type];
    const contextId = row[column];

    // `createWithin` never writes such a row, so this is drift in the data,
    // and the party is not the one to blame for it.
    if (contextId === null) {
      throw new Error(`Invite ${row.id} is a ${type} invite that names no ${type.toLowerCase()}`);
    }

    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a computed key looked up by the generic `Type` widens to a string index, which TypeScript can't relate to `InviteScopeOf<Type>` (#1321)
    return { [column]: contextId } as InviteScopeOf<Type>;
  }

  /**
   * The type of an invite of the party's, read on the caller's transaction
   * (#742). A party route serves every kind of invite, so it learns here which
   * responder to hand the invite to, and a stranger meets the same 404 the
   * transition would give rather than learning the invite exists.
   *
   * Bound as `findPartyScopeWithin` is. A System or Campaign invite meets the
   * same 404: no party route handles those kinds, and answering with their
   * type would confirm the invite to someone with no business with it.
   */
  async findPartyTypeWithin(
    tx: Prisma.TransactionClient,
    { target, actingUserId, vouchedEmail }: InvitePartyLookup,
  ): Promise<ContextualInviteType> {
    const row = await tx.invite.findFirst({
      where: this.partyWhere(target, actingUserId, normalizeInviteeEmail(vouchedEmail)),
      select: { type: true },
    });

    if (!row || !isContextualInviteType(row.type)) {
      return this.refuseMissing(target);
    }

    return row.type;
  }

  /**
   * Opens an invite. `Pending`, or `AwaitingApproval` when the consumer wants
   * an approver first (`needsApproval`), as a household does for a member's
   * invite under its member invite policy (#166).
   *
   * A second outstanding invite to the same invitee for the same context is
   * refused by the database, not by a lookup here: the partial unique indexes
   * of `20261012000000_invite_outstanding_unique` raise P2002 and it is mapped
   * to 409. A settled invite sits outside those indexes, so a re-invite after
   * a decline or an expiry is a fresh row with a fresh token. An invite that
   * expired but was never stamped is still inside them, so the create stamps
   * such rivals `Expired` first, on the caller's transaction, and hands their
   * events back beside its own.
   */
  async createWithin(tx: Prisma.TransactionClient, params: CreateInviteParams): Promise<InviteCreation> {
    const initiatedAt = new Date();
    const inviteeId = params.inviteeId ?? null;
    const inviteeEmail = normalizeInviteeEmail(params.inviteeEmail);

    if (inviteeId === null && inviteeEmail === null) {
      throw new BadRequestException(t('errors.invite.invitee_required'));
    }

    if (inviteeId === params.inviterId) {
      throw new BadRequestException(t('errors.invite.self_invite'));
    }

    // The mark hides an invite from whoever holds its address. An invitee
    // named by id reaches it through the party read whatever the mark says.
    // A consumer's mistake rather than the user's, so a bare 500 that names
    // nothing.
    if (params.withheld && inviteeId !== null) {
      throw new Error('An invite can be withheld only when it names no invitee, who would otherwise reach it by id');
    }

    const context = this.contextOf(params);
    const expiresAt = params.expiresAt ?? new Date(initiatedAt.getTime() + DEFAULT_INVITE_TTL_MS);

    if (expiresAt <= initiatedAt) {
      throw new BadRequestException(t('errors.invite.expires_in_past'));
    }

    const expired = await this.expireRivalsWithin(tx, context, { inviteeId, inviteeEmail }, initiatedAt);
    const token = await this.mintTokenWithin(tx);

    try {
      const row = await tx.invite.create({
        data: {
          type: params.type,
          status: params.needsApproval ? InviteStatus.AwaitingApproval : InviteStatus.Pending,
          inviterId: params.inviterId,
          inviteeId,
          inviteeEmail,
          inviteeName: params.inviteeName ?? null,
          householdId: params.householdId ?? null,
          eventId: params.eventId ?? null,
          roleId: params.roleId ?? null,
          message: params.message ?? null,
          metadata: params.metadata,
          needsApproval: params.needsApproval ?? false,
          withheld: params.withheld ?? false,
          token,
          expiresAt,
        },
        select: TRANSITION_SELECT,
      });

      return {
        invite: project(row, PARTY_INVITE_SELECT),
        event: new InviteCreatedEvent(toInviteSnapshot(row), initiatedAt),
        expired,
      };
    } catch (error) {
      throw this.translateCreateFailure(error);
    }
  }

  /**
   * The invitee accepts. From `Pending` only: an `AwaitingApproval` invite is
   * not yet the invitee's to accept, and the refusal says so rather than
   * reporting it as settled.
   *
   * The caller admits the member in the same transaction (#163); nothing here
   * touches the roster.
   */
  acceptWithin(tx: Prisma.TransactionClient, params: RespondToInviteParams): Promise<InviteAcceptance> {
    return this.transitionWithin(tx, {
      ...this.asInvitee(params),
      assertStatus: (row) => this.assertAcceptable(row),
      data: (now) => ({
        status: InviteStatus.Accepted,
        respondedAt: now,
        // Binds an email-only invite to the user who accepted it. A no-op on a
        // user-bound row, whose invitee the role check already matched.
        inviteeId: params.actingUserId,
      }),
      view: PARTY_INVITE_SELECT,
      event: InviteAcceptedEvent,
    });
  }

  /**
   * The invite an invitee is about to accept, refused exactly as
   * {@link acceptWithin} refuses it, for a consumer that asks something of the
   * invite before accepting it: whether its inviter could still send it, for a
   * household (#747). Nothing is written but the expiry stamp an expired invite
   * leaves, as the accept leaves it.
   *
   * Asked before the accept, never after: an accept that went through has
   * already bound an invite by address to the acting user, and no later write
   * in the transaction could take that back without a trace. A consumer whose
   * answer is no revokes the invite instead, through {@link revokeWithin}; one
   * whose answer is yes calls {@link acceptWithin}, which reads the row again
   * and guards its write on what it read.
   */
  async findAcceptableWithin(tx: Prisma.TransactionClient, params: RespondToInviteParams): Promise<InviteOffer> {
    const now = new Date();
    const { target, partyOf, vouchedEmail, type, assertRole } = this.asInvitee(params);

    const row = await tx.invite.findFirst({
      where: { ...this.partyWhere(target, partyOf, vouchedEmail), type },
      select: ACCEPTABLE_SELECT,
    });

    if (!row) {
      return this.refuseMissing(target);
    }

    assertRole(row);
    this.refuseIfExpired(row, now);
    this.assertAcceptable(row);

    return { id: row.id, inviterId: row.inviterId, role: row.role, needsApproval: row.needsApproval };
  }

  /**
   * The invitee declines, from either outstanding status. A refusal is never
   * gated on someone else's approval.
   */
  declineWithin(tx: Prisma.TransactionClient, params: RespondToInviteParams): Promise<InviteDeclination> {
    return this.transitionWithin(tx, {
      ...this.asInvitee(params),
      assertStatus: (row) => this.assertFrom(row, OUTSTANDING_INVITE_STATUSES),
      data: (now) => ({
        status: InviteStatus.Declined,
        respondedAt: now,
        // Records who declined an email-only invite, as accept records who took it.
        inviteeId: params.actingUserId,
      }),
      view: PARTY_INVITE_SELECT,
      event: InviteDeclinedEvent,
    });
  }

  /** The inviter takes the invite back, from either outstanding status. */
  withdrawWithin(
    tx: Prisma.TransactionClient,
    { inviteId, actingUserId, type }: WithdrawInviteParams,
  ): Promise<InviteWithdrawal> {
    return this.transitionWithin(tx, {
      target: { inviteId },
      partyOf: actingUserId,
      type,
      assertRole: (row) => this.assertInviter(row, actingUserId),
      assertStatus: (row) => this.assertFrom(row, OUTSTANDING_INVITE_STATUSES),
      data: (now) => ({ status: InviteStatus.Withdrawn, respondedAt: now }),
      view: PARTY_INVITE_SELECT,
      event: InviteWithdrawnEvent,
    });
  }

  /**
   * A context authority cancels someone else's invite, from either
   * outstanding status. The caller has asserted that authority over `scope`,
   * and the read binds to the scope rather than to a party, so an id from
   * another context is a miss. The invite's own inviter is refused with 403
   * whatever their authority: they withdraw it instead (#164). Returns the
   * context shape: a revoker is not a party and does not see the address or
   * the message.
   */
  revokeWithin(
    tx: Prisma.TransactionClient,
    { inviteId, revokerId, scope }: RevokeInviteParams,
  ): Promise<InviteRevocation> {
    return this.transitionWithin(tx, {
      target: { inviteId },
      scope,
      assertRole: (row) => this.assertNotInviter(row, revokerId),
      assertStatus: (row) => this.assertFrom(row, OUTSTANDING_INVITE_STATUSES),
      data: (now) => ({ status: InviteStatus.Revoked, respondedAt: now }),
      view: CONTEXT_INVITE_SELECT,
      event: InviteRevokedEvent,
    });
  }

  /**
   * An approver opens an `AwaitingApproval` invite to its invitee, stamping
   * who approved and when (#166). The caller has asserted the approver's
   * authority over `scope`, and the read binds to it as a revoke's does. An
   * `expiresAt` restarts the invitee's window; an invite that expired while it
   * waited is refused 409 like any other, not reopened.
   *
   * A settled invite is refused as every other transition refuses one, coded
   * `INVITE_NOT_OUTSTANDING` with its `state`, so an expired invite answers the
   * same whether or not the sweep has stamped it yet (#1513). Only a `Pending`
   * one, still outstanding but past approval, gets its own refusal.
   */
  async approveWithin(
    tx: Prisma.TransactionClient,
    { inviteId, approverId, scope, expiresAt }: ApproveInviteParams,
  ): Promise<InviteApproval> {
    if (expiresAt !== undefined && expiresAt <= new Date()) {
      throw new BadRequestException(t('errors.invite.expires_in_past'));
    }

    return this.transitionWithin(tx, {
      target: { inviteId },
      scope,
      assertStatus: (row) => {
        this.assertFrom(row, OUTSTANDING_INVITE_STATUSES);

        if (row.status !== InviteStatus.AwaitingApproval) {
          throw new ConflictException(t('errors.invite.not_awaiting_approval', { id: row.id }));
        }
      },
      data: (now) => ({
        status: InviteStatus.Pending,
        approvedById: approverId,
        approvedAt: now,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      }),
      view: CONTEXT_INVITE_SELECT,
      event: InviteApprovedEvent,
    });
  }

  /**
   * Closes every outstanding invite into a context, as a household's soft
   * delete does. Expired-but-unstamped rows are revoked with the rest: the
   * context is gone, and there is nobody left to tell "expired" instead.
   *
   * The caller has locked its context row by the time this runs, so the lock
   * order it sets is context row, then invites. A consumer that holds its
   * context row and transitions a single invite in one transaction takes them
   * in the same order (README, "The seam").
   */
  async revokeOutstandingWithin(
    tx: Prisma.TransactionClient,
    scope: InviteContextScope,
  ): Promise<OutstandingInviteRevocation> {
    const now = new Date();
    const { events } = await this.settleOutstandingWithin(
      tx,
      scope,
      { status: InviteStatus.Revoked, respondedAt: now },
      InviteRevokedEvent,
      now,
    );

    return { count: events.length, events };
  }

  /**
   * Closes every outstanding invite into the events of one household, as the
   * household's soft delete does beside {@link revokeOutstandingWithin} for
   * its own (#742). A household's events go when it goes: no event read
   * reaches one (`liveEventWhere`), and accepting an invite to one answers
   * 404. Left open, each would count as its invitee's outstanding invite to
   * that event until the sweep stamped it `Expired`, telling an audit reader
   * and a webhook "expired" when the delete is what ended it.
   *
   * Expired-but-unstamped rows are revoked with the rest, for the reason
   * {@link revokeOutstandingWithin} gives. The caller has locked the
   * household's row by the time this runs, so the lock order is household
   * row, then invites. No write that locks an event invite first goes on to
   * lock its household's row: an accept locks the event's row and then the
   * invite, and reads the household without a lock.
   */
  async revokeOutstandingToHouseholdEventsWithin(
    tx: Prisma.TransactionClient,
    householdId: string,
  ): Promise<OutstandingInviteRevocation> {
    const now = new Date();
    const { events } = await this.settleOutstandingWithin(
      tx,
      { type: InviteType.Event, event: { is: { householdId } } },
      { status: InviteStatus.Revoked, respondedAt: now },
      InviteRevokedEvent,
      now,
    );

    return { count: events.length, events };
  }

  /**
   * Closes the outstanding invites into a context that one user sent, or that
   * name them by id, as their leaving it does (#747). Their invites end with
   * the authority that sent them, and an invite to them would let them back
   * in.
   *
   * Invites to their address are left open. Revoking those would tell each
   * inviter whose address it was; keeping someone out for good is a household
   * ban's (#782).
   *
   * The caller locks its context row first, as for
   * {@link revokeOutstandingWithin}. The user's own invites are revoked with
   * the rest, so `invite.revoked` here is never a withdraw: the user did not
   * take them back, their leaving ended them.
   */
  async revokeOutstandingOfUserWithin(
    tx: Prisma.TransactionClient,
    scope: InviteContextScope,
    userId: string,
  ): Promise<OutstandingInviteRevocation> {
    const now = new Date();
    const { events } = await this.settleOutstandingWithin(
      tx,
      { ...scope, OR: [{ inviterId: userId }, { inviteeId: userId }] },
      { status: InviteStatus.Revoked, respondedAt: now },
      InviteRevokedEvent,
      now,
    );

    return { count: events.length, events };
  }

  /**
   * Closes the outstanding invites into a context that one user sent, all but
   * those `keep` answers true for, as a change to that user's standing in it
   * does (#1522). The caller asks there whether they could still send each.
   * Invites that name the user as invitee are left alone: they are other
   * people's to take back.
   *
   * The caller locks its context row first, as for
   * {@link revokeOutstandingWithin}. The write restates the guard, so an
   * invite settled since the read stays as it was.
   */
  async revokeOutstandingSentByWithin(
    tx: Prisma.TransactionClient,
    scope: InviteContextScope,
    inviterId: string,
    keep: (invite: InviteSnapshot) => Promise<boolean>,
  ): Promise<OutstandingInviteRevocation> {
    const sent = await tx.invite.findMany({
      where: { ...scope, inviterId, status: { in: [...OUTSTANDING_INVITE_STATUSES] } },
      select: INVITE_SNAPSHOT_SELECT,
    });
    const ending: string[] = [];

    for (const row of sent) {
      if (!(await keep(toInviteSnapshot(row)))) {
        ending.push(row.id);
      }
    }

    if (ending.length === 0) {
      return { count: 0, events: [] };
    }

    const now = new Date();
    const { events } = await this.settleOutstandingWithin(
      tx,
      { ...scope, inviterId, id: { in: ending } },
      { status: InviteStatus.Revoked, respondedAt: now },
      InviteRevokedEvent,
      now,
    );

    return { count: events.length, events };
  }

  /**
   * Withholds the outstanding invites into a context that name no user and
   * go to one address, as a household ban does to the banned user's address
   * (#782). A withheld invite is unreachable by id, by address and by its
   * link, and its inviter sees no change: it still reads as sent.
   *
   * Never revoked: revoking would tell each inviter whose address it was. Nor
   * announced, for the same reason, so no events come back.
   *
   * One guarded update, with no limit. The caller locks its context row
   * first, as for {@link revokeOutstandingWithin}.
   */
  async withholdOutstandingToAddressWithin(
    tx: Prisma.TransactionClient,
    scope: InviteContextScope,
    email: string,
  ): Promise<OutstandingInviteWithholding> {
    const inviteeEmail = normalizeInviteeEmail(email);

    // A consumer's mistake, so a bare 500. A blank address normalises to
    // null, which would match the invites that name no address at all.
    if (inviteeEmail === null) {
      throw new Error('An address to withhold invites to must not be blank');
    }

    const { count } = await tx.invite.updateMany({
      where: {
        ...scope,
        inviteeId: null,
        inviteeEmail,
        withheld: false,
        status: { in: [...OUTSTANDING_INVITE_STATUSES] },
      },
      data: { withheld: true },
    });

    return { count };
  }

  /**
   * Releases the withheld outstanding invites into a context to one address,
   * as lifting a household ban does (#782), all but those `keepWithheld`
   * answers true for: the caller asks there whatever else still withholds an
   * invite, such as #278's gate. A released invite is reachable by its
   * address again, as if it had never been withheld. Its inviter sees no
   * change, since a withheld invite already read as sent.
   *
   * Not announced: a released invite's status doesn't change, and an event
   * would carry a withheld invite to the audit log. The caller tells the
   * invitee, if anyone, from the snapshots it gets back.
   *
   * The caller locks its context row first, against every write that reads
   * or withholds these invites, so the read and the update see one set. The
   * update restates the guard, so a row the expiry sweep stamped in between
   * stays as it was.
   */
  async releaseWithheldToAddressWithin(
    tx: Prisma.TransactionClient,
    scope: InviteContextScope,
    email: string,
    keepWithheld: (invite: InviteSnapshot) => Promise<boolean>,
  ): Promise<InviteSnapshot[]> {
    const inviteeEmail = normalizeInviteeEmail(email);

    // A consumer's mistake, so a bare 500, as for the withhold.
    if (inviteeEmail === null) {
      throw new Error('An address to release invites to must not be blank');
    }

    const guard: Prisma.InviteWhereInput = {
      ...scope,
      inviteeId: null,
      inviteeEmail,
      withheld: true,
      status: { in: [...OUTSTANDING_INVITE_STATUSES] },
    };

    const withheld = await tx.invite.findMany({ where: guard, select: INVITE_SNAPSHOT_SELECT });
    const releasing: string[] = [];

    for (const row of withheld) {
      if (!(await keepWithheld(toInviteSnapshot(row)))) {
        releasing.push(row.id);
      }
    }

    if (releasing.length === 0) {
      return [];
    }

    const released = await tx.invite.updateManyAndReturn({
      where: { ...guard, id: { in: releasing } },
      data: { withheld: false },
      select: INVITE_SNAPSHOT_SELECT,
    });

    return released.map(toInviteSnapshot);
  }

  /**
   * Stamps `Expired` on outstanding invites of every type whose window has
   * closed, at most `limit` from each outstanding status: the rows no read,
   * transition or create has stamped, for #165's sweep. Status only, as the
   * other two stamps write it: nobody responded.
   *
   * Bounded so the caller can keep each transaction, and the row locks it
   * holds, short. A caller draining a backlog stops on `drained`, not on a
   * count below `limit`: a rival that settles part of a full read leaves the
   * count short with more still overdue.
   */
  async expireOutstandingWithin(
    tx: Prisma.TransactionClient,
    { limit }: ExpireOutstandingInvitesParams,
  ): Promise<OutstandingInviteExpiry> {
    // A consumer's mistake, so a bare 500. `take: 0` reads nothing, so no read
    // would ever come back under the limit and a batch loop would never stop.
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error('The expiry limit must be a positive integer');
    }

    const now = new Date();
    const { events, drained } = await this.settleOutstandingWithin(
      tx,
      { expiresAt: { lte: now } },
      { status: InviteStatus.Expired },
      InviteExpiredEvent,
      now,
      limit,
    );

    return { count: events.length, events, drained };
  }

  /**
   * Announces the domain events a primitive handed back. A consumer calls this
   * only AFTER its transaction commits, and nothing waits for the listeners:
   * by then the transition is committed, and surfacing a listener's failure as
   * the request's failure would report a 500 for an operation that succeeded.
   *
   * Each is emitted through `emitAfterCommit`, which logs a listener's throw
   * rather than rethrowing it and says why, so the remaining domain events
   * still go out.
   */
  emit(events: readonly InviteDomainEvent[]): void {
    for (const event of events) {
      emitAfterCommit(this.events, this.logger, event.eventName, event, `invite ${event.subjectId}`);
    }
  }

  /**
   * The shape every transition shares: read the row, bound to the party or to
   * the context the caller's authority covers, refuse it for the right reason
   * if it cannot move, update it with the status it was read in as the guard,
   * and hand back the view and the domain event.
   */
  private async transitionWithin<Select extends Prisma.InviteSelect, Event extends InviteTransitionEvent>(
    tx: Prisma.TransactionClient,
    spec: TransitionSpec<Select, Event>,
  ): Promise<InviteOutcome<Prisma.InviteGetPayload<{ select: Select }>, Event>> {
    const now = new Date();
    const current =
      'partyOf' in spec
        ? await this.loadForParty(tx, spec.target, spec.partyOf, spec.vouchedEmail ?? null, spec.type)
        : await this.loadForContext(tx, spec.target, spec.scope);

    spec.assertRole?.(current);
    this.refuseIfExpired(current, now);
    spec.assertStatus(current);

    const after = await this.applyWithin(tx, current, spec.data(now), (latest) => {
      this.refuseIfExpired(latest, now);
      spec.assertStatus(latest);
    });

    return {
      invite: project(after, spec.view),
      event: new spec.event(toInviteSnapshot(current), toInviteSnapshot(after), now),
    };
  }

  /**
   * The context column an invite of this type names, with the other refused.
   *
   * A row carrying both ids would sit inside both context indexes, blocking an
   * unrelated invite to the same person in the other context, and would be
   * revoked when either context closed. A `System` or `Campaign` invite names
   * neither: the campaign column is not on the model yet, and a household or
   * event id on such a row would put it inside an index it does not belong to.
   */
  private contextOf(params: CreateInviteParams): Prisma.InviteWhereInput | null {
    const householdId = params.householdId ?? null;
    const eventId = params.eventId ?? null;

    switch (params.type) {
      case InviteType.Household:
        if (!householdId) {
          throw new BadRequestException(t('errors.invite.household_required'));
        }

        if (eventId) {
          throw new BadRequestException(t('errors.invite.context_mismatch', { type: params.type }));
        }

        return { householdId };
      case InviteType.Event:
        if (!eventId) {
          throw new BadRequestException(t('errors.invite.event_required'));
        }

        if (householdId) {
          throw new BadRequestException(t('errors.invite.context_mismatch', { type: params.type }));
        }

        return { eventId };
      default:
        if (householdId || eventId) {
          throw new BadRequestException(t('errors.invite.context_mismatch', { type: params.type }));
        }

        return null;
    }
  }

  /**
   * Stamps `Expired` on the outstanding rows the new invite would collide with
   * whose window has closed, so the partial unique index no longer counts
   * them. On the caller's transaction, ahead of the insert: the two commit
   * together, and if the insert fails for another reason the stamp is undone
   * with it and the next attempt simply makes it again.
   *
   * Only the pairs the new row will occupy are searched: this invitee's id and
   * address under this context. Nothing else's rows are touched; the sweep
   * (#165) is for those.
   */
  private async expireRivalsWithin(
    tx: Prisma.TransactionClient,
    context: Prisma.InviteWhereInput | null,
    party: { readonly inviteeEmail: string | null; readonly inviteeId: string | null },
    now: Date,
  ): Promise<InviteExpiredEvent[]> {
    if (context === null) {
      return [];
    }

    const parties: Prisma.InviteWhereInput[] = [];

    if (party.inviteeId !== null) {
      parties.push({ inviteeId: party.inviteeId });
    }

    if (party.inviteeEmail !== null) {
      parties.push({ inviteeEmail: party.inviteeEmail });
    }

    const { events } = await this.settleOutstandingWithin(
      tx,
      { ...context, OR: parties, expiresAt: { lte: now } },
      { status: InviteStatus.Expired },
      InviteExpiredEvent,
      now,
    );

    return events;
  }

  /**
   * Moves every outstanding row matching `where` to one terminal status, one
   * guarded statement per source status, so each domain event carries the
   * status its row actually left and a row a rival settles in between is
   * simply not returned rather than announced.
   *
   * The statements run in `OUTSTANDING_INVITE_STATUSES` order, which that
   * constant explains: `AwaitingApproval` first, because a rival approve only
   * ever moves a row the other way, and the `Pending` statement then still
   * meets it. The other order let such a row through.
   *
   * A `limit` caps each statement. It is applied by reading that many ids and
   * restating the guard beside them, never through `updateManyAndReturn`'s
   * own `limit`: Prisma puts the `where` only inside the
   * `id IN (SELECT … LIMIT n)` it generates for that. Under read committed, a
   * row a rival settles while the statement waits on its lock is rechecked
   * against the outer `where`, which names only the id, so the rival's
   * committed transition would be overwritten, and a row an overlapping run
   * already moved would be announced again. `drained` says whether every read
   * came back under the limit; without one it is always true.
   */
  private async settleOutstandingWithin<Event extends InviteTransitionEvent>(
    tx: Prisma.TransactionClient,
    where: Prisma.InviteWhereInput,
    data: Prisma.InviteUncheckedUpdateManyInput,
    event: InviteTransitionEventClass<Event>,
    now: Date,
    limit?: number,
  ): Promise<{ drained: boolean; events: Event[] }> {
    const events: Event[] = [];
    let drained = true;

    for (const from of OUTSTANDING_INVITE_STATUSES) {
      const settled = await this.settleFromWithin(tx, { ...where, status: from }, data, limit);
      drained &&= settled.drained;

      for (const row of settled.rows) {
        // Through the projection, like every other domain event, so a widened
        // select could never carry an extra column onto the payload.
        const after = toInviteSnapshot(row);

        events.push(new event({ ...after, status: from, respondedAt: null }, after, now));
      }
    }

    return { events, drained };
  }

  /** One guarded statement of {@link settleOutstandingWithin}, capped at `limit` rows when one is given. */
  private async settleFromWithin(
    tx: Prisma.TransactionClient,
    guard: Prisma.InviteWhereInput,
    data: Prisma.InviteUncheckedUpdateManyInput,
    limit: number | undefined,
  ) {
    if (limit === undefined) {
      const rows = await tx.invite.updateManyAndReturn({ where: guard, data, select: INVITE_SNAPSHOT_SELECT });

      return { rows, drained: true };
    }

    const batch = await tx.invite.findMany({ where: guard, select: { id: true }, take: limit });
    // From the read, not the write: the write skips a row a rival settled.
    const drained = batch.length < limit;

    if (batch.length === 0) {
      return { rows: [], drained };
    }

    const rows = await tx.invite.updateManyAndReturn({
      where: { ...guard, id: { in: batch.map(({ id }) => id) } },
      data,
      select: INVITE_SNAPSHOT_SELECT,
    });

    return { rows, drained };
  }

  /**
   * Mints a token and checks it is free before the insert.
   *
   * The probe exists because a collision cannot be retried after the fact: a
   * P2002 aborts the caller's transaction, and Prisma opens no savepoint, so
   * the next statement on it fails whatever it is. Checking first is a
   * check-then-act, and the unique index still backstops the race; on 256
   * random bits that race, like the collision itself, is not expected to occur.
   */
  private async mintTokenWithin(tx: Prisma.TransactionClient): Promise<string> {
    for (let attempt = 1; attempt <= INVITE_TOKEN_MINT_ATTEMPTS; attempt += 1) {
      const token = randomBytes(INVITE_TOKEN_BYTES).toString('base64url');
      const taken = await tx.invite.findUnique({ where: { token }, select: { id: true } });

      if (!taken) {
        return token;
      }

      // Never the token itself. A log line is not a place for an accept credential.
      this.logger.warn(
        `Minted invite token collided with an existing row (attempt ${attempt} of ${INVITE_TOKEN_MINT_ATTEMPTS})`,
      );
    }

    throw new InternalServerErrorException(t('errors.invite.token_unavailable'));
  }

  /**
   * Maps an insert failure to what the caller should see.
   *
   * Only a P2002 is translated, and only when it names one of the outstanding
   * uniques. `invites` carries exactly three kinds of uniqueness besides its
   * primary key: the token, which was probed free a statement ago, and the four
   * partial indexes on an outstanding invite's party and context. So an
   * unidentifiable P2002 is answered as a duplicate: of the violations this
   * insert can reach, a 256-bit token colliding in the window after its probe
   * is the one that does not happen. `apps/api-e2e/src/invite` guards that
   * enumeration against the live schema.
   */
  private translateCreateFailure(error: unknown): unknown {
    if (!isPrismaUniqueConstraintError(error)) {
      return error;
    }

    const identity = constraintIdentity(error);

    if (
      identifiesConstraint(
        identity,
        ...OUTSTANDING_INVITE_UNIQUE_COLUMNS,
        ...OUTSTANDING_INVITE_UNIQUE_FIELDS,
        ...OUTSTANDING_INVITE_UNIQUE_INDEXES.map((name) => [name]),
      )
    ) {
      return new ConflictException(t('errors.invite.already_outstanding'));
    }

    if (identifiesConstraint(identity, [INVITE_TOKEN_UNIQUE_INDEX], INVITE_TOKEN_UNIQUE_COLUMNS)) {
      // The probe said free and the insert said taken. Not a client error and
      // not retryable here (the transaction is aborted); the payload is left
      // out of the line because it is the one place the token could appear.
      logFailure(this.logger, 'Invite token collided at insert after its probe reported it free', error);

      return error;
    }

    if (identity.source === 'unknown') {
      // Could not tell which unique fired, which is not the same as knowing it
      // was a different one; see the enumeration above for why 409 is the
      // honest answer. Warn rather than debug: reaching this means the payload
      // stopped carrying an identity, and a log line beats a wrong status.
      this.logger.warn(
        `Could not identify the unique behind an invite-insert P2002; answering 409 as a duplicate outstanding ` +
          `invite. sqlState=${identity.sqlState ?? 'unreported'}`,
      );

      return new ConflictException(t('errors.invite.already_outstanding'));
    }

    if (isIdentifiedConstraint(identity)) {
      logFailure(
        this.logger,
        `Invite insert hit an unexpected unique; source=${identity.source} names=${JSON.stringify(identity.names)}`,
        error,
      );
    }

    return error;
  }

  /**
   * The row as a PARTY reaches it, or 404. The `where` binds to the acting
   * user as inviter or invitee, so a stranger addressing an invite by id or
   * by a link that is not theirs meets a miss rather than a refusal that
   * confirms the invite exists. By token, an email-only row (no invitee yet)
   * is reachable too: the link is how its invitee arrives. A withheld one is
   * not (#278). Its link was never sent, so one that reaches the server anyway
   * meets the miss a stranger meets, whatever delivered it. By an address the
   * consumer vouches is the actor's, an email-only row to that address is
   * reachable by id as well (#163), withheld ones again excepted. A
   * transition names the type its consumer handles, and a row of another
   * type is a miss too (#164); a plain read names none.
   */
  private async loadForParty(
    client: ReadClient,
    target: InviteTarget,
    actingUserId: string,
    vouchedEmail: string | null,
    type?: InviteType,
  ): Promise<InviteTransitionRow> {
    const row = await client.invite.findFirst({
      where: { ...this.partyWhere(target, actingUserId, vouchedEmail), ...(type && { type }) },
      select: TRANSITION_SELECT,
    });

    return row ?? this.refuseMissing(target);
  }

  /** The `where` a party's read binds by: the target, and the acting user as inviter or invitee. */
  private partyWhere(target: InviteTarget, actingUserId: string, vouchedEmail: string | null): Prisma.InviteWhereInput {
    const parties: Prisma.InviteWhereInput[] = [
      { inviterId: actingUserId },
      ...inviteeReach(actingUserId, vouchedEmail),
    ];

    if ('token' in target) {
      parties.push({ inviteeId: null, withheld: false });
    }

    return { ...this.whereTarget(target), OR: parties };
  }

  /**
   * The row as a CONTEXT AUTHORITY reaches it, or 404. No party binding: the
   * caller asserted the authority before calling, which is the one check the
   * lib never makes. The `where` binds to the context that assertion covered
   * instead, so an invite id from another context, handed to a route that
   * authorized its caller on this one, meets the same miss a stranger does
   * and confirms nothing about the other context's invite.
   */
  private async loadForContext(
    tx: Prisma.TransactionClient,
    target: InviteTarget,
    scope: InviteContextScope,
  ): Promise<InviteTransitionRow> {
    const row = await tx.invite.findFirst({
      where: { ...this.whereTarget(target), ...scope },
      select: TRANSITION_SELECT,
    });

    return row ?? this.refuseMissing(target);
  }

  /**
   * The re-read behind a guard miss. By id alone: the read that preceded it
   * established the party or the context, and a row's context never changes.
   */
  private async reloadWithin(tx: Prisma.TransactionClient, id: string): Promise<InviteTransitionRow> {
    const row = await tx.invite.findFirst({ where: { id }, select: TRANSITION_SELECT });

    return row ?? this.refuseMissing({ inviteId: id });
  }

  private whereTarget(target: InviteTarget): Prisma.InviteWhereInput {
    return 'inviteId' in target ? { id: target.inviteId } : { token: target.token };
  }

  /** A token miss never echoes the token. */
  private refuseMissing(target: InviteTarget): never {
    throw new NotFoundException(
      'inviteId' in target ? t('errors.invite.not_found', { id: target.inviteId }) : t('errors.invite.link_not_found'),
    );
  }

  /**
   * The half of a transition spec every invitee's transition shares: the read
   * bound to them and to the type the consumer handles, widened by the
   * address the consumer vouches for, and the role check that the row is
   * theirs to answer. The address is normalized once, so the read and the
   * check compare the same string.
   */
  private asInvitee({ target, actingUserId, vouchedEmail, type }: RespondToInviteParams) {
    const vouched = normalizeInviteeEmail(vouchedEmail);

    return {
      target,
      partyOf: actingUserId,
      vouchedEmail: vouched,
      type,
      assertRole: (row: InviteTransitionRow) => this.assertInvitee(row, target, actingUserId, vouched),
    };
  }

  /**
   * The row is the actor's; is it theirs to answer? A user-bound invite
   * answers to its invitee, by id or by token. An email-only invite has no
   * invitee id and answers to whoever holds its link; addressed by id it
   * answers only to the account whose address the consumer vouched for, which
   * is the point: the id reaches every context reader through the household
   * detail, the token and the address do not.
   *
   * The inviter never answers, by either route. Create refuses a self-invite
   * by id but cannot tell that an address is the inviter's own; without this
   * the link such an invite mails them would let them accept it.
   */
  private assertInvitee(
    current: InviteTransitionRow,
    target: InviteTarget,
    actingUserId: string,
    vouchedEmail: string | null,
  ): void {
    const isInviter = current.inviterId === actingUserId;
    const byAddress = vouchedEmail !== null && current.inviteeEmail === vouchedEmail;
    const reachable =
      current.inviteeId === actingUserId || (current.inviteeId === null && ('token' in target || byAddress));

    if (isInviter || !reachable) {
      throw new ForbiddenException(t('errors.invite.only_invitee_responds'));
    }
  }

  private assertInviter(current: InviteTransitionRow, actingUserId: string): void {
    if (current.inviterId !== actingUserId) {
      throw new ForbiddenException(t('errors.invite.only_inviter_withdraws'));
    }
  }

  private assertNotInviter(current: InviteTransitionRow, actingUserId: string): void {
    if (current.inviterId === actingUserId) {
      throw new ForbiddenException(t('errors.invite.revoke_own_invite', { id: current.id }));
    }
  }

  /** Accept starts only from `Pending`; one still awaiting approval says so rather than "settled". */
  private assertAcceptable(current: InviteTransitionRow): void {
    if (current.status === InviteStatus.AwaitingApproval) {
      throw new ConflictException(t('errors.invite.awaiting_approval', { id: current.id }));
    }

    this.assertFrom(current, [InviteStatus.Pending]);
  }

  private assertFrom(current: InviteTransitionRow, allowed: readonly InviteStatus[]): void {
    if (!allowed.includes(current.status)) {
      throw inviteNotOutstanding(current.status);
    }
  }

  /**
   * A transition that meets an outstanding row past its date persists
   * `Expired` and refuses. Only an outstanding row can expire; a settled one
   * falls through to the status check, which names its real status.
   *
   * The stamp is started, not awaited. The caller's transaction holds one pool
   * connection and the stamp needs another; a refusal that waited for it while
   * holding the first would, under a pool full of such requests, wait on
   * itself until the pool timeout and turn every refusal into a 500. Thrown at
   * once, the refusal rolls the transaction back and frees its connection, and
   * the stamp takes the next one that comes free.
   */
  private refuseIfExpired(current: InviteTransitionRow, now: Date): void {
    if (!isOutstandingInviteStatus(current.status) || current.expiresAt > now) {
      return;
    }

    void this.persistExpiry(current, now);

    throw inviteNotOutstanding(InviteStatus.Expired);
  }

  /**
   * Written on the lib's own connection, NOT the caller's transaction, on
   * purpose: the refusal that follows is thrown, which rolls the caller's
   * transaction back, and the stamp has to outlive it. The statement is
   * guarded on the status the row was read in and on the date, so a rival
   * transition or #165's sweep landing first leaves nothing for it to do, and
   * the domain event is announced only when this statement is the one that
   * moved the row. Emitted as soon as the write lands, since it is committed.
   *
   * Nothing waits on this, so a failure here can only be logged: the refusal
   * already went out as the 409 it was, and the row is refused again on its
   * next transition and converged by #165's sweep regardless. A consumer that
   * updated the invite row inside its own transaction before calling would
   * hold the lock this statement needs; the statement then waits for that
   * transaction to end, and the request does not wait for the statement.
   */
  private async persistExpiry(current: InviteTransitionRow, now: Date): Promise<void> {
    try {
      const { count } = await this.db.invite.updateMany({
        where: { id: current.id, status: current.status, expiresAt: { lte: now } },
        data: { status: InviteStatus.Expired },
      });

      if (count === 1) {
        const before = toInviteSnapshot(current);

        this.emit([new InviteExpiredEvent(before, { ...before, status: InviteStatus.Expired }, now)]);
      }
    } catch (error) {
      logFailure(this.logger, `Could not stamp invite ${current.id} Expired after refusing a transition on it`, error);
    }
  }

  /**
   * The guarded update: the status the row was read in goes in the `where`,
   * so a rival transition that landed since leaves this one unmatched.
   * `updateManyAndReturn` rather than `update`, so a miss is an empty result
   * and not an exception inside the caller's transaction.
   *
   * On a miss the row is re-read and `reclassify` reports the transition it
   * now refuses: a rival accept makes this one "already accepted", a rival
   * sweep makes it "expired". Only when the row would still allow this
   * transition, as when a rival approve moved it from AwaitingApproval to
   * Pending in between, is the answer a bare "try again".
   */
  private async applyWithin(
    tx: Prisma.TransactionClient,
    current: InviteTransitionRow,
    data: Prisma.InviteUncheckedUpdateManyInput,
    reclassify: (latest: InviteTransitionRow) => void,
  ): Promise<InviteTransitionRow> {
    const [after] = await tx.invite.updateManyAndReturn({
      where: { id: current.id, status: current.status },
      data,
      select: INVITE_SNAPSHOT_SELECT,
    });

    if (!after) {
      const latest = await this.reloadWithin(tx, current.id);

      reclassify(latest);

      throw new ConflictException(t('errors.invite.changed_concurrently', { id: current.id }));
    }

    return { ...current, ...after };
  }
}
