import type { GameShare } from '@bge/database';
import {
  Action,
  FriendshipStatus,
  HUMAN_USER_WHERE,
  InviteStatus,
  InviteType,
  Prisma,
  ResourceType,
  SystemRole,
} from '@bge/database';
import { foreignKeyViolation } from '@bge/database/testing';
import type { InviteDomainEvent, InviteSnapshot } from '@bge/invites';
import { InviteService } from '@bge/invites';
import { AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import type { MockDatabaseService } from '@bge/testing';
import {
  batchTransactionCall,
  createTestingModuleWithDb,
  paginationQuery,
  rawQueryText,
  unwrapTransaction,
} from '@bge/testing';
import { WEBHOOK_EVENT_TYPES } from '@bge/webhooks';
import { ForbiddenException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http, PrismaError } from '@status/codes';
import { HouseholdEvents } from '../constants/household-events.constant';
import { HouseholdEventPublisher } from '../events/household-event.publisher';
import {
  HouseholdBanCreatedEvent,
  HouseholdBanLiftedEvent,
  HouseholdBanUpdatedEvent,
  MembershipEndCause,
} from '../events/household.events';
import { HouseholdNotificationListener } from '../listeners/household-notification.listener';
import type { RemovedMembership } from '../member/household-member.service';
import { HouseholdMemberService } from '../member/household-member.service';
import { HOUSEHOLD_BAN_SELECT } from './household-ban.read-shape';
import { HouseholdBanService } from './household-ban.service';

const COND = { id: 'sentinel-condition' };
const NOW = new Date('2026-10-23T12:00:00Z');
const LATER = new Date('2026-10-24T12:00:00Z');

type RosterRow = { role: { role: { name: string } } | null; userId: string };

const rosterRow = (userId: string, name: SystemRole): RosterRow => ({ userId, role: { role: { name } } });

const ROSTER: RosterRow[] = [
  rosterRow('owner-1', SystemRole.HouseholdOwner),
  rosterRow('user-2', SystemRole.HouseholdMember),
];

/** The instance every ban route asks about: the household's roster, read in full. */
const BAN_INSTANCE = { householdId: 'hh-1', household: { members: ROSTER } };

const BAN_ROW = {
  id: 'ban-1',
  householdId: 'hh-1',
  reason: 'Kept the good meeples',
  createdAt: NOW,
  updatedAt: NOW,
  user: { id: 'user-2', username: 'sam', profile: { displayName: 'Sam Doe' } },
  bannedBy: { id: 'owner-1', username: 'olive', profile: null },
};

const BAN_VIEW = {
  id: 'ban-1',
  householdId: 'hh-1',
  reason: 'Kept the good meeples',
  createdAt: NOW,
  updatedAt: NOW,
  user: { id: 'user-2', name: 'Sam Doe' },
  bannedBy: { id: 'owner-1', name: 'olive' },
};

const REVOKED = [{ eventName: 'invite.revoked', subjectId: 'inv-1' }] as unknown as InviteDomainEvent[];
const ENDED_SHARES = [{ id: 'share-1', gameId: 'game-1', householdId: 'hh-1' }] as unknown as GameShare[];

/** The membership a ban of `user-2` ends, as the member seam hands it back (#782, #245). */
const REMOVED: RemovedMembership = {
  removed: {
    id: 'member-2',
    userId: 'user-2',
    householdId: 'hh-1',
    collectionSharing: true,
    createdAt: NOW,
    updatedAt: NOW,
    user: { id: 'user-2', username: 'sam', profile: { avatarUrl: null, displayName: 'Sam Doe' } },
    role: { role: { id: 'role-member', name: SystemRole.HouseholdMember } },
  },
  role: SystemRole.HouseholdMember,
  revoked: REVOKED,
  endedShares: ENDED_SHARES,
};

/** Every webhook event type, as the names a subscriber's URL can receive. */
const WEBHOOK_NAMES: readonly string[] = WEBHOOK_EVENT_TYPES;

const RELEASED: InviteSnapshot = {
  id: 'inv-9',
  type: InviteType.Household,
  status: InviteStatus.Pending,
  inviterId: 'owner-1',
  inviteeId: null,
  inviteeName: null,
  inviteeEmail: 'sam@example.test',
  householdId: 'hh-1',
  eventId: null,
  roleId: 'role-member',
  expiresAt: LATER,
  respondedAt: null,
};

const resolves = (value: unknown) => value as never;

const dependentRecordNotFound = () =>
  new Prisma.PrismaClientKnownRequestError('no rows', {
    code: PrismaError.DependentRecordNotFound,
    clientVersion: 'test',
  });

/** The hold on the named user's row that their account's deletion waits for (#1655). */
const USER_LOCK_SQL = 'SELECT u.id FROM users u WHERE u.id = ? FOR KEY SHARE';

const isShareLockSql = (value: unknown): boolean => /FOR SHARE/.test(rawQueryText(value));
const isRoleTransitionLockSql = (value: unknown): boolean => /FOR NO KEY UPDATE/.test(rawQueryText(value));

describe('HouseholdBanService', () => {
  let service: HouseholdBanService;
  let db: MockDatabaseService;
  let abilityService: jest.Mocked<
    Pick<AbilityService, 'getActingUserId' | 'assertCurrentActorCan' | 'getCurrentResourceConditions'>
  >;
  let permissions: jest.Mocked<Pick<PermissionsService, 'invalidateUser'>>;
  let invites: jest.Mocked<
    Pick<
      InviteService,
      'revokeOutstandingOfUserWithin' | 'withholdOutstandingToAddressWithin' | 'releaseWithheldToAddressWithin' | 'emit'
    >
  >;
  let notifier: jest.Mocked<Pick<HouseholdNotificationListener, 'onInvitesReleased'>>;
  let members: jest.Mocked<
    Pick<HouseholdMemberService, 'removeUserWithin' | 'emitMemberRemoved' | 'emitGameSharesEnded'>
  >;
  let events: jest.Mocked<Pick<EventEmitter2, 'emit'>>;
  let compose: jest.SpyInstance;

  beforeEach(async () => {
    abilityService = {
      getActingUserId: jest.fn().mockReturnValue('owner-1'),
      assertCurrentActorCan: jest.fn(),
      getCurrentResourceConditions: jest.fn().mockReturnValue([COND]),
    };
    permissions = { invalidateUser: jest.fn().mockResolvedValue(undefined) };
    invites = {
      revokeOutstandingOfUserWithin: jest.fn().mockResolvedValue({ count: 0, events: [] }),
      withholdOutstandingToAddressWithin: jest.fn().mockResolvedValue({ count: 0 }),
      releaseWithheldToAddressWithin: jest.fn().mockResolvedValue([]),
      emit: jest.fn(),
    };
    notifier = { onInvitesReleased: jest.fn().mockResolvedValue(undefined) };
    members = {
      removeUserWithin: jest.fn().mockResolvedValue(null),
      emitMemberRemoved: jest.fn(),
      emitGameSharesEnded: jest.fn(),
    };
    events = { emit: jest.fn().mockReturnValue(true) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        HouseholdBanService,
        // The real composer over the mocked ability service, so the list's
        // where clause asserted below is the merge the read runs.
        ScopeComposer,
        // The real publisher over a mocked bus, so each `events.emit`
        // assertion below is what the audit and webhook listeners receive.
        HouseholdEventPublisher,
        { provide: EventEmitter2, useValue: events },
        { provide: AbilityService, useValue: abilityService },
        { provide: PermissionsService, useValue: permissions },
        { provide: InviteService, useValue: invites },
        { provide: HouseholdMemberService, useValue: members },
        { provide: HouseholdNotificationListener, useValue: notifier },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(HouseholdBanService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');

    unwrapTransaction(db);
    db.$queryRaw.mockResolvedValue([{ id: 'hh-1' }] as never);
    db.householdMember.findMany.mockResolvedValue(resolves(ROSTER));
    db.user.findUnique.mockResolvedValue(resolves({ id: 'user-2', email: 'sam@example.test' }));
    db.householdBan.findUnique.mockResolvedValue(null);
    db.householdBan.create.mockResolvedValue(resolves(BAN_ROW));
  });

  afterEach(() => jest.clearAllMocks());

  /** The names published on the bus, in order. */
  const emittedNames = () => events.emit.mock.calls.map(([name]) => String(name));

  /** What was published under `name`. */
  const emittedUnder = (name: string): unknown => events.emit.mock.calls.find(([emitted]) => emitted === name)?.[1];

  /** The names published on the bus that are webhook event types, which reach a subscriber's URL. */
  const webhookNames = () => emittedNames().filter((name) => WEBHOOK_NAMES.includes(name));

  /**
   * Notes, in `order`, each step after commit that a double stands in for:
   * the cache eviction, the invites announced, the membership's end, the
   * ended game shares announced and the released invites told, and each name
   * published on the bus.
   */
  const recordOrder = (order: string[]) => {
    permissions.invalidateUser.mockImplementation(async () => {
      order.push('evict');
    });
    invites.emit.mockImplementation(() => {
      order.push('invites');
    });
    members.emitMemberRemoved.mockImplementation(() => {
      order.push('member removed');
    });
    members.emitGameSharesEnded.mockImplementation(() => {
      order.push('shares');
    });
    notifier.onInvitesReleased.mockImplementation(async () => {
      order.push('notify');
    });
    events.emit.mockImplementation((name) => {
      order.push(String(name));

      return true;
    });
  };

  /**
   * Runs `request` on a fake clock at NOW that moves to LATER as its
   * transaction starts, so a domain event stamped as the request arrived
   * carries NOW (#245). The transaction runs on `db`, and `order` notes its commit:
   * the db mocks keep their own call counter, so an order across them and
   * the other doubles is recorded by hand.
   */
  const onMovingClock = async (request: () => Promise<unknown>, order: string[] = []) => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });

    try {
      db.$transaction.mockImplementation((async (callback: (tx: MockDatabaseService) => Promise<unknown>) => {
        jest.setSystemTime(LATER);
        const result = await callback(db);
        order.push('commit');

        return result;
      }) as never);

      await request();
    } finally {
      jest.useRealTimers();
    }
  };

  describe('ban', () => {
    const DTO = { userId: 'user-2', reason: 'Kept the good meeples' };

    it('refuses to ban yourself with 400, before any read (#782)', async () => {
      await expect(service.ban('hh-1', { userId: 'owner-1' })).rejects.toMatchObject({
        status: Http.BadRequest,
        response: expect.objectContaining({ key: 'errors.household.ban_self' }),
      });

      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.householdMember.findMany).not.toHaveBeenCalled();
    });

    it("asks create on the household's ban before and after the lock (#782)", async () => {
      // Logged by hand: the database double's mocks do not share a call
      // counter with the other doubles.
      const steps: string[] = [];
      db.householdMember.findMany.mockImplementation((() => {
        steps.push('roster');
        return Promise.resolve(ROSTER);
      }) as never);
      db.$queryRaw.mockImplementation(((query: unknown) => {
        steps.push(isRoleTransitionLockSql(query) ? 'lock' : rawQueryText(query));
        return Promise.resolve([{ id: 'hh-1' }]);
      }) as never);
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        steps.push('check');
      });

      await service.ban('hh-1', DTO);

      // The user's own row before any other, because deleting their account
      // locks it before it reaches the invites a ban revokes (#1655). Then the
      // role-transition lock, which removing a member takes and an admission
      // waits on.
      expect(steps.slice(0, 6)).toEqual(['roster', 'check', USER_LOCK_SQL, 'lock', 'roster', 'check']);
      expect(abilityService.assertCurrentActorCan.mock.calls).toEqual([
        [Action.create, ResourceType.HouseholdBan, BAN_INSTANCE],
        [Action.create, ResourceType.HouseholdBan, BAN_INSTANCE],
      ]);
      expect(db.householdMember.findMany).toHaveBeenCalledWith({
        where: { householdId: 'hh-1' },
        select: { userId: true, role: { select: { role: { select: { name: true } } } } },
      });
    });

    it("refuses an actor who isn't an owner or admin with 403, before the lock (#782)", async () => {
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(service.ban('hh-1', DTO)).rejects.toBeInstanceOf(ForbiddenException);

      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.user.findUnique).not.toHaveBeenCalled();
      expect(db.householdBan.create).not.toHaveBeenCalled();
    });

    it("answers 404 for an unknown user or one who isn't a registered user (#782)", async () => {
      db.user.findUnique.mockResolvedValue(null);

      await expect(service.ban('hh-1', DTO)).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.user.not_found' }),
      });

      expect(db.user.findUnique).toHaveBeenCalledWith({
        where: { id: 'user-2', ...HUMAN_USER_WHERE },
        select: { id: true, email: true },
      });
      expect(members.removeUserWithin).not.toHaveBeenCalled();
      expect(db.householdBan.create).not.toHaveBeenCalled();
    });

    it("answers 404, not 500, when the user's account is deleted between the read and the insert (#782)", async () => {
      db.householdBan.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('foreign key', {
          code: PrismaError.ForeignKeyConstraintViolation,
          clientVersion: 'test',
        }),
      );

      await expect(service.ban('hh-1', DTO)).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.user.not_found' }),
      });

      expect(permissions.invalidateUser).not.toHaveBeenCalled();
      expect(invites.emit).not.toHaveBeenCalled();
    });

    it('leaves a failure over whoever bans them as it is: the banned user is still there (#1824)', async () => {
      const failure = foreignKeyViolation({ index: 'household_bans_banned_by_id_fkey' });
      db.householdBan.create.mockRejectedValue(failure);

      await expect(service.ban('hh-1', DTO)).rejects.toBe(failure);
    });

    it('answers 409 when the user is already banned, and writes nothing (#782)', async () => {
      db.householdBan.findUnique.mockResolvedValue(resolves({ id: 'ban-1' }));

      await expect(service.ban('hh-1', DTO)).rejects.toMatchObject({
        status: Http.Conflict,
        response: expect.objectContaining({ key: 'errors.household.already_banned' }),
      });

      expect(db.householdBan.findUnique).toHaveBeenCalledWith({
        where: { householdId_userId: { householdId: 'hh-1', userId: 'user-2' } },
        select: { id: true },
      });
      expect(members.removeUserWithin).not.toHaveBeenCalled();
      expect(invites.revokeOutstandingOfUserWithin).not.toHaveBeenCalled();
      expect(invites.withholdOutstandingToAddressWithin).not.toHaveBeenCalled();
      expect(db.householdBan.create).not.toHaveBeenCalled();
    });

    it('bans a member: removes them, withholds their address invites, records the ban, then evicts their cache and announces the revoked invites and the ended game shares after commit (#782, #810)', async () => {
      const steps: string[] = [];
      members.removeUserWithin.mockImplementation(async () => {
        steps.push('remove');
        return REMOVED;
      });
      invites.withholdOutstandingToAddressWithin.mockImplementation(async () => {
        steps.push('withhold');
        return { count: 1 };
      });
      db.householdBan.create.mockImplementation((() => {
        steps.push('insert');
        return Promise.resolve(BAN_ROW);
      }) as never);
      db.$transaction.mockImplementation((async (operations: (tx: MockDatabaseService) => Promise<unknown>) => {
        const result = await operations(db);
        steps.push('commit');
        return result;
      }) as never);
      permissions.invalidateUser.mockImplementation(async () => {
        steps.push('evict');
      });
      invites.emit.mockImplementation(() => {
        steps.push('emit');
      });
      members.emitGameSharesEnded.mockImplementation(() => {
        steps.push('shares');
      });

      await expect(service.ban('hh-1', DTO)).resolves.toEqual(BAN_VIEW);

      expect(steps).toEqual(['remove', 'withhold', 'insert', 'commit', 'evict', 'emit', 'shares']);
      expect(members.removeUserWithin).toHaveBeenCalledWith(db, 'hh-1', 'user-2');
      // Removing them revoked their invites already, as leaving does.
      expect(invites.revokeOutstandingOfUserWithin).not.toHaveBeenCalled();
      expect(invites.withholdOutstandingToAddressWithin).toHaveBeenCalledWith(
        db,
        { householdId: 'hh-1' },
        'sam@example.test',
      );
      expect(db.householdBan.create).toHaveBeenCalledWith({
        data: { householdId: 'hh-1', userId: 'user-2', bannedById: 'owner-1', reason: 'Kept the good meeples' },
        select: HOUSEHOLD_BAN_SELECT,
      });
      expect(permissions.invalidateUser).toHaveBeenCalledWith('user-2');
      expect(invites.emit).toHaveBeenCalledWith(REVOKED);
      expect(members.emitGameSharesEnded).toHaveBeenCalledWith(ENDED_SHARES, expect.any(Date));
    });

    it('bans a non-member: revokes their invites by id and the ones they sent, withholds their address invites, records the ban, and evicts no cache (#782)', async () => {
      invites.revokeOutstandingOfUserWithin.mockResolvedValue({ count: 1, events: REVOKED as never });

      await expect(service.ban('hh-1', { userId: 'user-2' })).resolves.toEqual(BAN_VIEW);

      expect(invites.revokeOutstandingOfUserWithin).toHaveBeenCalledWith(db, { householdId: 'hh-1' }, 'user-2');
      expect(invites.withholdOutstandingToAddressWithin).toHaveBeenCalledWith(
        db,
        { householdId: 'hh-1' },
        'sam@example.test',
      );
      expect(db.householdBan.create).toHaveBeenCalledWith({
        data: { householdId: 'hh-1', userId: 'user-2', bannedById: 'owner-1', reason: null },
        select: HOUSEHOLD_BAN_SELECT,
      });
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
      expect(invites.emit).toHaveBeenCalledWith(REVOKED);
      // Only a member shares a game into the household (#810).
      expect(members.emitGameSharesEnded).toHaveBeenCalledWith([], expect.any(Date));
    });

    it("leaves everything as it was when removing the member is refused, as for a household admin's ban of an admin (#782)", async () => {
      members.removeUserWithin.mockRejectedValue(new ForbiddenException());

      await expect(service.ban('hh-1', DTO)).rejects.toBeInstanceOf(ForbiddenException);

      expect(invites.withholdOutstandingToAddressWithin).not.toHaveBeenCalled();
      expect(db.householdBan.create).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
      expect(invites.emit).not.toHaveBeenCalled();
      expect(members.emitGameSharesEnded).not.toHaveBeenCalled();
    });

    it('a ban of a member emits member removed (cause banned), then the ban with its reason, and no webhook of its own (#245)', async () => {
      const order: string[] = [];
      members.removeUserWithin.mockResolvedValue(REMOVED);
      recordOrder(order);

      await onMovingClock(() => service.ban('hh-1', DTO), order);

      expect(order).toEqual(['commit', 'evict', 'invites', 'member removed', 'shares', HouseholdEvents.BanCreated]);
      // The membership's end records the ban as its cause; one instant, the
      // request's, stamps it, the shares it ended and the ban.
      expect(members.emitMemberRemoved).toHaveBeenCalledWith(REMOVED, MembershipEndCause.Banned, NOW);
      expect(members.emitGameSharesEnded).toHaveBeenCalledWith(ENDED_SHARES, NOW);

      const banned = emittedUnder(HouseholdEvents.BanCreated) as HouseholdBanCreatedEvent;
      expect(banned).toBeInstanceOf(HouseholdBanCreatedEvent);
      expect(banned).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', initiatedAt: NOW });
      expect(banned.before).toEqual({ householdId: 'hh-1', userId: 'user-2', banId: null, reason: null });
      expect(banned.after).toEqual({
        householdId: 'hh-1',
        userId: 'user-2',
        banId: 'ban-1',
        reason: 'Kept the good meeples',
      });
      // The ban has no webhook of its own: it would carry or imply the
      // reason. The membership's end sends `household.member.removed.v1`,
      // ids only and no cause, from `emitMemberRemoved` (pinned in its spec).
      expect(emittedNames()).toEqual([HouseholdEvents.BanCreated]);
      expect(webhookNames()).toEqual([]);
    });

    it('a ban of a non-member emits only the ban (#245)', async () => {
      db.householdBan.create.mockResolvedValue(resolves({ ...BAN_ROW, reason: null }));

      const order: string[] = [];
      recordOrder(order);

      await onMovingClock(() => service.ban('hh-1', { userId: 'user-2' }), order);

      // Published after the transaction commits.
      expect(order.filter((step) => step === 'commit' || step === HouseholdEvents.BanCreated)).toEqual([
        'commit',
        HouseholdEvents.BanCreated,
      ]);
      expect(members.emitMemberRemoved).not.toHaveBeenCalled();
      expect(emittedNames()).toEqual([HouseholdEvents.BanCreated]);
      expect((emittedUnder(HouseholdEvents.BanCreated) as HouseholdBanCreatedEvent).after).toEqual({
        householdId: 'hh-1',
        userId: 'user-2',
        banId: 'ban-1',
        reason: null,
      });
    });

    it('a ban refused for a hidden member emits nothing (#245)', async () => {
      // As the member seam refuses a member the caller's `manage` scope hides.
      members.removeUserWithin.mockRejectedValue(new ForbiddenException());

      await expect(service.ban('hh-1', DTO)).rejects.toBeInstanceOf(ForbiddenException);

      expect(members.emitMemberRemoved).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  describe('updateReason and lift', () => {
    const PAIR = { householdId_userId: { householdId: 'hh-1', userId: 'user-2' } };

    /**
     * An existing ban is asked about by its id, as invite revoke asks about the
     * invite (#164): a key scoped to one ban holds its grant only on that id,
     * and a denial scoped to one ban matches only an instance that names it.
     */
    const NAMED_BAN_INSTANCE = { id: 'ban-1', ...BAN_INSTANCE };

    beforeEach(() => {
      db.householdBan.findUnique.mockResolvedValue(resolves(BAN_ROW));
    });

    it('updateReason sets, replaces and clears the reason (#782)', async () => {
      db.householdBan.update.mockImplementation(((args: { data: { reason: string | null } }) =>
        Promise.resolve({ ...BAN_ROW, reason: args.data.reason, updatedAt: LATER })) as never);

      await expect(service.updateReason('hh-1', 'user-2', { reason: 'b' })).resolves.toEqual({
        ...BAN_VIEW,
        reason: 'b',
        updatedAt: LATER,
      });
      await expect(service.updateReason('hh-1', 'user-2', { reason: null })).resolves.toMatchObject({ reason: null });

      // The row the question named is the row written.
      expect(db.householdBan.update).toHaveBeenNthCalledWith(1, {
        where: { id: 'ban-1' },
        data: { reason: 'b' },
        select: HOUSEHOLD_BAN_SELECT,
      });
      expect(db.householdBan.update).toHaveBeenNthCalledWith(2, {
        where: { id: 'ban-1' },
        data: { reason: null },
        select: HOUSEHOLD_BAN_SELECT,
      });
      // Asked before and after the household lock, each time.
      expect(abilityService.assertCurrentActorCan.mock.calls).toEqual(
        Array.from({ length: 4 }, () => [Action.update, ResourceType.HouseholdBan, NAMED_BAN_INSTANCE]),
      );
      // The lock a ban takes, not the share lock: two reason changes must not
      // read the same reason (#245).
      expect(db.$queryRaw.mock.calls.map(([query]) => isRoleTransitionLockSql(query))).toEqual([true, true]);
      expect(db.$queryRaw.mock.calls.map(([query]) => isShareLockSql(query))).toEqual([false, false]);
    });

    it('updateReason and lift answer 404 when there is no ban (#782)', async () => {
      db.householdBan.findUnique.mockResolvedValue(null);

      for (const attempt of [
        () => service.updateReason('hh-1', 'user-2', { reason: 'b' }),
        () => service.lift('hh-1', 'user-2'),
      ]) {
        await expect(attempt()).rejects.toMatchObject({
          status: Http.NotFound,
          response: expect.objectContaining({ key: 'errors.household.ban_not_found' }),
        });
      }

      expect(db.householdBan.findUnique).toHaveBeenCalledWith({ where: PAIR, select: HOUSEHOLD_BAN_SELECT });
      // With no ban to name, the instance names none.
      expect(abilityService.assertCurrentActorCan.mock.calls).toEqual([
        [Action.update, ResourceType.HouseholdBan, BAN_INSTANCE],
        [Action.update, ResourceType.HouseholdBan, BAN_INSTANCE],
        [Action.delete, ResourceType.HouseholdBan, BAN_INSTANCE],
        [Action.delete, ResourceType.HouseholdBan, BAN_INSTANCE],
      ]);
      expect(db.householdBan.update).not.toHaveBeenCalled();
      expect(db.householdBan.delete).not.toHaveBeenCalled();
    });

    it("asks about the ban read under the lock, and refuses with 403 rather than 404 a caller the lock's answer refuses (#782)", async () => {
      // Lifted and banned again between the read before the lock and the one under it.
      db.householdBan.findUnique
        .mockResolvedValueOnce(resolves(BAN_ROW))
        .mockResolvedValueOnce(resolves({ ...BAN_ROW, id: 'ban-2' }));
      db.householdBan.delete.mockResolvedValue(resolves({ id: 'ban-2' }));

      await service.lift('hh-1', 'user-2');

      expect(abilityService.assertCurrentActorCan.mock.calls).toEqual([
        [Action.delete, ResourceType.HouseholdBan, NAMED_BAN_INSTANCE],
        [Action.delete, ResourceType.HouseholdBan, { ...BAN_INSTANCE, id: 'ban-2' }],
      ]);
      expect(db.householdBan.delete).toHaveBeenCalledWith({ where: { id: 'ban-2' } });

      // Demoted before the lock was taken, with the ban lifted meanwhile.
      db.householdBan.findUnique.mockResolvedValueOnce(resolves(BAN_ROW)).mockResolvedValueOnce(null);
      abilityService.assertCurrentActorCan
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce(() => {
          throw new ForbiddenException();
        });

      await expect(service.lift('hh-1', 'user-2')).rejects.toBeInstanceOf(ForbiddenException);
    });

    // Two lifts sent at once, as a double-click sends them: the second waits
    // on the household lock the first holds, and its write finds the ban
    // gone (#782).
    it('lift answers 404, not 500, when a lift that landed first already deleted the ban (#782)', async () => {
      db.householdBan.delete.mockRejectedValue(dependentRecordNotFound());

      await expect(service.lift('hh-1', 'user-2')).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.ban_not_found' }),
      });
    });

    it('updateReason answers 404, not 500, when a lift landed first (#782)', async () => {
      db.householdBan.update.mockRejectedValue(dependentRecordNotFound());

      await expect(service.updateReason('hh-1', 'user-2', { reason: 'b' })).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.ban_not_found' }),
      });
    });

    it('passes on any other failure of the write unchanged (#782)', async () => {
      const failure = new Error('connection reset');
      db.householdBan.delete.mockRejectedValue(failure);
      db.householdBan.update.mockRejectedValue(failure);

      await expect(service.lift('hh-1', 'user-2')).rejects.toBe(failure);
      await expect(service.updateReason('hh-1', 'user-2', { reason: 'b' })).rejects.toBe(failure);
    });

    it('lift deletes the row and hands back the ban as it was (#782)', async () => {
      db.householdBan.delete.mockResolvedValue(resolves({ id: 'ban-1' }));

      await expect(service.lift('hh-1', 'user-2')).resolves.toEqual(BAN_VIEW);

      expect(db.householdBan.delete).toHaveBeenCalledWith({ where: { id: 'ban-1' } });
      expect(abilityService.assertCurrentActorCan.mock.calls).toEqual([
        [Action.delete, ResourceType.HouseholdBan, NAMED_BAN_INSTANCE],
        [Action.delete, ResourceType.HouseholdBan, NAMED_BAN_INSTANCE],
      ]);
      // The lock a ban takes, not the share lock: an invite create holds the
      // share lock while it reads the ban.
      expect(db.$queryRaw.mock.calls.map(([query]) => isRoleTransitionLockSql(query))).toEqual([true]);
    });

    it("lift releases the withheld invites to the user's address, then tells them after commit (#782)", async () => {
      const order: string[] = [];
      db.householdBan.delete.mockImplementation((() => {
        order.push('delete');
        return Promise.resolve({ id: 'ban-1' });
      }) as never);
      invites.releaseWithheldToAddressWithin.mockImplementation(() => {
        order.push('release');
        return Promise.resolve([RELEASED]);
      });
      db.$transaction.mockImplementation((async (fn: (tx: unknown) => Promise<unknown>) => {
        const result = await fn(db);
        order.push('commit');
        return result;
      }) as never);
      notifier.onInvitesReleased.mockImplementation(() => {
        order.push('notify');
        return Promise.resolve();
      });

      await service.lift('hh-1', 'user-2');

      // By the address the user holds now, which their inbox matches.
      expect(db.user.findUnique).toHaveBeenCalledWith({ where: { id: 'user-2' }, select: { email: true } });
      expect(invites.releaseWithheldToAddressWithin).toHaveBeenCalledWith(
        db,
        { householdId: 'hh-1' },
        'sam@example.test',
        expect.any(Function),
      );
      expect(notifier.onInvitesReleased).toHaveBeenCalledWith([RELEASED]);
      expect(order).toEqual(['delete', 'release', 'commit', 'notify']);
    });

    it('a reason change emits old and new reason (#245)', async () => {
      db.householdBan.update.mockResolvedValue(resolves({ ...BAN_ROW, reason: 'b', updatedAt: LATER }));

      const order: string[] = [];
      recordOrder(order);

      await onMovingClock(() => service.updateReason('hh-1', 'user-2', { reason: 'b' }), order);

      // Published after the transaction commits.
      expect(order).toEqual(['commit', HouseholdEvents.BanUpdated]);
      expect(emittedNames()).toEqual([HouseholdEvents.BanUpdated]);

      const updated = emittedUnder(HouseholdEvents.BanUpdated) as HouseholdBanUpdatedEvent;
      expect(updated).toBeInstanceOf(HouseholdBanUpdatedEvent);
      // Stamped as the request arrived, before its transaction.
      expect(updated).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', initiatedAt: NOW });
      expect(updated.before).toEqual({
        householdId: 'hh-1',
        userId: 'user-2',
        banId: 'ban-1',
        reason: 'Kept the good meeples',
      });
      expect(updated.after).toEqual({ householdId: 'hh-1', userId: 'user-2', banId: 'ban-1', reason: 'b' });
      // No webhook: it would send the reason to an outside address.
      expect(webhookNames()).toEqual([]);
    });

    it('a reason change to the same reason emits nothing (#728, #245)', async () => {
      db.householdBan.update.mockResolvedValue(resolves({ ...BAN_ROW, updatedAt: LATER }));

      await service.updateReason('hh-1', 'user-2', { reason: BAN_ROW.reason });

      expect(db.householdBan.update).toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('a lift emits the lifted ban with its reason (#245)', async () => {
      const order: string[] = [];
      recordOrder(order);
      db.householdBan.delete.mockResolvedValue(resolves({ id: 'ban-1' }));
      invites.releaseWithheldToAddressWithin.mockResolvedValue([RELEASED]);

      await onMovingClock(() => service.lift('hh-1', 'user-2'), order);

      // The invites the lift released are not recorded (#245): the bus
      // carries the lift alone, and their invitee is told after it.
      expect(order).toEqual(['commit', HouseholdEvents.BanLifted, 'notify']);
      expect(notifier.onInvitesReleased).toHaveBeenCalledWith([RELEASED]);

      const lifted = emittedUnder(HouseholdEvents.BanLifted) as HouseholdBanLiftedEvent;
      expect(lifted).toBeInstanceOf(HouseholdBanLiftedEvent);
      expect(lifted).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', initiatedAt: NOW });
      expect(lifted.before).toEqual({
        householdId: 'hh-1',
        userId: 'user-2',
        banId: 'ban-1',
        reason: 'Kept the good meeples',
      });
      expect(lifted.after).toEqual({ householdId: 'hh-1', userId: 'user-2', banId: null, reason: null });
      expect(webhookNames()).toEqual([]);
    });

    it("lift keeps withheld what #278's gate would still withhold from the invite's sender (#782)", async () => {
      db.householdBan.delete.mockResolvedValue(resolves({ id: 'ban-1' }));
      db.userPreferences.findFirst.mockResolvedValue(null);
      db.user.count.mockResolvedValue(0);

      await service.lift('hh-1', 'user-2');

      const keepWithheld = invites.releaseWithheldToAddressWithin.mock.calls[0][3];

      db.friendship.findFirst.mockResolvedValueOnce(resolves({ status: FriendshipStatus.Blocked }));
      await expect(keepWithheld(RELEASED)).resolves.toBe(true);

      db.friendship.findFirst.mockResolvedValueOnce(null);
      await expect(keepWithheld(RELEASED)).resolves.toBe(false);

      // Asked about the invite's own sender, through the address.
      expect(db.friendship.findFirst).toHaveBeenLastCalledWith({
        where: {
          OR: [
            { requesterId: 'owner-1', addressee: { email: 'sam@example.test' } },
            { addresseeId: 'owner-1', requester: { email: 'sam@example.test' } },
          ],
        },
        select: { status: true },
      });
    });
  });

  describe('list', () => {
    beforeEach(() => db.household.count.mockResolvedValue(1));

    // A key holding only `read` on bans isn't asked by the liveness guard,
    // which asks only an actor that may read Household, so the service asks.
    it('answers 404 for a missing or deleted household only to a caller who may read its bans (#782)', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.list('hh-1', paginationQuery({ limit: 10 }))).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_found' }),
      });
      expect(db.household.count).toHaveBeenCalledWith({ where: { id: 'hh-1', deletedAt: null } });
      expect(db.householdBan.findMany).not.toHaveBeenCalled();

      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException();
      });
      db.household.count.mockClear();

      await expect(service.list('hh-1', paginationQuery({ limit: 10 }))).rejects.toBeInstanceOf(ForbiddenException);
      expect(db.household.count).not.toHaveBeenCalled();
    });

    it('list composes the read on HouseholdBan for the household, newest first (#782)', async () => {
      db.householdBan.findMany.mockResolvedValue(resolves([BAN_ROW]));
      db.householdBan.count.mockResolvedValue(1);

      await expect(service.list('hh-1', paginationQuery({ limit: 10 }))).resolves.toEqual({
        rows: [BAN_VIEW],
        total: 1,
      });

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(
        Action.read,
        ResourceType.HouseholdBan,
        BAN_INSTANCE,
      );
      expect(compose).toHaveBeenCalledWith(ResourceType.HouseholdBan, Action.read, { householdId: 'hh-1' });
      const where = { householdId: 'hh-1', AND: [COND] };
      expect(db.householdBan.findMany).toHaveBeenCalledWith({
        where,
        select: HOUSEHOLD_BAN_SELECT,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: 0,
        take: 10,
      });
      expect(db.householdBan.count).toHaveBeenCalledWith({ where });
      expect(batchTransactionCall(db).options).toEqual({
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });
    });
  });
});
