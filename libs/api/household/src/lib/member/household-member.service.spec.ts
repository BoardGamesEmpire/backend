import { Action, HouseholdMembershipOrigin, Prisma, QuotaScope, ResourceType, SystemRole } from '@bge/database';
import { uniqueViolation, uniqueViolationWithoutMeta } from '@bge/database/testing';
import { InviteService } from '@bge/invites';
import { AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import type { QuotaAllowance, QuotaRefusal, QuotaSoftOverageEvent } from '@bge/quota';
import { QuotaExceededException, QuotaService } from '@bge/quota';
import { DEFAULT_PAGE_SIZE } from '@bge/shared';
import type { MockDatabaseService } from '@bge/testing';
import {
  batchTransactionCall,
  createTestingModuleWithDb,
  paginationQuery,
  prismaColumn,
  prismaTable,
  rawQueryText,
  readPrismaModels,
  unwrapTransaction,
} from '@bge/testing';
import { WebhookEventType } from '@bge/webhooks';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http, PrismaError } from '@status/codes';
import { HouseholdEvents } from '../constants/household-events.constant';
import {
  HOUSEHOLD_MEMBER_UNIQUE_COLUMNS,
  HOUSEHOLD_MEMBER_UNIQUE_CONSTRAINT,
  HOUSEHOLD_MEMBER_UNIQUE_FIELDS,
} from '../constants/household.constants';
import type { AssignableHouseholdRole } from '../dto';
import { HouseholdEventPublisher } from '../events/household-event.publisher';
import {
  HouseholdGameShareEndedEvent,
  HouseholdMemberAdmittedEvent,
  HouseholdMemberRemovedEvent,
  HouseholdMemberRoleChangedEvent,
  MembershipEndCause,
} from '../events/household.events';
import { MEMBER_SELECT } from '../read-shapes';
import type {
  AdmissibleMembershipOrigin,
  HouseholdMemberWithRelations,
  RemovedMembership,
} from './household-member.service';
import { HouseholdMemberService } from './household-member.service';

/*
 * Module-scoped because THREE independent raw statements now reach this
 * service — the household role-transition lock, the owner-row lock, and the
 * household share-lock — and both the dispatching `$queryRaw` stub and the
 * identifier-pinning suite need to tell them apart. Two of the three read
 * `households`, so they are discriminated by their locking clause rather than
 * by their FROM list.
 */

/** The admission guard: household row, `FOR SHARE` (#276). */
const isHouseholdShareLockSql = (value: unknown): boolean => /FOR SHARE/.test(rawQueryText(value));

/** The role-transition mutex: household row, `FOR NO KEY UPDATE` (#239). */
const isRoleTransitionLockSql = (value: unknown): boolean => /FOR NO KEY UPDATE/.test(rawQueryText(value));

/** The owner-row lock, which returns the member ids holding HouseholdOwner. */
const isOwnerLockSql = (value: unknown): boolean => /FOR UPDATE OF hr/.test(rawQueryText(value));

/** Either statement that reads the `households` row rather than the roster. */
const isHouseholdLockSql = (value: unknown): boolean =>
  isHouseholdShareLockSql(value) || isRoleTransitionLockSql(value);

const COND = { id: 'sentinel-condition' };
const PAGINATION = paginationQuery({ limit: 10 });

/**
 * A member row as the service actually returns it (#297, `D-296-5`).
 *
 * Deliberately narrower than the model: `origin` and `addedById` are withheld
 * by `MEMBER_SELECT`, and the `HouseholdRole` join carries only the nested role
 * rather than its own scalars. A fixture that still carried them would let a
 * spec assert against a shape no client ever receives.
 */
const makeMember = (overrides: Partial<HouseholdMemberWithRelations> = {}): HouseholdMemberWithRelations => ({
  id: 'member-1',
  userId: 'user-1',
  householdId: 'hh-1',
  collectionSharing: true,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  user: {
    id: 'user-1',
    username: 'alice',
    profile: { avatarUrl: null, displayName: 'Alice' },
  },
  role: {
    role: { id: 'role-1', name: 'HouseholdMember' },
  },
  ...overrides,
});

const makeOwner = (overrides: Partial<HouseholdMemberWithRelations> = {}): HouseholdMemberWithRelations =>
  makeMember({
    role: {
      role: { id: 'role-owner', name: SystemRole.HouseholdOwner },
    },
    ...overrides,
  });

/**
 * Prisma's generated delegate types say a read resolves to the FULL row, so a
 * `select`-shaped fixture is not assignable to `mockResolvedValue` even though
 * it is exactly what the query returns at runtime. The mismatch belongs at this
 * one boundary rather than at every call site.
 *
 * Typed to the payload rather than generic on purpose. A `<T>(value: T)` signature
 * would accept anything and hand the whole fixture surface to `never`, so a stale
 * column or a missing one would typecheck; naming the payload means the argument is
 * checked HERE and only the delegate's own over-wide return type is cast away. The
 * fixtures below carry no casts for the same reason.
 */
const resolves = (rows: HouseholdMemberWithRelations | HouseholdMemberWithRelations[]) => rows as never;

const SHARE_APPROVED_AT = new Date('2026-10-01T00:00:00.000Z');

/** A share of a game `user-1` created, in effect in `hh-1` (#810). */
const gameShareRow = (id: string) => ({
  id,
  gameId: `game-${id}`,
  userId: null,
  householdId: 'hh-1',
  sharedById: 'user-1',
  approvedById: null,
  approvedAt: SHARE_APPROVED_AT,
  createdAt: SHARE_APPROVED_AT,
});

const dependentRecordNotFound = () =>
  new Prisma.PrismaClientKnownRequestError('no rows', {
    code: PrismaError.DependentRecordNotFound,
    clientVersion: 'test',
  });

/** The member's row as the scoped `where` reads it again under the household lock, with its role (#245). */
const LOCKED_RECHECK_SELECT = { id: true, role: { select: { role: { select: { name: true } } } } };

describe('HouseholdMemberService', () => {
  let service: HouseholdMemberService;
  let db: MockDatabaseService;
  let abilityService: jest.Mocked<
    Pick<AbilityService, 'getCurrentResourceConditions' | 'getActingUserId' | 'currentActorCan'>
  >;
  let permissions: jest.Mocked<Pick<PermissionsService, 'invalidateUser' | 'invalidateUsers'>>;
  let events: jest.Mocked<Pick<EventEmitter2, 'emit'>>;
  let quotas: jest.Mocked<Pick<QuotaService, 'consume' | 'emitSoftOverages'>>;
  let invites: jest.Mocked<Pick<InviteService, 'revokeOutstandingOfUserWithin' | 'emit'>>;
  let compose: jest.SpyInstance;

  /**
   * Dispatches the two `householdMember.count` probes by shape rather than by
   * call order: the scoped probe carries the ability `AND`, the unscoped one
   * does not. Order-based mocking would silently pass if the probes were ever
   * reordered.
   */
  const stubCounts = ({ scoped, unscoped }: { scoped: number; unscoped: number }) => {
    db.householdMember.count.mockImplementation((args) => {
      const { where } = args as { where: Prisma.HouseholdMemberWhereInput };
      return Promise.resolve(where.AND ? scoped : unscoped) as Prisma.PrismaPromise<number>;
    });
  };

  /**
   * A `consume()` outcome. Defaults to the unconstrained shape `QuotaService`
   * returns when no cap applies, which is what every test that is not about
   * quota wants.
   */
  const quotaDecision = (overrides: Partial<QuotaAllowance> = {}): QuotaAllowance => ({
    allowed: true,
    scope: null,
    currentUsage: null,
    limit: null,
    softOverage: false,
    constraints: [],
    softOverages: [],
    ...overrides,
  });

  /** A `consume()` that a full household quota of 8 members refuses. */
  const FULL_HOUSEHOLD: QuotaRefusal = {
    allowed: false,
    scope: QuotaScope.Household,
    currentUsage: 8n,
    limit: 8n,
    period: null,
    nextPlaceAt: null,
    softOverage: false,
    constraints: [],
    softOverages: [],
  };

  /**
   * Stubs both raw statements this service issues, keyed on which one is being
   * asked. `householdExists: false` is how a missing or soft-deleted household
   * is simulated for the member-creation seam.
   */
  const stubRawQueries = ({
    householdExists = true,
    owners = ['member-owner-a', 'member-owner-b'],
  }: { householdExists?: boolean; owners?: readonly string[] } = {}) => {
    db.$queryRaw.mockImplementation(
      (query: unknown) =>
        Promise.resolve(
          isHouseholdLockSql(query)
            ? householdExists
              ? [{ id: 'hh-1' }]
              : []
            : owners.map((household_member_id) => ({ household_member_id })),
        ) as Prisma.PrismaPromise<{ household_member_id: string }[] | { id: string }[]>,
    );
  };

  /** The names published on the bus, in order. */
  const emittedNames = () => events.emit.mock.calls.map(([name]) => name);

  /** What was published under `name`. */
  const emittedUnder = (name: string): unknown => events.emit.mock.calls.find(([emitted]) => emitted === name)?.[1];

  /**
   * Notes, in `order`, the commit of the callback transaction (run on `db`),
   * the cache eviction, the invites announced, and each name published on the
   * bus. The db mocks keep their own call counter, so an order across them and
   * these mocks is recorded by hand.
   */
  const recordOrder = (order: string[]) => {
    db.$transaction.mockImplementation((async (callback: (tx: MockDatabaseService) => Promise<unknown>) => {
      const result = await callback(db);
      order.push('commit');

      return result;
    }) as never);
    permissions.invalidateUser.mockImplementation(async () => {
      order.push('evict');
    });
    invites.emit.mockImplementation(() => {
      order.push('invites');
    });
    events.emit.mockImplementation((name) => {
      order.push(String(name));

      return true;
    });
  };

  beforeEach(async () => {
    abilityService = {
      getCurrentResourceConditions: jest.fn().mockReturnValue([COND]),
      getActingUserId: jest.fn().mockReturnValue('actor-1'),
      currentActorCan: jest.fn().mockReturnValue(true),
    };
    permissions = {
      invalidateUser: jest.fn().mockResolvedValue(undefined),
      invalidateUsers: jest.fn().mockResolvedValue(undefined),
    };
    events = { emit: jest.fn().mockReturnValue(true) };
    quotas = {
      consume: jest.fn().mockResolvedValue(quotaDecision()),
      emitSoftOverages: jest.fn(),
    };
    invites = {
      revokeOutstandingOfUserWithin: jest.fn().mockResolvedValue({ count: 0, events: [] }),
      emit: jest.fn(),
    };

    const ctx = await createTestingModuleWithDb({
      providers: [
        HouseholdMemberService,
        // The REAL composer, over the mocked ability service, so the roster's
        // where clause asserted below is the merge the read actually runs.
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: PermissionsService, useValue: permissions },
        // The real publisher over the mocked emitter, so the `events.emit`
        // assertions below see what the service publishes (#245).
        HouseholdEventPublisher,
        { provide: EventEmitter2, useValue: events },
        { provide: QuotaService, useValue: quotas },
        { provide: InviteService, useValue: invites },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(HouseholdMemberService);
    compose = jest.spyOn(ctx.module.get(ScopeComposer), 'compose');

    // Household exists by default; individual tests override the probe.
    db.household.count.mockResolvedValue(1);
    // Nobody is banned by default (#782).
    db.householdBan.findUnique.mockResolvedValue(null);
    // Mutations run inside a transaction; unwrap onto the mock delegates.
    unwrapTransaction(db);
    // The owner lock is taken on EVERY membership mutation now, not only when the
    // departing member looks like an owner, so it needs a default — an unstubbed
    // `$queryRaw` resolves `undefined` and the lock's `.map` throws. Two owners
    // whose ids match nobody under test is the neutral default: no last-owner
    // refusal, no accidental already-owner match. Tests that care override it.
    //
    // Deliberately stubbed here rather than making `lockHouseholdOwnerRows`
    // tolerate a nullish result. `undefined` can only ever come from a mock — a
    // real `$queryRaw` returns an array — so defaulting it in production code
    // would convert a future harness gap into a silent "this household has no
    // owners", which is precisely the read the lock exists to make trustworthy.
    //
    // Dispatched by statement shape, not by call order.
    //
    // This file previously stubbed `$queryRaw` with a flat `mockResolvedValue`
    // of owner rows, which was correct while the owner lock was the only raw
    // statement in the service. `addMemberWithin` adds a second one (the
    // household share-lock), and under the flat stub that statement would have
    // received OWNER rows — a non-empty result, which `lockExistingHousehold`
    // reads as "household exists". Every soft-delete/404 test would then have
    // passed for the wrong reason, and a regression that dropped the guard
    // entirely would have gone unnoticed.
    //
    // Shape dispatch is the same discipline `stubCounts` above already applies
    // to the two `householdMember.count` probes, for the same reason: a stub
    // keyed on ordering silently starts lying the moment a call is added.
    stubRawQueries();
  });

  afterEach(() => jest.clearAllMocks());

  /**
   * #515. The roster declares its own set, the path household's members, and
   * the ceiling only clips it. The read already filtered on `householdId`, so
   * no actor's rows change; what changes is that its envelope is guarded, so
   * a later edit that stops composing answers 500 at
   * the envelope rather than widening silently. That is why the composer call
   * itself is pinned.
   */
  describe('getMembers', () => {
    it("asks the composer for its where clause, declaring the household's members", async () => {
      db.householdMember.findMany.mockResolvedValue(resolves([makeMember()]));

      await service.getMembers('hh-1', PAGINATION);

      expect(compose).toHaveBeenCalledWith(ResourceType.HouseholdMember, Action.read, { householdId: 'hh-1' });
    });

    it('scopes the list by read conditions on HouseholdMember and shapes with MEMBER_SELECT', async () => {
      db.householdMember.findMany.mockResolvedValue(resolves([makeMember()]));

      const result = await service.getMembers('hh-1', PAGINATION);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.HouseholdMember,
        Action.read,
      );
      expect(db.householdMember.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ householdId: 'hh-1', AND: [COND] }),
          select: MEMBER_SELECT,
          // `id` breaks ties on a shared createdAt, so page boundaries hold.
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      );
      expect(result.rows).toHaveLength(1);
    });

    it('asserts the household exists (excluding soft-deleted) before querying', async () => {
      db.householdMember.findMany.mockResolvedValue(resolves([makeMember()]));

      await service.getMembers('hh-1', PAGINATION);

      expect(db.household.count).toHaveBeenCalledWith({ where: { id: 'hh-1', deletedAt: null } });
    });

    it('derives skip/take from the page, defaulting to the shared page size', async () => {
      db.householdMember.findMany.mockResolvedValue(resolves([makeMember()]));
      stubCounts({ scoped: 30, unscoped: 30 });

      await service.getMembers('hh-1', paginationQuery({ page: 5, limit: 5 }));
      expect(db.householdMember.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 20, take: 5 }));

      await service.getMembers('hh-1', paginationQuery());
      expect(db.householdMember.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ skip: 0, take: DEFAULT_PAGE_SIZE }),
      );
    });

    // The scoped total is also what decides the 403 below, so rows and count
    // sharing one snapshot is a correctness property here, not just tidiness: at
    // the Prisma default a removal landing between the two statements would read
    // as a permission miss. The mock is insensitive to isolation, hence the pin.
    it('reads the rows and the count in one REPEATABLE READ transaction', async () => {
      db.householdMember.findMany.mockResolvedValue(resolves([makeMember()]));
      stubCounts({ scoped: 1, unscoped: 1 });

      await service.getMembers('hh-1', PAGINATION);

      const { operations, options } = batchTransactionCall(db);
      expect(operations).toHaveLength(2);
      expect(options).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    // #230: `total` is scoped exactly like the rows, so a caller who may see two
    // of five members is told two — the roster size stays hidden.
    it('reports a total scoped to what the actor may read', async () => {
      db.householdMember.findMany.mockResolvedValue(resolves([makeMember()]));
      stubCounts({ scoped: 2, unscoped: 5 });

      await expect(service.getMembers('hh-1', PAGINATION)).resolves.toMatchObject({ total: 2 });
    });

    it('throws NotFound when the household does not exist', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.getMembers('hh-missing', PAGINATION)).rejects.toThrow(NotFoundException);
      expect(db.householdMember.findMany).not.toHaveBeenCalled();
    });

    it('throws Forbidden when members exist but none are visible to the actor', async () => {
      db.householdMember.findMany.mockResolvedValue([]);
      stubCounts({ scoped: 0, unscoped: 4 });

      await expect(service.getMembers('hh-1', PAGINATION)).rejects.toThrow(ForbiddenException);

      expect(db.householdMember.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ householdId: 'hh-1', AND: [COND] }),
      });
      expect(db.householdMember.count).toHaveBeenCalledWith({ where: { householdId: 'hh-1' } });
    });

    it('returns an empty page — not Forbidden — for a household with no members at all', async () => {
      // Guards against depending on a "household always has >= 1 member"
      // invariant that nothing in the schema enforces (see #157).
      db.householdMember.findMany.mockResolvedValue([]);
      stubCounts({ scoped: 0, unscoped: 0 });

      await expect(service.getMembers('hh-1', PAGINATION)).resolves.toEqual({ rows: [], total: 0 });
    });

    it('returns an empty page — with the real total — when an authorized reader pages past the end', async () => {
      db.householdMember.findMany.mockResolvedValue([]);
      stubCounts({ scoped: 3, unscoped: 3 });

      await expect(service.getMembers('hh-1', paginationQuery({ page: 6, limit: 10 }))).resolves.toEqual({
        rows: [],
        total: 3,
      });
    });

    // The list's own `total` already answers "can this actor see anything here?",
    // so a past-the-end page costs one count, not the old scoped-then-unscoped
    // pair (#230).
    it('skips the hidden-members probe when the actor can see rows', async () => {
      db.householdMember.findMany.mockResolvedValue([]);
      stubCounts({ scoped: 3, unscoped: 3 });

      await service.getMembers('hh-1', paginationQuery({ page: 6, limit: 10 }));

      expect(db.householdMember.count).toHaveBeenCalledTimes(1);
    });

    it('counts once for a non-empty page and never probes', async () => {
      db.householdMember.findMany.mockResolvedValue(resolves([makeMember()]));
      stubCounts({ scoped: 1, unscoped: 1 });

      await service.getMembers('hh-1', PAGINATION);

      expect(db.householdMember.count).toHaveBeenCalledTimes(1);
      expect(db.householdMember.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ householdId: 'hh-1', AND: [COND] }),
      });
    });
  });

  describe('getMember', () => {
    it('scopes the lookup by id + householdId + read conditions', async () => {
      db.householdMember.findUnique.mockResolvedValue(resolves(makeMember()));

      const result = await service.getMember('hh-1', 'member-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.HouseholdMember,
        Action.read,
      );
      expect(db.householdMember.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'member-1', householdId: 'hh-1', AND: [COND] }),
          select: MEMBER_SELECT,
        }),
      );
      expect(result.id).toBe('member-1');
    });

    it('throws NotFound when the household does not exist', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.getMember('hh-missing', 'member-1')).rejects.toThrow(NotFoundException);
      expect(db.householdMember.findUnique).not.toHaveBeenCalled();
    });

    it('throws Forbidden when the member exists but is not visible to the actor', async () => {
      db.householdMember.findUnique.mockResolvedValue(null);
      stubCounts({ scoped: 0, unscoped: 1 });

      await expect(service.getMember('hh-1', 'member-1')).rejects.toThrow(ForbiddenException);

      expect(db.householdMember.count).toHaveBeenCalledWith({ where: { id: 'member-1', householdId: 'hh-1' } });
    });

    it('throws NotFound when the member does not exist in the household', async () => {
      db.householdMember.findUnique.mockResolvedValue(null);
      stubCounts({ scoped: 0, unscoped: 0 });

      await expect(service.getMember('hh-1', 'member-missing')).rejects.toThrow(NotFoundException);
    });

    it('uses the same scoped-then-unscoped probe order as getMembers', async () => {
      db.householdMember.findUnique.mockResolvedValue(null);
      stubCounts({ scoped: 0, unscoped: 1 });

      await expect(service.getMember('hh-1', 'member-1')).rejects.toThrow(ForbiddenException);

      const [first, second] = db.householdMember.count.mock.calls;
      expect(first[0]).toEqual(expect.objectContaining({ where: expect.objectContaining({ AND: [COND] }) }));
      expect(second[0]).toEqual({ where: { id: 'member-1', householdId: 'hh-1' } });
    });
  });

  describe('updateMemberRole', () => {
    const DTO = { role: SystemRole.HouseholdAdmin } as const;

    /**
     * The roster read under the lock (#239), with the target `member-1` holding
     * `targetRole`, or missing from it when `null`.
     */
    const lockedRoster = (targetRole: string | null) => [
      { id: 'member-actor', userId: 'actor-1', role: { role: { name: SystemRole.HouseholdOwner } } },
      ...(targetRole === null ? [] : [{ id: 'member-1', userId: 'user-1', role: { role: { name: targetRole } } }]),
    ];

    beforeEach(() => {
      db.role.findUnique.mockResolvedValue({ id: 'role-admin' } as never);
      // A plain member by default, so each case below overrides only the
      // state it is actually about.
      db.householdMember.findMany.mockResolvedValue(lockedRoster(SystemRole.HouseholdMember) as never);
    });

    it('scopes the target by manage conditions, upserts the 1:1 role, and evicts the target cache', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.householdMember.findUniqueOrThrow.mockResolvedValue(
        resolves(
          makeMember({
            role: {
              role: { id: 'role-admin', name: SystemRole.HouseholdAdmin },
            },
          }),
        ),
      );

      const result = await service.updateMemberRole('hh-1', 'member-1', DTO);

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.HouseholdMember,
        Action.manage,
      );
      expect(db.householdMember.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: 'member-1', householdId: 'hh-1', AND: [COND] }),
          select: MEMBER_SELECT,
        }),
      );
      // The role is resolved explicitly, then connected by FK: a nested
      // `connect: { name }` would raise the same P2025 as a vanished member row.
      expect(db.role.findUnique).toHaveBeenCalledWith({
        where: { name: SystemRole.HouseholdAdmin },
        select: { id: true },
      });
      expect(db.householdRole.upsert).toHaveBeenCalledWith({
        where: { householdMemberId: 'member-1' },
        create: { householdMemberId: 'member-1', roleId: 'role-admin' },
        update: { roleId: 'role-admin' },
      });
      // The re-read returns the post-write shape; the target's graph is evicted.
      expect(db.householdMember.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'member-1' },
        select: MEMBER_SELECT,
      });
      expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
      expect(result.role?.role.name).toBe(SystemRole.HouseholdAdmin);
      // Whose row it is comes off the scoped read, so a change the read finds
      // asks nothing more of it.
      expect(db.householdMember.count).not.toHaveBeenCalled();
    });

    it('upserts (create arm) for a member that has no role row yet', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember({ role: null })));
      db.householdMember.findMany.mockResolvedValue([{ id: 'member-1', userId: 'user-1', role: null }] as never);
      db.householdMember.findUniqueOrThrow.mockResolvedValue(resolves(makeMember()));
      db.role.findUnique.mockResolvedValue({ id: 'role-guest' } as never);

      await service.updateMemberRole('hh-1', 'member-1', { role: SystemRole.HouseholdGuest });

      expect(db.householdRole.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: { householdMemberId: 'member-1', roleId: 'role-guest' } }),
      );
    });

    it('fails loud (500) when the target role is not provisioned, rather than reporting 403', async () => {
      // Seed drift: an assignable SystemRole with no `roles` row. Connecting by
      // name would surface this as a P2025 → 403, describing a server
      // misconfiguration as the caller's lack of permission.
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.role.findUnique.mockResolvedValue(null);

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toThrow(InternalServerErrorException);

      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('rejects changing your own role (400), found by the scoped read, without locking or writing', async () => {
      // A household owner's manage reaches their own row.
      db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner({ userId: 'actor-1' })));

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toMatchObject({
        status: Http.BadRequest,
        response: expect.objectContaining({ key: 'errors.household.member_role_self' }),
      });

      expect(db.householdMember.count).not.toHaveBeenCalled();
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('rejects changing your own role (400) when the scoped read misses it, as a household admin it does (#168)', async () => {
      // A household admin's manage doesn't reach their own row, so the miss
      // asks whose row it was, and they hear why rather than a 403.
      db.householdMember.findFirst.mockResolvedValue(null);
      db.householdMember.count.mockResolvedValue(1);

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toMatchObject({
        status: Http.BadRequest,
        response: expect.objectContaining({ key: 'errors.household.member_role_self' }),
      });

      expect(db.householdMember.count).toHaveBeenCalledWith({
        where: { id: 'member-1', householdId: 'hh-1', userId: 'actor-1' },
      });
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('rejects changing an owner (400) — owner transitions belong to transfer-ownership (#158)', async () => {
      // Decided from the role read UNDER the household lock, not from the
      // pre-lock scoped read: a concurrent `transferOwnership` promoting this
      // member is the case that matters, and the pre-lock read cannot see it
      // (#239). The scoped read still returns an owner here so the two agree.
      db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner()));
      db.householdMember.findMany.mockResolvedValue(lockedRoster(SystemRole.HouseholdOwner) as never);

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toThrow(BadRequestException);

      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('refuses a member promoted to owner concurrently, whose pre-lock read said otherwise', async () => {
      // The race the lock exists for, stated as the state it produces: the
      // scoped read saw a plain member, the transfer committed in between, and
      // the locked re-read is what stops this upsert from overwriting the
      // household's only owner back down to a member.
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.householdMember.findMany.mockResolvedValue(lockedRoster(SystemRole.HouseholdOwner) as never);

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toThrow(BadRequestException);

      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('takes the household lock before deciding, and before the write', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.householdMember.findUniqueOrThrow.mockResolvedValue(resolves(makeMember() as never));

      await service.updateMemberRole('hh-1', 'member-1', DTO);

      expect(db.$queryRaw.mock.calls.map((call: unknown[]) => call[0]).filter(isRoleTransitionLockSql)).toHaveLength(1);

      const lockOrder = db.$queryRaw.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(db.householdMember.findMany.mock.invocationCallOrder[0]);
      expect(lockOrder).toBeLessThan(db.householdRole.upsert.mock.invocationCallOrder[0]);
    });

    it('answers 404 when the member is removed while this transaction waits for the lock', async () => {
      // Without the locked re-read the upsert's `where` matches nothing, so it
      // INSERTs against a deleted member and the FK raises P2003 —
      // unclassified, and therefore a 500 describing nothing.
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.householdMember.findMany.mockResolvedValue(lockedRoster(null) as never);

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toThrow(NotFoundException);

      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('answers 404 when the user was removed and admitted again while this waited, and writes nothing', async () => {
      // The roster has a row for the same user under a new id. Writing the
      // role of the row the scoped read returned would INSERT against a
      // deleted member, so the target is found by its id, not its user.
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.householdMember.findMany.mockResolvedValue([
        { id: 'member-1-again', userId: 'user-1', role: { role: { name: SystemRole.HouseholdMember } } },
      ] as never);

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toThrow(NotFoundException);

      expect(db.householdRole.upsert).not.toHaveBeenCalled();
    });

    it('answers 404 when the household is soft-deleted before this transaction takes the lock (#386)', async () => {
      // The existence probe runs before the transaction and takes no lock, so a
      // soft-delete can commit in between. The lock re-checks liveness and is
      // the authority: a deleted household's roster stays as it was deleted.
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      stubRawQueries({ householdExists: false });

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_found' }),
      });

      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('throws NotFound when the household does not exist', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.updateMemberRole('hh-missing', 'member-1', DTO)).rejects.toThrow(NotFoundException);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    describe('the role it takes and the role it gives (#168)', () => {
      // A household admin's manage stops at the member role, so the change
      // asks, of the roster read under the lock, about the member as they
      // stand and as it leaves them: or a household admin could make another
      // one, or change one an owner made while this waited.
      const ROSTER = [
        { id: 'member-actor', userId: 'actor-1', role: { role: { name: SystemRole.HouseholdAdmin } } },
        { id: 'member-1', userId: 'user-1', role: { role: { name: SystemRole.HouseholdMember } } },
      ];
      const asRole = (name: string) => ({
        id: 'member-1',
        householdId: 'hh-1',
        userId: 'user-1',
        role: { role: { name } },
        household: { members: ROSTER },
      });

      beforeEach(() => {
        db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
        db.householdMember.findUniqueOrThrow.mockResolvedValue(resolves(makeMember()));
        db.householdMember.findMany.mockResolvedValue(ROSTER as never);
      });

      it('asks whether the actor may manage the member as they stand and as the change leaves them, of the roster read under the lock', async () => {
        await service.updateMemberRole('hh-1', 'member-1', DTO);

        expect(abilityService.currentActorCan.mock.calls).toEqual([
          [Action.manage, ResourceType.HouseholdMember, asRole(SystemRole.HouseholdMember)],
          [Action.manage, ResourceType.HouseholdMember, asRole(SystemRole.HouseholdAdmin)],
        ]);
        // One read under the lock, which says where the member stands as well.
        expect(db.householdMember.findMany).toHaveBeenCalledTimes(1);
        expect(db.householdMember.findMany).toHaveBeenCalledWith({
          where: { householdId: 'hh-1' },
          select: { id: true, userId: true, role: { select: { role: { select: { name: true } } } } },
        });
        expect(db.householdMember.findUnique).not.toHaveBeenCalled();
        expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
          db.householdMember.findMany.mock.invocationCallOrder[0],
        );
      });

      it('refuses with 403, naming the update denial, when it may not, and writes nothing', async () => {
        abilityService.currentActorCan.mockReturnValue(false);

        await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toMatchObject({
          status: Http.Forbidden,
          response: expect.objectContaining({ key: 'common.forbidden.update' }),
        });

        expect(db.householdRole.upsert).not.toHaveBeenCalled();
        expect(permissions.invalidateUser).not.toHaveBeenCalled();
      });

      it('refuses a member made household admin while this waited for the lock, whose read before it said otherwise', async () => {
        // A household owner's promotion landed between the scoped read and
        // the lock: the role the change takes away is now one the actor may
        // not manage.
        const promoted = [
          ROSTER[0],
          { id: 'member-1', userId: 'user-1', role: { role: { name: SystemRole.HouseholdAdmin } } },
        ];
        db.householdMember.findMany.mockResolvedValue(promoted as never);
        abilityService.currentActorCan.mockImplementation(
          (_action, _type, instance) =>
            (instance as { role?: { role: { name: string } } }).role?.role.name !== SystemRole.HouseholdAdmin,
        );

        await expect(
          service.updateMemberRole('hh-1', 'member-1', { role: SystemRole.HouseholdGuest }),
        ).rejects.toMatchObject({ status: Http.Forbidden });

        expect(db.householdRole.upsert).not.toHaveBeenCalled();
        expect(permissions.invalidateUser).not.toHaveBeenCalled();
      });

      it('still answers an owner target 400 before asking about the role it gives', async () => {
        db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner()));
        db.householdMember.findMany.mockResolvedValue(lockedRoster(SystemRole.HouseholdOwner) as never);
        abilityService.currentActorCan.mockReturnValue(false);

        await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toThrow(BadRequestException);

        expect(abilityService.currentActorCan).not.toHaveBeenCalled();
      });
    });

    it('throws Forbidden — naming the UPDATE denial, not view — when the actor may not manage the member', async () => {
      db.householdMember.findFirst.mockResolvedValue(null);
      // Someone else's membership: present unscoped, not the actor's own.
      db.householdMember.count.mockImplementation(((args: { where: { userId?: string } }) =>
        Promise.resolve(args.where.userId === undefined ? 1 : 0)) as never);

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key: 'common.forbidden.update' }),
      });
      expect(db.householdRole.upsert).not.toHaveBeenCalled();
    });

    it('throws NotFound when the member does not exist in the household', async () => {
      db.householdMember.findFirst.mockResolvedValue(null);
      db.householdMember.count.mockResolvedValue(0);

      await expect(service.updateMemberRole('hh-1', 'member-missing', DTO)).rejects.toThrow(NotFoundException);
    });

    it('maps a write-time scoped miss (P2025) to Forbidden without invalidating', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.householdRole.upsert.mockRejectedValue(dependentRecordNotFound());

      await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toThrow(ForbiddenException);
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    describe('the role-change domain event (#245)', () => {
      const asAdmin = () => makeMember({ role: { role: { id: 'role-admin', name: SystemRole.HouseholdAdmin } } });
      const changed = () => emittedUnder(HouseholdEvents.MemberRoleChanged) as HouseholdMemberRoleChangedEvent;

      beforeEach(() => {
        db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
        db.householdMember.findUniqueOrThrow.mockResolvedValue(resolves(asAdmin()));
      });

      it('emits household.member.role_changed with the locked role before and the new role after (#245)', async () => {
        const order: string[] = [];
        recordOrder(order);

        await service.updateMemberRole('hh-1', 'member-1', DTO);

        expect(changed()).toBeInstanceOf(HouseholdMemberRoleChangedEvent);
        expect(changed()).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', action: 'update' });
        expect(changed().before).toEqual({
          householdId: 'hh-1',
          userId: 'user-1',
          memberId: 'member-1',
          role: SystemRole.HouseholdMember,
        });
        expect(changed().after).toEqual({
          householdId: 'hh-1',
          userId: 'user-1',
          memberId: 'member-1',
          role: SystemRole.HouseholdAdmin,
        });
        // Ids only: no role names leave for a subscriber's URL.
        expect(emittedUnder(WebhookEventType.HouseholdMemberRoleChanged)).toEqual({
          subjectId: 'hh-1',
          householdId: 'hh-1',
          data: { householdId: 'hh-1', memberId: 'member-1', userId: 'user-1' },
        });
        // After commit, and after the member's cache is evicted, so a listener
        // that reads their grants sees the new role.
        expect(order).toEqual([
          'commit',
          'evict',
          HouseholdEvents.MemberRoleChanged,
          WebhookEventType.HouseholdMemberRoleChanged,
        ]);
      });

      it('emits no role-change domain event when the role is unchanged', async () => {
        // The member holds the role the change gives, as the roster read
        // under the lock says: the write changes nothing, so nothing is
        // recorded and no webhook goes out (#728).
        db.householdMember.findMany.mockResolvedValue(lockedRoster(SystemRole.HouseholdAdmin) as never);

        await service.updateMemberRole('hh-1', 'member-1', DTO);

        expect(events.emit).not.toHaveBeenCalled();
      });

      it('records the role read under the lock, not the pre-lock read', async () => {
        // A household owner made the member a household admin while this
        // waited for the lock: the scoped read before it still says member.
        db.householdMember.findMany.mockResolvedValue(lockedRoster(SystemRole.HouseholdAdmin) as never);
        db.householdMember.findUniqueOrThrow.mockResolvedValue(
          resolves(makeMember({ role: { role: { id: 'role-guest', name: SystemRole.HouseholdGuest } } })),
        );

        await service.updateMemberRole('hh-1', 'member-1', { role: SystemRole.HouseholdGuest });

        expect(changed().before.role).toBe(SystemRole.HouseholdAdmin);
        expect(changed().after.role).toBe(SystemRole.HouseholdGuest);
      });

      it.each([
        ['refused with 403', () => abilityService.currentActorCan.mockReturnValue(false)],
        ['refused with 404', () => db.householdMember.findMany.mockResolvedValue(lockedRoster(null) as never)],
        [
          'rolled back by a scoped miss at the write',
          () => db.householdRole.upsert.mockRejectedValue(dependentRecordNotFound()),
        ],
      ])('emits nothing when the change is %s (#245)', async (_label, arrange) => {
        arrange();

        await expect(service.updateMemberRole('hh-1', 'member-1', DTO)).rejects.toThrow();

        expect(events.emit).not.toHaveBeenCalled();
      });
    });
  });

  describe('removeMember', () => {
    beforeEach(() => {
      db.excludedGame.deleteMany.mockResolvedValue({ count: 0 } as never);
      db.gameShare.findMany.mockResolvedValue([] as never);
      db.gameShare.deleteMany.mockResolvedValue({ count: 1 } as never);
      db.householdRole.deleteMany.mockResolvedValue({ count: 1 } as never);
      db.householdMember.delete.mockResolvedValue(resolves(makeMember() as never));
    });

    it('removes a non-owner member under the manage scope, cleaning dependents in order', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));

      const result = await service.removeMember('hh-1', 'member-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.HouseholdMember,
        Action.manage,
      );
      // Both locks are taken unconditionally and the last-owner refusal is
      // decided from the LOCKED set, not from the pre-lock read of `member.role`.
      // #157 skipped the lock for non-owner departures, which was sound only
      // while nothing could promote a member to owner concurrently — #158's
      // transfer path is exactly that, so a member promoted between the read and
      // the commit would have been deleted with no check at all.
      //
      // The household row comes first and is what actually serializes two
      // transitions; the owner-row lock alone cannot, because a concurrent
      // transfer rewrites the very column that defines its result set (#239).
      const rawStatements = db.$queryRaw.mock.calls.map((call: unknown[]) => call[0]);
      expect(rawStatements.filter(isRoleTransitionLockSql)).toHaveLength(1);
      expect(rawStatements.filter(isOwnerLockSql)).toHaveLength(1);
      expect(rawStatements.findIndex(isRoleTransitionLockSql)).toBeLessThan(rawStatements.findIndex(isOwnerLockSql));
      // Not among the locked owners, so the refusal does not apply.
      expect(db.householdMember.delete).toHaveBeenCalled();

      expect(db.excludedGame.deleteMany).toHaveBeenCalledWith({ where: { householdMemberId: 'member-1' } });
      expect(db.gameShare.findMany).toHaveBeenCalledWith({
        where: { householdId: 'hh-1', game: { is: { createdById: 'user-1' } } },
      });
      expect(db.householdRole.deleteMany).toHaveBeenCalledWith({ where: { householdMemberId: 'member-1' } });
      expect(db.householdMember.delete).toHaveBeenCalledWith({ where: { id: 'member-1' } });

      // The scope is asked again under the lock and before the first delete:
      // a grant reading the member's role matches nothing once it's gone (#168).
      // It reads the role the member-removed domain event records (#245).
      expect(db.householdMember.findFirst).toHaveBeenLastCalledWith({
        where: expect.objectContaining({ id: 'member-1', householdId: 'hh-1', AND: [COND] }),
        select: LOCKED_RECHECK_SELECT,
      });
      const recheckOrder = db.householdMember.findFirst.mock.invocationCallOrder[1];
      expect(recheckOrder).toBeGreaterThan(db.$queryRaw.mock.invocationCallOrder[0]);
      expect(recheckOrder).toBeLessThan(db.excludedGame.deleteMany.mock.invocationCallOrder[0]);
      expect(recheckOrder).toBeLessThan(db.gameShare.findMany.mock.invocationCallOrder[0]);

      // No cascades exist in the schema — dependents strictly before the member row.
      const excludedOrder = db.excludedGame.deleteMany.mock.invocationCallOrder[0];
      const roleOrder = db.householdRole.deleteMany.mock.invocationCallOrder[0];
      const memberOrder = db.householdMember.delete.mock.invocationCallOrder[0];
      expect(excludedOrder).toBeLessThan(roleOrder);
      expect(roleOrder).toBeLessThan(memberOrder);
      expect(db.gameShare.findMany.mock.invocationCallOrder[0]).toBeLessThan(memberOrder);

      expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
      expect(result.id).toBe('member-1');
    });

    it('revokes the invites the member sent or that name them, in the same transaction, and announces them (#747)', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      const revoked = [{ eventName: 'invite.revoked', subjectId: 'inv-1' }] as never;
      // The mocked client and these mocks keep separate call-order counters,
      // so each records what had happened when it ran.
      const membershipDeleted: boolean[] = [];
      const cacheEvicted: boolean[] = [];
      invites.revokeOutstandingOfUserWithin.mockImplementation(async () => {
        membershipDeleted.push(db.householdMember.delete.mock.calls.length > 0);
        return { count: 1, events: revoked };
      });
      invites.emit.mockImplementation(() => {
        cacheEvicted.push(permissions.invalidateUser.mock.calls.length > 0);
      });

      await service.removeMember('hh-1', 'member-1');

      // On the transaction that removes them, under its household lock, and
      // after the membership is gone: the authority that sent them went with
      // it.
      expect(invites.revokeOutstandingOfUserWithin).toHaveBeenCalledWith(db, { householdId: 'hh-1' }, 'user-1');
      expect(membershipDeleted).toEqual([true]);

      // Announced after commit, once the removed member's cache is evicted.
      expect(invites.emit).toHaveBeenCalledWith(revoked);
      expect(cacheEvicted).toEqual([true]);
    });

    it("ends the game shares of the removed member's games into the household, keyed on the game's owner (#810)", async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.gameShare.findMany.mockResolvedValue([gameShareRow('share-1'), gameShareRow('share-2')] as never);

      await service.removeMember('hh-1', 'member-1');

      // The game's owner, not `sharedById`: that column is emptied when the
      // sharer's account is deleted, and a share without a sharer is still the
      // owner's. Only the game's owner shares it, so this is every share the
      // member made. Scoped to this household: their shares into another stay.
      expect(db.gameShare.findMany).toHaveBeenCalledTimes(1);
      expect(db.gameShare.findMany).toHaveBeenCalledWith({
        where: { householdId: 'hh-1', game: { is: { createdById: 'user-1' } } },
      });
      expect(db.gameShare.deleteMany).toHaveBeenCalledTimes(2);
      expect(db.gameShare.deleteMany).toHaveBeenNthCalledWith(1, { where: { id: 'share-1' } });
      expect(db.gameShare.deleteMany).toHaveBeenNthCalledWith(2, { where: { id: 'share-2' } });
    });

    it('announces each game share the removal ended, after commit and the cache eviction (#810)', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.gameShare.findMany.mockResolvedValue([gameShareRow('share-1'), gameShareRow('share-2')] as never);
      // The sharer removed `share-2` themselves between the read and its
      // delete: their delete takes no household lock, and announced it.
      db.gameShare.deleteMany.mockResolvedValueOnce({ count: 1 } as never).mockResolvedValueOnce({ count: 0 } as never);
      const order: string[] = [];
      recordOrder(order);

      await service.removeMember('hh-1', 'member-1');

      // The membership's end, its webhook, then the one share that ended
      // with it (#245).
      expect(order).toEqual([
        'commit',
        'evict',
        'invites',
        HouseholdEvents.MemberRemoved,
        WebhookEventType.HouseholdMemberRemoved,
        HouseholdEvents.GameShareEnded,
      ]);
      const event = emittedUnder(HouseholdEvents.GameShareEnded) as HouseholdGameShareEndedEvent;
      expect(event).toBeInstanceOf(HouseholdGameShareEndedEvent);
      expect(event.subjectId).toBe('share-1');
      expect(event.before).toEqual({
        id: 'share-1',
        gameId: 'game-share-1',
        userId: null,
        householdId: 'hh-1',
        sharedById: 'user-1',
        approvedById: null,
        approvedAt: SHARE_APPROVED_AT,
      });
      expect(event.after).toBeNull();
    });

    it('emits household.member.removed with cause removed, between the invites and the ended shares', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.gameShare.findMany.mockResolvedValue([gameShareRow('share-1')] as never);
      const order: string[] = [];
      recordOrder(order);

      await service.removeMember('hh-1', 'member-1');

      const removed = emittedUnder(HouseholdEvents.MemberRemoved) as HouseholdMemberRemovedEvent;
      expect(removed).toBeInstanceOf(HouseholdMemberRemovedEvent);
      expect(removed).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', action: 'update' });
      expect(removed.before).toEqual({
        householdId: 'hh-1',
        userId: 'user-1',
        memberId: 'member-1',
        role: SystemRole.HouseholdMember,
      });
      expect(removed.after).toEqual({
        householdId: 'hh-1',
        userId: 'user-1',
        memberId: null,
        role: null,
        cause: MembershipEndCause.Removed,
      });
      // Ids only, and no cause: a membership's end reads the same to a
      // subscriber whatever ended it (#245).
      expect(emittedUnder(WebhookEventType.HouseholdMemberRemoved)).toEqual({
        subjectId: 'hh-1',
        householdId: 'hh-1',
        data: { householdId: 'hh-1', memberId: 'member-1', userId: 'user-1' },
      });
      expect(order).toEqual([
        'commit',
        'evict',
        'invites',
        HouseholdEvents.MemberRemoved,
        WebhookEventType.HouseholdMemberRemoved,
        HouseholdEvents.GameShareEnded,
      ]);
    });

    it('records the role read under the lock, not the pre-lock read', async () => {
      // A household owner made the member a household admin while this
      // waited for the lock: the scoped read before it still says member, and
      // the scoped read under it says household admin (#245).
      db.householdMember.findFirst
        .mockResolvedValueOnce(resolves(makeMember()))
        .mockResolvedValueOnce({ id: 'member-1', role: { role: { name: SystemRole.HouseholdAdmin } } } as never);

      await service.removeMember('hh-1', 'member-1');

      const removed = emittedUnder(HouseholdEvents.MemberRemoved) as HouseholdMemberRemovedEvent;
      expect(removed.before.role).toBe(SystemRole.HouseholdAdmin);
      expect(db.householdMember.findFirst).toHaveBeenLastCalledWith({
        where: expect.objectContaining({ id: 'member-1', householdId: 'hh-1', AND: [COND] }),
        select: LOCKED_RECHECK_SELECT,
      });
    });

    it('emits nothing when the last owner is refused', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner()));
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-1' }]);

      await expect(service.removeMember('hh-1', 'member-1')).rejects.toThrow(BadRequestException);

      // The transaction rolled back and the membership stands, so there is no
      // end to record (#245).
      expect(events.emit).not.toHaveBeenCalled();
    });

    it.each([
      [
        'hidden from the actor (403)',
        () => {
          db.householdMember.findFirst.mockResolvedValue(null);
          db.householdMember.count.mockResolvedValue(1);
        },
      ],
      [
        'missing (404)',
        () => {
          db.householdMember.findFirst.mockResolvedValue(null);
          db.householdMember.count.mockResolvedValue(0);
        },
      ],
      [
        'out of reach once the lock is held (403)',
        () => {
          db.householdMember.findFirst.mockResolvedValueOnce(resolves(makeMember())).mockResolvedValueOnce(null);
        },
      ],
    ])('emits nothing when the member is %s (#245)', async (_label, arrange) => {
      arrange();

      await expect(service.removeMember('hh-1', 'member-1')).rejects.toThrow();

      expect(events.emit).not.toHaveBeenCalled();
    });

    it('still answers the removal when announcing an ended game share throws, since it has committed (#810)', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.gameShare.findMany.mockResolvedValue([gameShareRow('share-1')] as never);
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      events.emit.mockImplementation(() => {
        throw new Error('listener failed');
      });

      await expect(service.removeMember('hh-1', 'member-1')).resolves.toMatchObject({ id: 'member-1' });

      // Logged by the publisher's guard (#245), not lost: without the guard the
      // throw would reach the mutation's catch and answer a 500.
      expect(logged).toHaveBeenCalledWith(
        expect.stringContaining(`${HouseholdEvents.GameShareEnded} (GameShare share-1)`),
        expect.stringContaining('Error: '),
      );
      logged.mockRestore();
    });

    it('still announces the other ended game shares when one share’s listener throws (#245)', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      db.gameShare.findMany.mockResolvedValue([gameShareRow('share-1'), gameShareRow('share-2')] as never);
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      events.emit.mockImplementation((name, event) => {
        if (
          name === HouseholdEvents.GameShareEnded &&
          (event as HouseholdGameShareEndedEvent).subjectId === 'share-1'
        ) {
          throw new Error('listener failed');
        }

        return true;
      });

      await service.removeMember('hh-1', 'member-1');

      // Each share is published on its own, so the first share's failure
      // leaves the second announced.
      const announced = events.emit.mock.calls
        .filter(([name]) => name === HouseholdEvents.GameShareEnded)
        .map(([, event]) => (event as HouseholdGameShareEndedEvent).subjectId);
      expect(announced).toEqual(['share-1', 'share-2']);
      expect(logged).toHaveBeenCalledTimes(1);
      logged.mockRestore();
    });

    it('locks the owner rows and allows removing an owner when another owner remains', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner()));
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-1' }, { household_member_id: 'member-2' }]);

      await service.removeMember('hh-1', 'member-1');

      expect(db.$queryRaw).toHaveBeenCalledTimes(2);
      expect(db.householdMember.delete).toHaveBeenCalled();
      expect(permissions.invalidateUser).toHaveBeenCalledWith('user-1');
    });

    it('rejects removing the sole owner (400) without deleting or invalidating', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner()));
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-1' }]);

      await expect(service.removeMember('hh-1', 'member-1')).rejects.toThrow(BadRequestException);

      expect(db.excludedGame.deleteMany).not.toHaveBeenCalled();
      expect(db.gameShare.deleteMany).not.toHaveBeenCalled();
      expect(db.householdRole.deleteMany).not.toHaveBeenCalled();
      expect(db.householdMember.delete).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
      expect(invites.revokeOutstandingOfUserWithin).not.toHaveBeenCalled();
      expect(invites.emit).not.toHaveBeenCalled();
    });

    it('throws NotFound when the household does not exist', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.removeMember('hh-missing', 'member-1')).rejects.toThrow(NotFoundException);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('answers 404 when the household is soft-deleted before this transaction takes the lock (#386)', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
      stubRawQueries({ householdExists: false });

      await expect(service.removeMember('hh-1', 'member-1')).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_found' }),
      });

      expect(db.householdRole.deleteMany).not.toHaveBeenCalled();
      expect(db.householdMember.delete).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('throws Forbidden — naming the DELETE denial, not view — when the actor may not manage the member', async () => {
      db.householdMember.findFirst.mockResolvedValue(null);
      db.householdMember.count.mockResolvedValue(1);

      await expect(service.removeMember('hh-1', 'member-1')).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key: 'common.forbidden.delete' }),
      });
      expect(db.householdMember.delete).not.toHaveBeenCalled();
    });

    it('throws NotFound when the member does not exist in the household', async () => {
      db.householdMember.findFirst.mockResolvedValue(null);
      db.householdMember.count.mockResolvedValue(0);

      await expect(service.removeMember('hh-1', 'member-missing')).rejects.toThrow(NotFoundException);
    });

    it('refuses the last owner with 403, not 400, when the locked state puts them out of reach', async () => {
      // Authorization before validation: a caller the locked state refuses
      // learns nothing of the household's owners, as when a household owner's
      // transfer to the member being removed landed while this waited.
      db.householdMember.findFirst.mockResolvedValueOnce(resolves(makeMember())).mockResolvedValueOnce(null);
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-1' }]);

      await expect(service.removeMember('hh-1', 'member-1')).rejects.toMatchObject({ status: Http.Forbidden });

      expect(db.householdMember.delete).not.toHaveBeenCalled();
    });

    it('refuses with 403, deleting nothing, a member out of reach once the lock is held', async () => {
      // A permission change that landed between the read and the lock.
      db.householdMember.findFirst.mockResolvedValueOnce(resolves(makeMember())).mockResolvedValueOnce(null);

      await expect(service.removeMember('hh-1', 'member-1')).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key: 'common.forbidden.delete' }),
      });

      expect(db.excludedGame.deleteMany).not.toHaveBeenCalled();
      expect(db.gameShare.deleteMany).not.toHaveBeenCalled();
      expect(db.householdRole.deleteMany).not.toHaveBeenCalled();
      expect(db.householdMember.delete).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    describe('log levels', () => {
      let errorSpy: jest.SpyInstance;

      beforeEach(() => {
        errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      });

      afterEach(() => jest.restoreAllMocks());

      it('does not log business-rule rejections at error level', async () => {
        // A client-driven 400 on a normal endpoint must not be indistinguishable
        // from a defect in log-based alerting.
        db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner()));
        db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-1' }]);

        await expect(service.removeMember('hh-1', 'member-1')).rejects.toThrow(BadRequestException);

        expect(errorSpy).not.toHaveBeenCalled();
      });

      it('does not log an expected scoped miss under the lock at error level', async () => {
        db.householdMember.findFirst.mockResolvedValueOnce(resolves(makeMember())).mockResolvedValueOnce(null);

        await expect(service.removeMember('hh-1', 'member-1')).rejects.toThrow(ForbiddenException);

        expect(errorSpy).not.toHaveBeenCalled();
      });

      it('logs an unexpected failure at error level and rethrows it unchanged', async () => {
        const boom = new Error('connection reset');
        db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
        db.householdMember.delete.mockRejectedValue(boom);

        await expect(service.removeMember('hh-1', 'member-1')).rejects.toBe(boom);

        expect(errorSpy).toHaveBeenCalled();
      });

      // Only a client error is a rejection: a 5xx HttpException raised inside
      // the transaction is a failure, logged, and passed on as itself (#238).
      it('logs a 5xx HttpException at error level and rethrows it unchanged (#238)', async () => {
        const failure = new InternalServerErrorException();
        db.householdMember.findFirst.mockResolvedValue(resolves(makeMember()));
        db.householdMember.delete.mockRejectedValue(failure);

        await expect(service.removeMember('hh-1', 'member-1')).rejects.toBe(failure);

        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringMatching(/^Unexpected failure: .*: Internal Server Error$/),
          failure.stack,
        );
      });
    });
  });

  describe('leaveHousehold', () => {
    beforeEach(() => {
      db.excludedGame.deleteMany.mockResolvedValue({ count: 0 } as never);
      db.gameShare.findMany.mockResolvedValue([] as never);
      db.gameShare.deleteMany.mockResolvedValue({ count: 1 } as never);
      db.householdRole.deleteMany.mockResolvedValue({ count: 1 } as never);
      db.householdMember.delete.mockResolvedValue(resolves(makeMember() as never));
    });

    it('scopes by delete conditions AND an explicit userId pin (manage implies delete for admins)', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember({ userId: 'actor-1' })));

      await service.leaveHousehold('hh-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.HouseholdMember,
        Action.delete,
      );
      // The pin is what makes "me" mean me: an Owner/Admin's delete conditions
      // (via CASL manage) cover every member of their household.
      expect(db.householdMember.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ householdId: 'hh-1', userId: 'actor-1', AND: [COND] }),
        }),
      );
      expect(db.householdMember.findFirst).toHaveBeenLastCalledWith({
        where: expect.objectContaining({ householdId: 'hh-1', userId: 'actor-1', AND: [COND], id: 'member-1' }),
        select: LOCKED_RECHECK_SELECT,
      });
      expect(db.householdMember.delete).toHaveBeenCalledWith({ where: { id: 'member-1' } });
      expect(permissions.invalidateUser).toHaveBeenCalledWith('actor-1');
    });

    it('revokes the invites the leaver sent or that name them, as being removed does (#747)', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember({ userId: 'actor-1' })));

      await service.leaveHousehold('hh-1');

      // Leaving is the leaver's own act, but the authority their invites were
      // sent with ends the same way.
      expect(invites.revokeOutstandingOfUserWithin).toHaveBeenCalledWith(db, { householdId: 'hh-1' }, 'actor-1');
      expect(invites.emit).toHaveBeenCalledWith([]);
    });

    it("ends the game shares of the leaver's games into the household, as being removed does (#810)", async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember({ userId: 'actor-1' })));

      await service.leaveHousehold('hh-1');

      expect(db.gameShare.findMany).toHaveBeenCalledWith({
        where: { householdId: 'hh-1', game: { is: { createdById: 'actor-1' } } },
      });
    });

    it('emits household.member.removed with cause left, between the invites and the ended shares', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember({ userId: 'actor-1' })));
      db.gameShare.findMany.mockResolvedValue([gameShareRow('share-1')] as never);
      const order: string[] = [];
      recordOrder(order);

      await service.leaveHousehold('hh-1');

      const removed = emittedUnder(HouseholdEvents.MemberRemoved) as HouseholdMemberRemovedEvent;
      expect(removed).toBeInstanceOf(HouseholdMemberRemovedEvent);
      expect(removed.subjectId).toBe('hh-1');
      expect(removed.before).toEqual({
        householdId: 'hh-1',
        userId: 'actor-1',
        memberId: 'member-1',
        role: SystemRole.HouseholdMember,
      });
      expect(removed.after).toEqual({
        householdId: 'hh-1',
        userId: 'actor-1',
        memberId: null,
        role: null,
        cause: MembershipEndCause.Left,
      });
      expect(emittedUnder(WebhookEventType.HouseholdMemberRemoved)).toEqual({
        subjectId: 'hh-1',
        householdId: 'hh-1',
        data: { householdId: 'hh-1', memberId: 'member-1', userId: 'actor-1' },
      });
      expect(order).toEqual([
        'commit',
        'evict',
        'invites',
        HouseholdEvents.MemberRemoved,
        WebhookEventType.HouseholdMemberRemoved,
        HouseholdEvents.GameShareEnded,
      ]);
    });

    it('rejects the sole owner leaving (400) — transfer ownership first', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner({ userId: 'actor-1' })));
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-1' }]);

      await expect(service.leaveHousehold('hh-1')).rejects.toThrow(BadRequestException);

      expect(db.householdMember.delete).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
      // Refused, so nothing is recorded (#245).
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('allows an owner to leave when another owner remains', async () => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner({ userId: 'actor-1' })));
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-1' }, { household_member_id: 'member-2' }]);

      await service.leaveHousehold('hh-1');

      expect(db.householdMember.delete).toHaveBeenCalled();
      expect(permissions.invalidateUser).toHaveBeenCalledWith('actor-1');
    });

    it('throws NotFound when the acting user is not a member of the household', async () => {
      db.householdMember.findFirst.mockResolvedValue(null);
      db.householdMember.count.mockResolvedValue(0);

      await expect(service.leaveHousehold('hh-1')).rejects.toThrow(NotFoundException);
      expect(db.householdMember.delete).not.toHaveBeenCalled();
    });

    it('throws Forbidden naming the DELETE denial when the row exists but is not deletable by the actor', async () => {
      db.householdMember.findFirst.mockResolvedValue(null);
      db.householdMember.count.mockResolvedValue(1);

      await expect(service.leaveHousehold('hh-1')).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key: 'common.forbidden.delete' }),
      });
    });

    it('throws NotFound when the household does not exist', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.leaveHousehold('hh-missing')).rejects.toThrow(NotFoundException);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('answers 404 when the household is soft-deleted before this transaction takes the lock (#386)', async () => {
      // Leaving is refused like every other transition. Restore brings back
      // what was deleted, so a member who wants out leaves once it is live.
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember({ userId: 'actor-1' })));
      stubRawQueries({ householdExists: false });

      await expect(service.leaveHousehold('hh-1')).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_found' }),
      });

      expect(db.householdMember.delete).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });
  });
  describe('removeUserWithin (#782)', () => {
    const asTx = (client: MockDatabaseService): Prisma.TransactionClient =>
      client as unknown as Prisma.TransactionClient;
    const target = makeMember({ id: 'member-2', userId: 'user-2' });

    beforeEach(() => {
      db.excludedGame.deleteMany.mockResolvedValue({ count: 0 } as never);
      db.householdRole.deleteMany.mockResolvedValue({ count: 1 } as never);
      db.householdMember.delete.mockResolvedValue(resolves(target));
    });

    it("removeUserWithin returns null for a user who isn't a member, and deletes nothing (#782)", async () => {
      db.householdMember.findUnique.mockResolvedValue(null);

      await expect(service.removeUserWithin(asTx(db), 'hh-1', 'user-2')).resolves.toBeNull();

      expect(db.householdMember.findUnique).toHaveBeenCalledWith({
        where: { householdId_userId: { householdId: 'hh-1', userId: 'user-2' } },
        select: MEMBER_SELECT,
      });
      expect(db.householdMember.delete).not.toHaveBeenCalled();
      expect(invites.revokeOutstandingOfUserWithin).not.toHaveBeenCalled();
    });

    it("removeUserWithin removes a member under the actor's manage conditions and hands back the revoked invites and the ended game shares (#782, #810)", async () => {
      const revoked = [{ eventName: 'invite.revoked', subjectId: 'inv-1' }] as never;
      db.householdMember.findUnique.mockResolvedValue(resolves(target));
      db.householdMember.findFirst.mockResolvedValue(resolves(target));
      invites.revokeOutstandingOfUserWithin.mockResolvedValue({ count: 1, events: revoked });
      db.gameShare.findMany.mockResolvedValue([gameShareRow('share-1')] as never);
      db.gameShare.deleteMany.mockResolvedValue({ count: 1 } as never);

      const removed = await service.removeUserWithin(asTx(db), 'hh-1', 'user-2');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.HouseholdMember,
        Action.manage,
      );
      expect(db.householdMember.findFirst).toHaveBeenNthCalledWith(1, {
        where: { householdId: 'hh-1', userId: 'user-2', AND: [COND] },
        select: MEMBER_SELECT,
      });
      expect(db.householdMember.delete).toHaveBeenCalledWith({ where: { id: 'member-2' } });
      expect(invites.revokeOutstandingOfUserWithin).toHaveBeenCalledWith(db, { householdId: 'hh-1' }, 'user-2');
      expect(db.gameShare.deleteMany).toHaveBeenCalledWith({ where: { id: 'share-1' } });
      // The role is the one read under the household lock, for the caller's
      // member-removed domain event (#245).
      expect(db.householdMember.findFirst).toHaveBeenLastCalledWith({
        where: { householdId: 'hh-1', userId: 'user-2', AND: [COND], id: 'member-2' },
        select: LOCKED_RECHECK_SELECT,
      });
      expect(removed).toEqual({
        removed: target,
        role: SystemRole.HouseholdMember,
        revoked,
        endedShares: [gameShareRow('share-1')],
      });

      // On the caller's transaction; evicting the cache and announcing the
      // invites and the shares wait for the caller's commit.
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
      expect(invites.emit).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it("removeUserWithin refuses with 403 a member the actor's manage conditions hide, as a household admin's hide another admin (#782)", async () => {
      db.householdMember.findUnique.mockResolvedValue(resolves(target));
      db.householdMember.findFirst.mockResolvedValue(null);
      stubCounts({ scoped: 0, unscoped: 1 });

      // In a ban's words, not removal's: the caller asked for no delete.
      await expect(service.removeUserWithin(asTx(db), 'hh-1', 'user-2')).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key: 'errors.household.ban_forbidden' }),
      });

      expect(db.householdMember.delete).not.toHaveBeenCalled();
      expect(invites.revokeOutstandingOfUserWithin).not.toHaveBeenCalled();
    });

    it('removeUserWithin refuses with 400 to remove the last owner (#782)', async () => {
      const owner = makeOwner({ id: 'member-2', userId: 'user-2' });
      db.householdMember.findUnique.mockResolvedValue(resolves(owner));
      db.householdMember.findFirst.mockResolvedValue(resolves(owner));
      stubRawQueries({ owners: ['member-2'] });

      await expect(service.removeUserWithin(asTx(db), 'hh-1', 'user-2')).rejects.toMatchObject({
        status: Http.BadRequest,
        response: expect.objectContaining({ key: 'errors.household.last_owner' }),
      });

      expect(db.householdMember.delete).not.toHaveBeenCalled();
    });
  });

  describe('emitMemberAdmitted (#245)', () => {
    it('records the origin it is given and the role on the admitted row, and sends neither in the webhook', () => {
      const initiatedAt = new Date('2026-11-19T00:00:00.000Z');
      const member = makeMember({
        id: 'member-new',
        userId: 'user-new',
        role: { role: { id: 'role-admin', name: SystemRole.HouseholdAdmin } },
      });

      service.emitMemberAdmitted(member, HouseholdMembershipOrigin.InviteAccepted, initiatedAt);

      expect(emittedNames()).toEqual([HouseholdEvents.MemberAdmitted, WebhookEventType.HouseholdMemberAdmitted]);
      const admitted = emittedUnder(HouseholdEvents.MemberAdmitted) as HouseholdMemberAdmittedEvent;
      expect(admitted).toBeInstanceOf(HouseholdMemberAdmittedEvent);
      expect(admitted).toMatchObject({ subject: ResourceType.Household, subjectId: 'hh-1', action: 'update' });
      expect(admitted.initiatedAt).toBe(initiatedAt);
      expect(admitted.before).toEqual({ householdId: 'hh-1', userId: 'user-new', memberId: null, role: null });
      expect(admitted.after).toEqual({
        householdId: 'hh-1',
        userId: 'user-new',
        memberId: 'member-new',
        role: SystemRole.HouseholdAdmin,
        origin: HouseholdMembershipOrigin.InviteAccepted,
      });
      // Ids only: no role and no origin leave for a subscriber's URL.
      expect(emittedUnder(WebhookEventType.HouseholdMemberAdmitted)).toEqual({
        subjectId: 'hh-1',
        householdId: 'hh-1',
        data: { householdId: 'hh-1', memberId: 'member-new', userId: 'user-new' },
      });
    });

    it('records no role for a row that carries none', () => {
      service.emitMemberAdmitted(
        makeMember({ role: null }),
        HouseholdMembershipOrigin.InviteAccepted,
        new Date('2026-11-19T00:00:00.000Z'),
      );

      expect((emittedUnder(HouseholdEvents.MemberAdmitted) as HouseholdMemberAdmittedEvent).after.role).toBeNull();
    });
  });

  describe('emitMemberRemoved (#245)', () => {
    const membership: RemovedMembership = {
      removed: makeMember({ id: 'member-2', userId: 'user-2' }),
      role: SystemRole.HouseholdAdmin,
      revoked: [],
      endedShares: [],
    };

    it('records the cause it is given and the role read under the lock, and sends no cause in the webhook', () => {
      const initiatedAt = new Date('2026-11-19T00:00:00.000Z');

      service.emitMemberRemoved(membership, MembershipEndCause.Banned, initiatedAt);

      expect(emittedNames()).toEqual([HouseholdEvents.MemberRemoved, WebhookEventType.HouseholdMemberRemoved]);
      const removed = emittedUnder(HouseholdEvents.MemberRemoved) as HouseholdMemberRemovedEvent;
      expect(removed.initiatedAt).toBe(initiatedAt);
      expect(removed.before).toEqual({
        householdId: 'hh-1',
        userId: 'user-2',
        memberId: 'member-2',
        role: SystemRole.HouseholdAdmin,
      });
      expect(removed.after).toEqual({
        householdId: 'hh-1',
        userId: 'user-2',
        memberId: null,
        role: null,
        cause: MembershipEndCause.Banned,
      });
      // A ban's membership end reads to a subscriber as any other does.
      expect(emittedUnder(WebhookEventType.HouseholdMemberRemoved)).toEqual({
        subjectId: 'hh-1',
        householdId: 'hh-1',
        data: { householdId: 'hh-1', memberId: 'member-2', userId: 'user-2' },
      });
    });
  });

  describe('transferOwnership', () => {
    const ACTOR = () => makeOwner({ id: 'member-actor', userId: 'actor-1' });
    const TARGET = () => makeMember({ id: 'member-2', userId: 'user-2' });

    /**
     * Dispatches the role lookups by requested name rather than by call order —
     * the service resolves owner-then-admin today, and an order-based stub would
     * pass a swap that assigns the wrong role to each party.
     */
    const stubRoles = (ids: Partial<Record<SystemRole, string>>) => {
      db.role.findUnique.mockImplementation((args) => {
        const { where } = args as { where: { name: SystemRole } };
        const id = ids[where.name];

        return Promise.resolve(id ? { id } : null) as never;
      });
    };

    /** Actor row resolves first, then the target — both via findScopedMemberOrThrow. */
    const stubMembers = (actor: HouseholdMemberWithRelations | null, target?: HouseholdMemberWithRelations | null) => {
      db.householdMember.findFirst.mockResolvedValueOnce(actor as never);
      if (target !== undefined) {
        db.householdMember.findFirst.mockResolvedValueOnce(target as never);
      }
    };

    /**
     * The preflight counts the actor's membership (`userId`); the hidden/missing
     * probes count by member id. Dispatched on shape so neither depends on the
     * order the service happens to issue them in.
     */
    const stubTransferCounts = ({ actorIsMember, targetExists }: { actorIsMember: boolean; targetExists: boolean }) => {
      db.householdMember.count.mockImplementation((args) => {
        const { where } = args as { where: { userId?: string } };

        return Promise.resolve((where.userId ? actorIsMember : targetExists) ? 1 : 0) as never;
      });
    };

    beforeEach(() => {
      stubTransferCounts({ actorIsMember: true, targetExists: true });
      stubRoles({ [SystemRole.HouseholdOwner]: 'role-owner', [SystemRole.HouseholdAdmin]: 'role-admin' });
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-actor' }]);
      db.householdMember.findUniqueOrThrow
        .mockResolvedValueOnce(makeOwner({ id: 'member-2', userId: 'user-2' }) as never)
        .mockResolvedValueOnce(
          makeMember({
            id: 'member-actor',
            userId: 'actor-1',
            role: {
              role: { id: 'role-admin', name: SystemRole.HouseholdAdmin },
            },
          }) as never,
        );
    });

    it('promotes the target and demotes the acting owner in one transaction', async () => {
      stubMembers(ACTOR(), TARGET());

      const result = await service.transferOwnership('hh-1', 'member-2');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.HouseholdMember,
        Action.manage,
      );
      expect(db.householdRole.upsert).toHaveBeenCalledWith({
        where: { householdMemberId: 'member-2' },
        create: { householdMemberId: 'member-2', roleId: 'role-owner' },
        update: { roleId: 'role-owner' },
      });
      expect(db.householdRole.upsert).toHaveBeenCalledWith({
        where: { householdMemberId: 'member-actor' },
        create: { householdMemberId: 'member-actor', roleId: 'role-admin' },
        update: { roleId: 'role-admin' },
      });
      expect(result.owner.id).toBe('member-2');
      expect(result.previousOwner.id).toBe('member-actor');
    });

    it('resolves both roles by name so seed drift cannot masquerade as a permission failure', async () => {
      stubMembers(ACTOR(), TARGET());

      await service.transferOwnership('hh-1', 'member-2');

      expect(db.role.findUnique).toHaveBeenCalledWith({
        where: { name: SystemRole.HouseholdOwner },
        select: { id: true },
      });
      expect(db.role.findUnique).toHaveBeenCalledWith({
        where: { name: SystemRole.HouseholdAdmin },
        select: { id: true },
      });
    });

    it('does NOT carry ability conditions into the upsert where clauses', async () => {
      // An upsert whose `where` matches nothing INSERTS. Scoping it the way the
      // scoped deletes are scoped would turn an authorization miss into a
      // unique-constraint error rather than the P2025 -> 403 those paths rely on.
      stubMembers(ACTOR(), TARGET());

      await service.transferOwnership('hh-1', 'member-2');

      for (const [args] of db.householdRole.upsert.mock.calls) {
        expect(args?.where).not.toHaveProperty('AND');
      }
    });

    it('creates the role row for a target that has none yet', async () => {
      stubMembers(ACTOR(), makeMember({ id: 'member-2', userId: 'user-2', role: null }));

      await service.transferOwnership('hh-1', 'member-2');

      expect(db.householdRole.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: { householdMemberId: 'member-2', roleId: 'role-owner' } }),
      );
    });

    it('evicts both parties in one bulk call', async () => {
      stubMembers(ACTOR(), TARGET());

      await service.transferOwnership('hh-1', 'member-2');

      expect(permissions.invalidateUsers).toHaveBeenCalledWith(['actor-1', 'user-2']);
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('takes the household lock, then the owner lock, before issuing either write', async () => {
      stubMembers(ACTOR(), TARGET());

      await service.transferOwnership('hh-1', 'member-2');

      const rawStatements = db.$queryRaw.mock.calls.map((call: unknown[]) => call[0]);

      // Household row first: it is the mutex. The owner-row lock cannot serialize
      // two transitions on its own, because the set it covers is selected by the
      // column a transfer rewrites (#239).
      expect(rawStatements.map((query: unknown) => isRoleTransitionLockSql(query))).toEqual([true, false]);
      expect(rawStatements.filter(isOwnerLockSql)).toHaveLength(1);

      // Locked before either write, or it guards nothing.
      const lockOrder = db.$queryRaw.mock.invocationCallOrder[1];
      const firstUpsert = db.householdRole.upsert.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(firstUpsert);
    });

    it('refuses (403) an owner demoted concurrently, whose own row still says owner', async () => {
      // Same guard as above, reached from the state that actually matters: the
      // actor's row reads HouseholdOwner, and the locked set disagrees because a
      // concurrent transfer demoted them. Deciding from `actor.role` would let
      // this through and produce two owners-turned-admins and no owner.
      stubMembers(ACTOR(), TARGET());
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-9' }]);

      await expect(service.transferOwnership('hh-1', 'member-2')).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key: 'common.forbidden.update' }),
      });
      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(permissions.invalidateUsers).not.toHaveBeenCalled();
    });

    it('answers 404 and emits nothing when the household is soft-deleted before the lock (#386)', async () => {
      // The ordering the preflight cannot see: it found a live household, then
      // a soft-delete committed before this transaction took the lock. Without
      // the lock's own liveness check the swap went through and the audit trail
      // and webhooks recorded a transfer on a household the API treats as gone.
      stubMembers(ACTOR(), TARGET());
      stubRawQueries({ householdExists: false, owners: ['member-actor'] });

      await expect(service.transferOwnership('hh-1', 'member-2')).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_found' }),
      });

      // Refused at the lock, which comes first, so nothing after it ran.
      expect(db.householdMember.findFirst).not.toHaveBeenCalled();
      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(permissions.invalidateUsers).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('reads both members under the lock, so no pre-lock/post-lock skew exists', async () => {
      // The earlier design read first and re-checked after locking. Locking
      // first removes the window instead of double-checking it.
      stubMembers(ACTOR(), TARGET());

      await service.transferOwnership('hh-1', 'member-2');

      const lockOrder = db.$queryRaw.mock.invocationCallOrder[0];
      const firstRead = db.householdMember.findFirst.mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(firstRead);
    });

    it('refuses (403) an actor absent from the locked owner set, before reading the target', async () => {
      // Authorization strictly before validation: a 400 naming the target would
      // answer "is member X already the owner?" for someone about to get a 403.
      //
      // Note what expresses "not an owner" here. The guard reads the LOCKED set,
      // never `actor.role` — so the member row's role field is irrelevant and
      // stubbing it non-owner would prove nothing. The locked set is the only
      // authority, which is the whole point of taking the lock first.
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-someone-else' }]);
      stubMembers(makeMember({ id: 'member-actor', userId: 'actor-1' }));

      await expect(service.transferOwnership('hh-1', 'member-2')).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key: 'common.forbidden.update' }),
      });
      // Only the actor was read; the target was never touched.
      expect(db.householdMember.findFirst).toHaveBeenCalledTimes(1);
      expect(db.householdRole.upsert).not.toHaveBeenCalled();
    });

    it('refuses a non-member without opening a transaction or taking the lock', async () => {
      // The controller gate asserts the actor owns SOME household, not this one,
      // so an owner of another household reaches the service. Without the
      // preflight they would lock this household's owner rows before being
      // refused, giving any authenticated owner a contention lever against any
      // household id they can name.
      stubTransferCounts({ actorIsMember: false, targetExists: true });

      await expect(service.transferOwnership('hh-other', 'member-2')).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_a_member' }),
      });
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    it('refuses (400) transferring to yourself', async () => {
      const actor = ACTOR();
      stubMembers(actor, actor);

      await expect(service.transferOwnership('hh-1', 'member-actor')).rejects.toThrow(BadRequestException);
      expect(db.householdRole.upsert).not.toHaveBeenCalled();
    });

    it('refuses (400) a target that already holds owner, per the locked set', async () => {
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-actor' }, { household_member_id: 'member-2' }]);
      stubMembers(ACTOR(), makeOwner({ id: 'member-2', userId: 'user-2' }));

      await expect(service.transferOwnership('hh-1', 'member-2')).rejects.toThrow(BadRequestException);
      expect(db.householdRole.upsert).not.toHaveBeenCalled();
    });

    it('fails loud (500) when either household role is unprovisioned', async () => {
      stubMembers(ACTOR(), TARGET());
      stubRoles({ [SystemRole.HouseholdOwner]: 'role-owner' });

      await expect(service.transferOwnership('hh-1', 'member-2')).rejects.toThrow(InternalServerErrorException);
      // Resolved outside the transaction, so seed drift never opens one or takes
      // the owner lock.
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(permissions.invalidateUsers).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('throws NotFound when the household does not exist', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.transferOwnership('hh-missing', 'member-2')).rejects.toThrow(NotFoundException);
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('throws NotFound naming the actor when the acting user is not a member', async () => {
      stubTransferCounts({ actorIsMember: false, targetExists: false });
      stubMembers(null);

      await expect(service.transferOwnership('hh-1', 'member-2')).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.not_a_member' }),
      });
    });

    it('throws NotFound naming the target when the target member does not exist', async () => {
      stubTransferCounts({ actorIsMember: true, targetExists: false });
      stubMembers(ACTOR(), null);

      await expect(service.transferOwnership('hh-1', 'member-missing')).rejects.toMatchObject({
        status: Http.NotFound,
        response: expect.objectContaining({ key: 'errors.household.member_not_found' }),
      });
    });

    it('reports the UPDATE denial, not view, for a target hidden from the actor', async () => {
      stubTransferCounts({ actorIsMember: true, targetExists: true });
      stubMembers(ACTOR(), null);

      await expect(service.transferOwnership('hh-1', 'member-2')).rejects.toMatchObject({
        status: Http.Forbidden,
        response: expect.objectContaining({ key: 'common.forbidden.update' }),
      });
    });

    it('maps a write-time P2025 to Forbidden without invalidating or emitting', async () => {
      stubMembers(ACTOR(), TARGET());
      db.householdRole.upsert.mockRejectedValue(dependentRecordNotFound());

      await expect(service.transferOwnership('hh-1', 'member-2')).rejects.toThrow(ForbiddenException);
      expect(permissions.invalidateUsers).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    describe('emissions', () => {
      it('emits the audited mutation event describing the household, not a role row', async () => {
        stubMembers(ACTOR(), TARGET());

        await service.transferOwnership('hh-1', 'member-2');

        expect(events.emit).toHaveBeenCalledWith(
          HouseholdEvents.OwnershipTransferred,
          expect.objectContaining({
            subject: ResourceType.Household,
            subjectId: 'hh-1',
            action: 'update',
            before: { householdId: 'hh-1', ownerMemberId: 'member-actor', ownerUserId: 'actor-1' },
            after: { householdId: 'hh-1', ownerMemberId: 'member-2', ownerUserId: 'user-2' },
          }),
        );
      });

      it('emits a webhook envelope whose subjectId resolves against the descriptor subject', async () => {
        // The dispatcher checks visibility of `subjectId` AS the descriptor's
        // subject (Household). A role-row id here would resolve to no row and the
        // event would be registered but never delivered.
        stubMembers(ACTOR(), TARGET());

        await service.transferOwnership('hh-1', 'member-2');

        expect(events.emit).toHaveBeenCalledWith(
          WebhookEventType.HouseholdOwnershipTransferred,
          expect.objectContaining({ subjectId: 'hh-1', householdId: 'hh-1' }),
        );
      });

      it('carries ids only in the webhook body — no usernames, profiles, or emails', async () => {
        stubMembers(ACTOR(), TARGET());

        await service.transferOwnership('hh-1', 'member-2');

        const envelope = events.emit.mock.calls.find(
          ([name]) => name === WebhookEventType.HouseholdOwnershipTransferred,
        )?.[1] as { data: Record<string, unknown> };

        expect(envelope.data).toEqual({
          householdId: 'hh-1',
          previousOwnerMemberId: 'member-actor',
          previousOwnerUserId: 'actor-1',
          newOwnerMemberId: 'member-2',
          newOwnerUserId: 'user-2',
        });
      });

      it('does not fail the request when a listener throws after the commit', async () => {
        // EventEmitter2 is configured without `ignoreErrors`, so a synchronous
        // listener that throws propagates out of emit(). The transfer is already
        // committed at that point — reporting 500 would send the client to retry
        // into a 400 "already an owner".
        stubMembers(ACTOR(), TARGET());
        const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        events.emit.mockImplementation(() => {
          throw new Error('audit listener exploded');
        });

        const result = await service.transferOwnership('hh-1', 'member-2');

        expect(result.owner.id).toBe('member-2');
        // Each emit is guarded on its own by the publisher (#245), so the
        // webhook is still attempted after the audit listener's throw, and
        // each failure is logged under the name of what was lost.
        expect(events.emit).toHaveBeenCalledTimes(2);
        expect(logged.mock.calls.map(([message]) => message)).toEqual([
          expect.stringContaining(`for ${HouseholdEvents.OwnershipTransferred} (Household hh-1)`),
          expect.stringContaining(`for ${WebhookEventType.HouseholdOwnershipTransferred} (Household hh-1)`),
        ]);
        logged.mockRestore();
      });

      it('omits occurrenceId rather than reusing an id that is stable across transfers', async () => {
        // householdId and either role-row id are stable across DIFFERENT
        // transfers, so using one as the dedup key would drop the second
        // legitimate transfer's delivery. No key means no dedup, which is the
        // envelope's documented fallback.
        stubMembers(ACTOR(), TARGET());

        await service.transferOwnership('hh-1', 'member-2');

        const envelope = events.emit.mock.calls.find(
          ([name]) => name === WebhookEventType.HouseholdOwnershipTransferred,
        )?.[1] as { occurrenceId?: string };

        expect(envelope.occurrenceId).toBeUndefined();
      });

      it('emits only after the transaction commits', async () => {
        // Deliberately NOT an `invocationCallOrder` comparison. The db delegates
        // come from `createMockDatabaseService`, which builds them with a
        // directly-imported `jest-mock`; `events.emit` here is the global
        // `jest.fn()` from the test environment. Those are two separate
        // ModuleMocker instances with independent invocation counters, so their
        // order values are not comparable — a comparison between them reads as a
        // real ordering failure while proving nothing either way. Order is only
        // safe to compare among mocks from the SAME source (see the owner-lock
        // test, which compares two db delegates).
        //
        // Probing from inside the transaction tests the property directly: an
        // emission describing a transfer that later rolled back is worse than a
        // missing one, so nothing may fire while the transaction is still open.
        stubMembers(ACTOR(), TARGET());
        let emitsDuringTransaction = -1;
        db.$transaction.mockImplementation(async (cb) => {
          const committed = await cb(db);
          emitsDuringTransaction = events.emit.mock.calls.length;

          return committed;
        });

        await service.transferOwnership('hh-1', 'member-2');

        expect(emitsDuringTransaction).toBe(0);
        // Both subsystems fed from the one call site: audit + webhook.
        expect(events.emit).toHaveBeenCalledTimes(2);
      });
    });
  });

  describe('ownerless-household race (review finding 1)', () => {
    it('refuses to delete a member the locked set reports as sole owner, whatever the read said', async () => {
      // The read returns a plain member — the state before a concurrent
      // transferOwnership committed. The lock reports that same member as the
      // household's only owner. Deciding from `member.role` here deletes the
      // last owner and leaves the household unadministrable, with no error.
      db.householdMember.findFirst.mockResolvedValue(resolves(makeMember({ id: 'member-1' })));
      db.$queryRaw.mockResolvedValue([{ household_member_id: 'member-1' }]);

      await expect(service.removeMember('hh-1', 'member-1')).rejects.toMatchObject({
        status: Http.BadRequest,
        response: expect.objectContaining({ key: 'errors.household.last_owner' }),
      });
      expect(db.householdMember.delete).not.toHaveBeenCalled();
      expect(permissions.invalidateUser).not.toHaveBeenCalled();
    });

    it('does not take a household-wide lock for a request that 404s', async () => {
      // Reading first is safe here — the decision uses only the immutable
      // `member.id` plus the locked set — and it keeps missing-member requests
      // from locking every owner row in the household.
      db.householdMember.findFirst.mockResolvedValue(null);
      db.householdMember.count.mockResolvedValue(0);

      await expect(service.removeMember('hh-1', 'member-missing')).rejects.toThrow(NotFoundException);
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('addMemberWithin', () => {
    /**
     * The seam takes a `Prisma.TransactionClient` because its guarantees are row
     * locks, which only hold for the life of a transaction. The mock is
     * structurally a subset of that client, so one documented widening lives
     * here rather than an `any` at every call site.
     */
    const asTx = (client: MockDatabaseService): Prisma.TransactionClient =>
      client as unknown as Prisma.TransactionClient;

    const PARAMS = {
      householdId: 'hh-1',
      userId: 'user-2',
      origin: HouseholdMembershipOrigin.InviteAccepted,
      addedById: 'user-inviter',
    } as const;

    /** No existing membership, role row present. The happy-path preconditions. */
    const stubAdmissible = (created: HouseholdMemberWithRelations = makeMember({ id: 'member-new' })) => {
      db.householdMember.findUnique.mockResolvedValue(null);
      db.role.findUnique.mockResolvedValue({ id: 'role-member' } as never);
      db.householdMember.create.mockResolvedValue(created as never);
    };

    /**
     * A membership duplicate in the shape the database actually produces:
     * `@prisma/adapter-pg` reports the raw column pair under
     * `meta.driverAdapterError.cause.constraint.fields` and no `meta.target` at
     * all (measured 2026-08-10, #298; pinned in `p2002-shape.spec.ts`).
     *
     * Fabricated through `@bge/database`'s shared factory rather than locally.
     * The defect this suite once asserted as correct was possible because four
     * specs each invented their own payload, so the discriminator was only ever
     * tested against the mock that fed it.
     */
    const membershipDuplicate = () => uniqueViolation({ fields: HOUSEHOLD_MEMBER_UNIQUE_COLUMNS });

    it('inserts the member and its role in the caller transaction, shaped by MEMBER_SELECT', async () => {
      const created = makeMember({ id: 'member-new', userId: 'user-2' });
      stubAdmissible(created);

      const result = await service.addMemberWithin(asTx(db), PARAMS);

      expect(db.householdMember.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            householdId: 'hh-1',
            userId: 'user-2',
            role: { create: { roleId: 'role-member' } },
          }),
          select: MEMBER_SELECT,
        }),
      );
      expect(result.member).toBe(created);
      expect(result.admitted).toBe(true);
    });

    describe('a household ban (#782)', () => {
      it('refuses a user the household has banned, before any quota is taken (#782)', async () => {
        stubAdmissible();
        db.householdBan.findUnique.mockResolvedValue({ id: 'ban-1' } as never);

        await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toMatchObject({
          status: Http.Forbidden,
          response: expect.objectContaining({ key: 'errors.household.banned_from_household' }),
        });

        expect(db.householdBan.findUnique).toHaveBeenCalledWith({
          where: { householdId_userId: { householdId: 'hh-1', userId: 'user-2' } },
          select: { id: true },
        });
        expect(quotas.consume).not.toHaveBeenCalled();
        expect(db.householdMember.create).not.toHaveBeenCalled();
      });

      it('checks the ban under the household lock (#782)', async () => {
        stubAdmissible();

        await service.addMemberWithin(asTx(db), PARAMS);

        // Both are the database double's mocks, so they share one call counter.
        const shareLock = db.$queryRaw.mock.calls.findIndex((call: unknown[]) => isHouseholdShareLockSql(call[0]));
        expect(shareLock).toBeGreaterThanOrEqual(0);
        expect(db.$queryRaw.mock.invocationCallOrder[shareLock]).toBeLessThan(
          db.householdBan.findUnique.mock.invocationCallOrder[0],
        );
      });
    });

    it('defaults the role to HouseholdMember', async () => {
      stubAdmissible();

      await service.addMemberWithin(asTx(db), PARAMS);

      expect(db.role.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { name: SystemRole.HouseholdMember } }),
      );
    });

    it.each([SystemRole.HouseholdAdmin, SystemRole.HouseholdGuest, SystemRole.HouseholdMember] as const)(
      'accepts the assignable role %s',
      async (role: AssignableHouseholdRole) => {
        stubAdmissible();

        await service.addMemberWithin(asTx(db), { ...PARAMS, role });

        expect(db.role.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { name: role } }));
        expect(db.householdMember.create).toHaveBeenCalled();
      },
    );

    // Rejected BEFORE any write is issued. Rejecting after the insert would
    // leave the refusal dependent on a rollback the caller controls, and an
    // owner admitted here would bypass transfer-ownership's locking (#158).
    it.each([SystemRole.HouseholdOwner, SystemRole.Admin, SystemRole.EventHost] as const)(
      'rejects the non-assignable role %s without writing',
      async (role: SystemRole) => {
        stubAdmissible();

        await expect(
          // Cast is the point of the test: a caller resolving a role from an
          // `Invite.roleId` holds a plain `SystemRole`, and the runtime guard —
          // not just the parameter type — has to refuse it.
          service.addMemberWithin(asTx(db), { ...PARAMS, role: role as AssignableHouseholdRole }),
        ).rejects.toThrow(BadRequestException);

        expect(db.householdMember.create).not.toHaveBeenCalled();
        expect(db.householdRole.create).not.toHaveBeenCalled();
        // `$queryRaw` alone only proves the household ROW lock was skipped. The
        // advisory lock lives inside the mocked `consume`, so without this a
        // refactor that moved quota consumption ahead of the role guard would
        // still pass while taking a lock for a request that cannot succeed.
        expect(db.$queryRaw).not.toHaveBeenCalled();
        expect(quotas.consume).not.toHaveBeenCalled();
      },
    );

    it('throws NotFound when the household is missing or soft-deleted, without writing', async () => {
      stubAdmissible();
      stubRawQueries({ householdExists: false });

      await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toThrow(NotFoundException);
      expect(db.householdMember.create).not.toHaveBeenCalled();
    });

    it('takes the household share lock on the caller transaction, not the base client', async () => {
      stubAdmissible();
      const tx = { ...db, $queryRaw: jest.fn().mockResolvedValue([{ id: 'hh-1' }]) } as unknown as MockDatabaseService;

      await service.addMemberWithin(asTx(tx), PARAMS);

      expect(tx.$queryRaw).toHaveBeenCalled();
      // A lock taken on the base client would serialize nothing: the guarantee
      // only holds for the life of the caller's transaction.
      expect(db.$queryRaw).not.toHaveBeenCalled();
    });

    // The seam owns the soft-delete guard outright, and this assertion is the
    // thing that keeps it that way.
    //
    // Adding `assertHouseholdExists` alongside the lock would NOT be harmless
    // belt-and-braces. It is an unlocked `count` on the base client, so it
    // answers from outside the caller's transaction and its result is stale the
    // instant it returns — the precise read/insert window `lockExistingHousehold`
    // exists to close. Two guards where one is unsound reads as more careful
    // while making the unsound one look load-bearing, and the next person to
    // touch this has to re-derive which of the two actually holds. The lock
    // already covers both outcomes the probe would (absent, soft-deleted), so
    // the probe can only add a redundant round trip and a false sense of rigor.
    it('does not use the unlocked household existence probe', async () => {
      stubAdmissible();

      await service.addMemberWithin(asTx(db), PARAMS);

      expect(db.household.count).not.toHaveBeenCalled();
    });

    it('persists the supplied origin and addedById', async () => {
      stubAdmissible();

      await service.addMemberWithin(asTx(db), {
        ...PARAMS,
        origin: HouseholdMembershipOrigin.JoinApproved,
        addedById: 'user-approver',
      });

      expect(db.householdMember.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            origin: HouseholdMembershipOrigin.JoinApproved,
            addedById: 'user-approver',
          }),
        }),
      );
    });

    it('returns the existing row without inserting when the user is already a member', async () => {
      const existing = makeMember({ id: 'member-existing', userId: 'user-2' });
      db.householdMember.findUnique.mockResolvedValue(existing as never);

      const result = await service.addMemberWithin(asTx(db), PARAMS);

      expect(db.householdMember.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { householdId_userId: { householdId: 'hh-1', userId: 'user-2' } },
          select: MEMBER_SELECT,
        }),
      );
      expect(result.member).toBe(existing);
      // Nobody joined: a caller whose act is a join can tell that from a join (#163).
      expect(result.admitted).toBe(false);
      expect(db.householdMember.create).not.toHaveBeenCalled();
    });

    // Silently applying the requested role would turn any invite link into a
    // privilege-escalation path. Role changes are updateMemberRole's job.
    it('leaves an existing member role untouched even when a different role is requested', async () => {
      const existing = makeMember({ id: 'member-existing', userId: 'user-2' });
      db.householdMember.findUnique.mockResolvedValue(existing as never);

      const result = await service.addMemberWithin(asTx(db), { ...PARAMS, role: SystemRole.HouseholdAdmin });

      expect(result.member.role?.role.name).toBe(SystemRole.HouseholdMember);
      expect(db.householdRole.upsert).not.toHaveBeenCalled();
      expect(db.householdRole.create).not.toHaveBeenCalled();
      expect(db.role.findUnique).not.toHaveBeenCalled();
    });

    // Recovery in place is impossible: Postgres has aborted the transaction, so
    // reading the winner's row back here would fail too. 409 and let the caller
    // retry the whole transaction into the pre-read.
    it('maps a concurrent duplicate insert to Conflict rather than re-reading', async () => {
      stubAdmissible();
      db.householdMember.create.mockRejectedValue(membershipDuplicate());

      await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toThrow(ConflictException);
      expect(db.householdMember.findUnique).toHaveBeenCalledTimes(1);
    });

    // Load-bearing for #298's fallback, which answers 409 for ANY unidentifiable
    // unique violation. The gate keeping a connection reset out of that branch is
    // `isPrismaUniqueConstraintError`; drop it and every write failure becomes a
    // 409. That is why `constraintIdentity` reports `not-a-unique-violation`
    // separately from `unknown` — the two must not share a fallback.
    it('rethrows a non-unique write failure untouched', async () => {
      stubAdmissible();
      const failure = new Error('connection reset');
      db.householdMember.create.mockRejectedValue(failure);

      await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toThrow(failure);
    });

    // Seed drift is a server misconfiguration, not a caller error — it must not
    // present as a permission or validation failure.
    it('surfaces an unprovisioned role as InternalServerError without writing', async () => {
      db.householdMember.findUnique.mockResolvedValue(null);
      db.role.findUnique.mockResolvedValue(null);

      await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toThrow(InternalServerErrorException);
      expect(db.householdMember.create).not.toHaveBeenCalled();
    });

    // Both are the caller's post-commit contract. Asserted negatively because a
    // regression here is otherwise silent: invalidating inside the transaction
    // evicts a graph for a membership that may still roll back, and the 5-minute
    // TTL makes the resulting stale-grant window invisible.
    it('performs no ability-cache invalidation and emits nothing', async () => {
      stubAdmissible();

      await service.addMemberWithin(asTx(db), PARAMS);

      expect(permissions.invalidateUser).not.toHaveBeenCalled();
      expect(permissions.invalidateUsers).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('returns an empty softOverages list when no cap applies', async () => {
      stubAdmissible();

      await expect(service.addMemberWithin(asTx(db), PARAMS)).resolves.toEqual(
        expect.objectContaining({ softOverages: [] }),
      );
    });

    // Founder membership is created by `HouseholdService.create`, never here.
    // Accepting it would stamp a later admission as the household's creation —
    // the exact question the discriminant exists to answer. 500 rather than 400
    // because `origin` is never client-derived: every call site passes a literal.
    it('rejects the Founder origin as a server error, without writing', async () => {
      stubAdmissible();

      await expect(
        // Cast is the point: the parameter type already excludes Founder, so only
        // a cast or a dynamically resolved value could get here — and the runtime
        // guard has to catch those.
        service.addMemberWithin(asTx(db), {
          ...PARAMS,
          origin: HouseholdMembershipOrigin.Founder as unknown as AdmissibleMembershipOrigin,
        }),
      ).rejects.toThrow(InternalServerErrorException);

      expect(db.householdMember.create).not.toHaveBeenCalled();
      // Refused before any lock is taken, like the role guard.
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(quotas.consume).not.toHaveBeenCalled();
    });

    it.each([HouseholdMembershipOrigin.InviteAccepted, HouseholdMembershipOrigin.JoinApproved] as const)(
      'admits with the %s origin',
      async (origin: AdmissibleMembershipOrigin) => {
        stubAdmissible();

        await service.addMemberWithin(asTx(db), { ...PARAMS, origin });

        expect(db.householdMember.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ origin }) }),
        );
      },
    );

    /**
     * #298. Every case in this block previously asserted the DEFECT as correct:
     * the discriminator read `meta.target`, which this stack never populates, so
     * four cases pinned a rethrow — including one for "a P2002 carrying no target
     * at all", which is the only shape that ever occurred. The suite was green
     * BECAUSE it asserted the failure, and anyone reading it concluded the
     * discrimination worked.
     */
    describe('duplicate discrimination (#298)', () => {
      // Each entry is a SPELLING of the one membership constraint, keyed to the
      // source it arrives from. The index name is what ships on
      // @prisma/adapter-pg 7.10, the column pair is what 7.8 reported; the field
      // names are accepted so that Prisma restoring `meta.target` cannot silently
      // demote every real conflict to the unknown fallback.
      it.each([
        [
          'the mapped index name, via the driver adapter',
          () => uniqueViolation({ index: HOUSEHOLD_MEMBER_UNIQUE_CONSTRAINT }),
        ],
        ['raw columns, via the driver adapter', () => uniqueViolation({ fields: HOUSEHOLD_MEMBER_UNIQUE_COLUMNS })],
        [
          'Prisma field names, via a restored meta.target',
          () => uniqueViolation({ target: HOUSEHOLD_MEMBER_UNIQUE_FIELDS }),
        ],
      ])('maps a duplicate reported as %s to Conflict', async (_label, build: () => Error) => {
        stubAdmissible();
        db.householdMember.create.mockRejectedValue(build());

        await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toThrow(ConflictException);
      });

      // FLIPPED from rethrow. An unidentifiable P2002 is not evidence that some
      // OTHER constraint fired, and the previous assertion turned "I could not
      // tell" into a 500 on the one path the 409 exists to serve. Answering 409 is
      // sound because the membership unique is the only violation this insert can
      // reach — an enumeration the schema guard below keeps true.
      it.each([
        ['no meta at all', uniqueViolationWithoutMeta],
        ['no driver adapter error', () => uniqueViolation({ omitDriverAdapterError: true })],
        ['a driver adapter error naming no constraint', () => uniqueViolation({ fields: [] })],
      ])('maps a P2002 carrying %s to Conflict rather than rethrowing', async (_label, build: () => Error) => {
        stubAdmissible();
        db.householdMember.create.mockRejectedValue(build());

        await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toThrow(ConflictException);
      });

      // Still rethrown, and now with a MEASURED comparator rather than an invented
      // one: `['id']` is what a primary-key collision reports (#298 case 3).
      // Translating this to "already a member" would hide an unrelated database
      // failure behind a confidently wrong answer.
      it.each([
        ['a primary key collision', ['id']],
        ['an unrelated future unique', ['household_member_id', 'role_id']],
      ])('rethrows a P2002 identified as %s', async (_label, fields: readonly string[]) => {
        stubAdmissible();
        const error = uniqueViolation({ fields });
        db.householdMember.create.mockRejectedValue(error);

        await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toBe(error);
      });

      // The reason spellings are compared as an EXACT SET rather than by
      // membership. A superset is a DIFFERENT constraint; accepting it would
      // answer confidently about the wrong index, and it is the failure mode a
      // third column added to the unique would introduce.
      it('rethrows a P2002 whose fields are a superset of the membership pair', async () => {
        stubAdmissible();
        const error = uniqueViolation({ fields: ['household_id', 'user_id', 'archived_at'] });
        db.householdMember.create.mockRejectedValue(error);

        await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toBe(error);
      });

      // A single name is not the pair. Retained from the original block, now
      // meaningful for a different reason: exact-set comparison rejects it on
      // LENGTH, so this also guards against a future rewrite that loosens the
      // comparison back to membership.
      it('rethrows a P2002 naming one column of the pair without the other', async () => {
        stubAdmissible();
        const error = uniqueViolation({ fields: ['user_id'] });
        db.householdMember.create.mockRejectedValue(error);

        await expect(service.addMemberWithin(asTx(db), PARAMS)).rejects.toBe(error);
      });
    });

    describe('quota gate (#159)', () => {
      it('consumes one member against household_member_count on the caller transaction', async () => {
        stubAdmissible();

        await service.addMemberWithin(asTx(db), PARAMS);

        expect(quotas.consume).toHaveBeenCalledWith(
          'household_member_count',
          1n,
          { userId: 'actor-1', householdId: 'hh-1' },
          db,
        );
      });

      // `QuotaCheckContext.userId` is the acting principal, and neither
      // parameter is reliably that: for `InviteAccepted` the actor is the
      // invitee while `addedById` is the absent inviter, and for `JoinApproved`
      // it is the approver. Passing either would charge the wrong principal the
      // moment a User-scope cap exists on this resource.
      it('charges the acting principal, not the joining user or the admitting actor', async () => {
        stubAdmissible();
        abilityService.getActingUserId.mockReturnValue('actor-approver');

        await service.addMemberWithin(asTx(db), { ...PARAMS, userId: 'user-2', addedById: 'user-inviter' });

        expect(quotas.consume).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ userId: 'actor-approver' }),
          expect.anything(),
        );
      });

      // The advisory lock `consume` takes only holds for the life of the
      // transaction it is handed. Passing the base client would compile, pass a
      // naive assertion, and serialize nothing — two concurrent admissions would
      // both read the pre-image and both pass a full cap.
      it('hands consume the caller transaction, never the base client', async () => {
        stubAdmissible();
        const tx = {
          ...db,
          $queryRaw: jest.fn().mockResolvedValue([{ id: 'hh-1' }]),
        } as unknown as MockDatabaseService;

        await service.addMemberWithin(asTx(tx), PARAMS);

        expect(quotas.consume).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), tx);
      });

      // Charging an idempotent return would let a client walk a household past
      // its cap by replaying a single accept — the roster never grows, but the
      // usage counter would.
      it('does not consume when the user is already a member', async () => {
        const existing = makeMember({ id: 'member-existing', userId: 'user-2' });
        db.householdMember.findUnique.mockResolvedValue(existing as never);

        const result = await service.addMemberWithin(asTx(db), PARAMS);

        expect(quotas.consume).not.toHaveBeenCalled();
        expect(result.softOverages).toEqual([]);
      });

      // NOTE (#288): the status assertion below pins 402, which is inherited
      // from `QuotaExceededException` rather than chosen for this path. When
      // that taxonomy is settled, this is the assertion to update — the
      // machine-readable fields underneath it are the stable contract and
      // should survive whatever the status becomes.
      it('rejects with QuotaExceededException carrying the binding constraint, without writing', async () => {
        stubAdmissible();
        quotas.consume.mockResolvedValue(FULL_HOUSEHOLD);

        // One invocation, awaited twice, so the call-count assertion below stays
        // meaningful.
        const attempt = service.addMemberWithin(asTx(db), PARAMS);

        await expect(attempt).rejects.toThrow(QuotaExceededException);
        await expect(attempt).rejects.toMatchObject({
          status: Http.PaymentRequired,
          resource: 'household_member_count',
          limit: 8n,
          currentUsage: 8n,
          attemptedAmount: 1n,
        });

        expect(db.householdMember.create).not.toHaveBeenCalled();
        // Pre-read plus the confirming re-read: a cap breach is only reported
        // once the membership is confirmed still absent.
        expect(db.householdMember.findUnique).toHaveBeenCalledTimes(2);
      });

      // A denial while a concurrent admission of the SAME user committed is not a
      // full household — the usage measured against already includes the row this
      // call was about to insert. Reporting 402 would tell the caller the
      // household is full when the membership it asked for exists; for #163 that
      // would be an invitee told so about a household they are in.
      it('returns the concurrently admitted row instead of reporting quota exhaustion', async () => {
        const winner = makeMember({ id: 'member-winner', userId: 'user-2' });
        db.role.findUnique.mockResolvedValue({ id: 'role-member' } as never);
        // Absent at the pre-read, present once the quota lock is granted.
        db.householdMember.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(winner as never);
        quotas.consume.mockResolvedValue(FULL_HOUSEHOLD);

        const result = await service.addMemberWithin(asTx(db), PARAMS);

        expect(result.member).toBe(winner);
        // Nothing was admitted by this call, so it crossed no soft cap.
        expect(result.admitted).toBe(false);
        expect(result.softOverages).toEqual([]);
        expect(db.householdMember.create).not.toHaveBeenCalled();
        expect(db.householdMember.findUnique).toHaveBeenCalledTimes(2);
      });

      // Every other case here uses the unconstrained default decision, where
      // `scope`, `limit`, and `currentUsage` are all null. Without this, an
      // implementation that refused whenever a cap APPLIED — rather than when one
      // was exceeded — would satisfy the whole suite.
      it('admits the member when an enforced cap still has headroom', async () => {
        stubAdmissible();
        quotas.consume.mockResolvedValue(
          quotaDecision({ allowed: true, scope: QuotaScope.Household, limit: 8n, currentUsage: 7n }),
        );

        const result = await service.addMemberWithin(asTx(db), PARAMS);

        expect(db.householdMember.create).toHaveBeenCalled();
        expect(result.member.id).toBe('member-new');
        expect(result.admitted).toBe(true);
      });

      // Consuming after the insert would take the advisory lock too late to
      // serialize anything, so the order is part of the contract, not an
      // incidental arrangement of statements.
      it('consumes before inserting, not after', async () => {
        stubAdmissible();

        await service.addMemberWithin(asTx(db), PARAMS);

        const consumeOrder = quotas.consume.mock.invocationCallOrder[0];
        const createOrder = db.householdMember.create.mock.invocationCallOrder[0];
        expect(consumeOrder).toBeLessThan(createOrder);
      });

      // Emitting inside the caller's transaction would warn about usage a
      // rollback undoes. The seam returns them; the caller emits post-commit.
      it('returns soft overages rather than emitting them', async () => {
        const overage: QuotaSoftOverageEvent = {
          scope: QuotaScope.Household,
          scopeId: 'hh-1',
          resource: 'household_member_count',
          currentUsage: '8',
          attemptedAmount: '1',
          limit: '8',
        };
        stubAdmissible();
        quotas.consume.mockResolvedValue(quotaDecision({ softOverage: true, softOverages: [overage] }));

        const result = await service.addMemberWithin(asTx(db), PARAMS);

        expect(result.softOverages).toEqual([overage]);
        expect(quotas.emitSoftOverages).not.toHaveBeenCalled();
      });
    });
  });

  /**
   * Guards #239's first gap without a database. `$queryRaw` is mocked, so the
   * lock SQL never executes and a later `@map` rename would pass every other
   * test in this suite. The checked-in Prisma models are the authoritative source
   * of mapped names — Prisma 7's client generator exposes no runtime DMMF and its
   * output is gitignored, so the schema files are also the only source available.
   *
   * Covers both raw statements the service issues: the owner lock (#157/#158)
   * and the household share lock the member-creation seam takes (#276).
   *
   * Still does NOT show either lock serializes; that needs two real concurrent
   * transactions (#239).
   */
  describe('raw lock SQL', () => {
    // The three models the lock's SQL touches, read by name. Naming them fails
    // loudly with the missing path if a model moves, where a directory walk
    // would silently find nothing.
    const MODEL_FILES = [
      'household/household-role.prisma',
      'household/household-member.prisma',
      'household/household.prisma',
      'permissions/role.prisma',
    ];

    const readSchema = (): string => readPrismaModels(__dirname, ...MODEL_FILES);

    const table = (schema: string, model: string): string => prismaTable(schema, 'model', model);
    const column = (schema: string, model: string, field: string): string => prismaColumn(schema, model, field);

    const captureLockSql = async (): Promise<string> => {
      db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner()));
      db.excludedGame.deleteMany.mockResolvedValue({ count: 0 } as never);
      db.gameShare.findMany.mockResolvedValue([] as never);
      db.householdRole.deleteMany.mockResolvedValue({ count: 1 } as never);
      db.householdMember.delete.mockResolvedValue(resolves(makeOwner() as never));
      stubRawQueries({ owners: ['member-1', 'member-2'] });

      await service.removeMember('hh-1', 'member-1');

      const ownerLock = db.$queryRaw.mock.calls.map((call: unknown[]) => call[0]).find(isOwnerLockSql);
      expect(ownerLock).toBeDefined();

      return rawQueryText(ownerLock);
    };

    it('references only identifiers the Prisma models actually map to', async () => {
      const text = await captureLockSql();
      const schema = readSchema();

      // Word-boundary matching, so `roles` cannot be satisfied by the `roles`
      // inside `household_roles`.
      for (const identifier of [
        table(schema, 'HouseholdRole'),
        table(schema, 'HouseholdMember'),
        table(schema, 'Role'),
        column(schema, 'HouseholdRole', 'householdMemberId'),
        column(schema, 'HouseholdRole', 'roleId'),
        column(schema, 'HouseholdMember', 'householdId'),
      ]) {
        expect(text).toMatch(new RegExp(`\\b${identifier}\\b`));
      }
    });

    it('locks the household_roles rows rather than merely reading them', async () => {
      // Necessary but NOT sufficient: this statement pins the rows that are
      // owners at snapshot time, and `lockHouseholdForRoleTransition` is what
      // excludes a concurrent transition (#239).
      await expect(captureLockSql()).resolves.toMatch(/FOR UPDATE OF hr/);
    });

    describe('household role-transition lock', () => {
      const captureTransitionLockSql = async (): Promise<string> => {
        db.householdMember.findFirst.mockResolvedValue(resolves(makeOwner()));
        db.excludedGame.deleteMany.mockResolvedValue({ count: 0 } as never);
        db.gameShare.findMany.mockResolvedValue([] as never);
        db.householdRole.deleteMany.mockResolvedValue({ count: 1 } as never);
        db.householdMember.delete.mockResolvedValue(resolves(makeOwner() as never));
        stubRawQueries({ owners: ['member-1', 'member-2'] });

        await service.removeMember('hh-1', 'member-1');

        const query = db.$queryRaw.mock.calls.map((call: unknown[]) => call[0]).find(isRoleTransitionLockSql);
        expect(query).toBeDefined();

        return rawQueryText(query);
      };

      it('references only identifiers the Prisma models actually map to', async () => {
        const text = await captureTransitionLockSql();
        const schema = readSchema();

        for (const identifier of [
          table(schema, 'Household'),
          column(schema, 'Household', 'deletedAt'),
          column(schema, 'Household', 'id'),
        ]) {
          expect(text).toMatch(new RegExp(`\\b${identifier}\\b`));
        }
      });

      it('takes the mode that excludes another transition without blocking admissions', async () => {
        // FOR NO KEY UPDATE conflicts with itself and with the soft-delete's
        // non-key UPDATE, while leaving the FOR KEY SHARE that a member insert
        // takes through its FK unblocked. FOR UPDATE would block those too, for
        // no invariant; FOR SHARE would not exclude a second transition at all.
        const text = await captureTransitionLockSql();

        expect(text).toMatch(/FOR NO KEY UPDATE/);
        expect(text).not.toMatch(/FOR UPDATE OF/);
      });

      it('re-checks liveness under the lock, like the admission guard (#386)', async () => {
        // The callers' existence probe runs before the transaction and locks
        // nothing, so a soft-delete can commit in between. The predicate still
        // lets the mutex serialize against a delete in flight: the statement
        // blocks on the row, then re-evaluates its WHERE against the committed
        // version (EvalPlanQual), matches nothing, and the caller 404s.
        await expect(captureTransitionLockSql()).resolves.toMatch(/deleted_at IS NULL/);
      });
    });

    describe('household share lock', () => {
      const captureHouseholdLockSql = async (): Promise<string> => {
        db.householdMember.findUnique.mockResolvedValue(null);
        db.role.findUnique.mockResolvedValue({ id: 'role-member' } as never);
        db.householdMember.create.mockResolvedValue(resolves(makeMember() as never));

        await service.addMemberWithin(db as unknown as Prisma.TransactionClient, {
          householdId: 'hh-1',
          userId: 'user-2',
          origin: HouseholdMembershipOrigin.InviteAccepted,
          addedById: 'user-inviter',
        });

        const query = db.$queryRaw.mock.calls.map((call: unknown[]) => call[0]).find(isHouseholdShareLockSql);
        expect(query).toBeDefined();

        return rawQueryText(query);
      };

      it('references only identifiers the Prisma models actually map to', async () => {
        const text = await captureHouseholdLockSql();
        const schema = readSchema();

        for (const identifier of [
          table(schema, 'Household'),
          column(schema, 'Household', 'deletedAt'),
          column(schema, 'Household', 'id'),
        ]) {
          expect(text).toMatch(new RegExp(`\\b${identifier}\\b`));
        }
      });

      it('excludes soft-deleted households and locks the row rather than merely reading it', async () => {
        // FOR KEY SHARE — which the FK insert already takes implicitly — does
        // NOT block the non-key UPDATE that soft-deletes. FOR SHARE does, and
        // that gap is the whole race this statement closes.
        const text = await captureHouseholdLockSql();

        expect(text).toMatch(/deleted_at IS NULL/);
        expect(text).toMatch(/FOR SHARE/);
        expect(text).not.toMatch(/FOR KEY SHARE/);
      });
    });
  });
});
