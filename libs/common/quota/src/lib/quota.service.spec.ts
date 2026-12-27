import type { HouseholdMember, Quota } from '@bge/database';
import { Action, Prisma, QuotaPeriod, QuotaScope, ResourceType } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import { DefaultPaginationQueryDto } from '@bge/shared';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createTestingModuleWithDb,
  MOCK_RESOURCE_CONDITION,
  rawQueryText,
  unwrapTransaction,
} from '@bge/testing';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { QuotaEvents } from './constants/quota-events.constant';
import { ListQuotasQueryDto } from './dto/list-quotas.query.dto';
import { QuotaExceededException } from './exceptions/quota-exceeded.exception';
import type {
  EnforceableTotalQuotaResource,
  QuotaResourceDefinition,
  QuotaUsageProvider,
  RollingQuotaResource,
  RollingUsageProvider,
} from './interfaces';
import { QuotaService } from './quota.service';
import { QuotaResourceRegistry } from './registry/quota-resource.registry';

type RegistryStub = {
  has: jest.MockedFunction<(resource: string) => boolean>;
  require: jest.MockedFunction<QuotaResourceRegistry['require']>;
  requireEnforceable: jest.MockedFunction<QuotaResourceRegistry['requireEnforceable']>;
};

const USER_ID = 'user_1';
const HOUSEHOLD_ID = 'hh_1';
const MEMBER_ID = 'hm_1';
const ACTOR_ID = 'admin_1';

/**
 * Minimal quota row factory — only the fields the resolver reads.
 */
function makeQuota(overrides: Partial<Quota> & Pick<Quota, 'scope' | 'scopeId' | 'limit'>): Quota {
  return {
    id: 'q_1',
    householdId: null,
    resource: 'storage_bytes',
    softOverage: false,
    enforced: true,
    period: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as Quota;
}

/** A total measured in `applicableScopes`, as the registry hands it over. */
function totalResource(applicableScopes: QuotaScope[], usage: QuotaUsageProvider): EnforceableTotalQuotaResource {
  return { key: 'storage_bytes', kind: 'Total', unit: 'Bytes', defaultPeriod: null, applicableScopes, usage };
}

/** The order both quota lists are read in. */
const LIST_ORDER = [{ scope: 'asc' }, { resource: 'asc' }, { scopeId: 'asc' }];

const REPEATABLE_READ = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead };

/** A page query as the validation pipe hands it over: a class instance, so `skip` and `pageSize` resolve. */
function pageOf<T extends DefaultPaginationQueryDto>(Query: new () => T, values: Partial<T> = {}): T {
  return Object.assign(new Query(), values);
}

describe('QuotaService', () => {
  let service: QuotaService;
  let db: MockDatabaseService;
  let registry: RegistryStub;
  let emitter: { emit: jest.Mock };
  let ability: MockAbilityService;
  let compose: jest.SpyInstance;

  beforeEach(async () => {
    registry = { has: jest.fn(), require: jest.fn(), requireEnforceable: jest.fn() };
    emitter = { emit: jest.fn() };
    ability = createMockAbilityService();

    const { module, db: mockDb } = await createTestingModuleWithDb({
      providers: [
        QuotaService,
        // The REAL composer, over the mocked ability service, so the where
        // clauses asserted below are the merge the reads actually run.
        ScopeComposer,
        { provide: QuotaResourceRegistry, useValue: registry },
        { provide: EventEmitter2, useValue: emitter },
        { provide: AbilityService, useValue: ability },
      ],
    });
    service = module.get(QuotaService);
    db = mockDb;
    compose = jest.spyOn(module.get(ScopeComposer), 'compose');
  });

  afterEach(() => jest.clearAllMocks());

  /**
   * Wires a single-scope definition + a per-scope usage map.
   */
  function defineResource(scopes: QuotaScope[], usageByScope: Partial<Record<QuotaScope, bigint>>): void {
    const usage: QuotaUsageProvider = async (scope) => usageByScope[scope] ?? 0n;
    registry.requireEnforceable.mockReturnValue(totalResource(scopes, usage));
  }

  describe('check', () => {
    it('allows with null limit when no quota row applies', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 0n });
      db.quota.findMany.mockResolvedValue([]);

      const result = await service.check('storage_bytes', 1n, { userId: USER_ID });

      expect(result).toMatchObject({ allowed: true, scope: null, limit: null, constraints: [] });
    });

    // A caller already holding an interactive transaction passes it, so the
    // check reads on that connection instead of taking a second one from the
    // pool while the first is held (#1251).
    it('reads limits and usage through the executor it is given (#1251)', async () => {
      const usage = jest.fn<Promise<bigint>, Parameters<QuotaUsageProvider>>(async () => 1n);
      registry.requireEnforceable.mockReturnValue(totalResource([QuotaScope.User], usage));
      const tx = { quota: { findMany: jest.fn() } } as unknown as Prisma.TransactionClient;
      (tx.quota.findMany as jest.Mock).mockResolvedValue([
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 10n }),
      ]);

      const result = await service.check('storage_bytes', 1n, { userId: USER_ID }, tx);

      expect(result.allowed).toBe(true);
      expect(tx.quota.findMany).toHaveBeenCalledTimes(1);
      expect(db.quota.findMany).not.toHaveBeenCalled();
      expect(usage).toHaveBeenCalledWith(QuotaScope.User, USER_ID, tx);
    });

    it('rejects a negative amount', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 0n });
      await expect(service.check('storage_bytes', -1n, { userId: USER_ID })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('hard-blocks when enforced, over limit, and not soft', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 5n });
      db.quota.findMany.mockResolvedValue([makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 5n })]);

      const result = await service.check('storage_bytes', 1n, { userId: USER_ID });

      expect(result.allowed).toBe(false);
      expect(result).toMatchObject({ scope: QuotaScope.User, limit: 5n, currentUsage: 5n });
      // A total has no period, so nothing in it stops counting with time.
      expect(result).toMatchObject({ period: null, nextPlaceAt: null });
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('allows but emits a warning on soft overage (warn-every)', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 5n });
      db.quota.findMany.mockResolvedValue([
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 5n, softOverage: true }),
      ]);

      const result = await service.check('storage_bytes', 1n, { userId: USER_ID });

      expect(result.allowed).toBe(true);
      const event = {
        scope: QuotaScope.User,
        scopeId: USER_ID,
        resource: 'storage_bytes',
        currentUsage: '5',
        attemptedAmount: '1',
        limit: '5',
      };
      // The read path emits eagerly (nothing to roll back) and still returns it.
      expect(emitter.emit).toHaveBeenCalledWith(QuotaEvents.SoftOverage, event);
      expect(result.softOverages).toEqual([event]);
    });

    it('treats a disabled (enforced: false) row as unlimited even when over', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 100n });
      db.quota.findMany.mockResolvedValue([
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 1n, enforced: false }),
      ]);

      const result = await service.check('storage_bytes', 1n, { userId: USER_ID });

      expect(result).toMatchObject({ allowed: true, limit: null, constraints: [] });
    });

    it('lets an instance row override the type-level default within a scope', async () => {
      defineResource([QuotaScope.Household], { [QuotaScope.Household]: 2n });
      db.quota.findMany.mockResolvedValue([
        makeQuota({ scope: QuotaScope.Household, scopeId: '*', limit: 100n }), // generous default
        makeQuota({ scope: QuotaScope.Household, scopeId: HOUSEHOLD_ID, limit: 2n }), // strict override
      ]);

      const result = await service.check('storage_bytes', 1n, { userId: USER_ID, householdId: HOUSEHOLD_ID });

      // 2 (usage) + 1 > 2 → the instance override binds, not the default 100.
      expect(result.allowed).toBe(false);
      expect(result).toMatchObject({ scope: QuotaScope.Household, limit: 2n });
    });

    it('evaluates scopes independently with per-scope usage; the tightest hard constraint binds', async () => {
      defineResource([QuotaScope.Server, QuotaScope.User], {
        [QuotaScope.Server]: 10n, // well under the server ceiling
        [QuotaScope.User]: 5n, // at the user ceiling
      });
      db.quota.findMany.mockResolvedValue([
        makeQuota({ scope: QuotaScope.Server, scopeId: '*', limit: 1000n }),
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 5n }),
      ]);

      const result = await service.check('storage_bytes', 1n, { userId: USER_ID });

      expect(result.allowed).toBe(false);
      expect(result).toMatchObject({ scope: QuotaScope.User, limit: 5n, currentUsage: 5n });
      expect(result.constraints).toHaveLength(2);
    });

    it('throws when checking a registered-but-pending resource', async () => {
      registry.requireEnforceable.mockImplementation(() => {
        throw new Error('not yet enforceable');
      });

      await expect(service.check('storage_bytes', 1n, { userId: USER_ID })).rejects.toThrow('not yet enforceable');
    });

    it('applies a User-scope type-level default to any user (the * fallback)', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 5n });
      db.quota.findMany.mockResolvedValue([
        makeQuota({ scope: QuotaScope.User, scopeId: '*', limit: 5n }), // default only, no instance row
      ]);

      const result = await service.check('storage_bytes', 1n, { userId: USER_ID });

      expect(result.allowed).toBe(false);
      expect(result).toMatchObject({ scope: QuotaScope.User, limit: 5n });
    });
  });

  describe('consume', () => {
    function makeTx() {
      return {
        quota: { findMany: jest.fn() },
        $executeRaw: jest.fn().mockResolvedValue(1),
      } as unknown as Prisma.TransactionClient;
    }

    it('allows a write that fits, locking the applicable scope and measuring under the tx', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 5n });
      const tx = makeTx();
      (tx.quota.findMany as jest.Mock).mockResolvedValue([
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 10n }),
      ]);

      const result = await service.consume('storage_bytes', 1n, { userId: USER_ID }, tx);

      expect(result.allowed).toBe(true);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it('hard-blocks under the lock when the re-measured usage is over', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 5n });
      const tx = makeTx();
      (tx.quota.findMany as jest.Mock).mockResolvedValue([
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 5n }),
      ]);

      const result = await service.consume('storage_bytes', 1n, { userId: USER_ID }, tx);
      expect(result).toMatchObject({ allowed: false, scope: QuotaScope.User, limit: 5n, currentUsage: 5n });
    });

    it('locks every applicable scope in ascending key order (deadlock-free)', async () => {
      defineResource([QuotaScope.Server, QuotaScope.User], { [QuotaScope.Server]: 1n, [QuotaScope.User]: 1n });
      const tx = makeTx();
      (tx.quota.findMany as jest.Mock).mockResolvedValue([
        makeQuota({ scope: QuotaScope.Server, scopeId: '*', limit: 1000n }),
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 1000n }),
      ]);

      await service.consume('storage_bytes', 1n, { userId: USER_ID }, tx);

      expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
      const keys = (tx.$executeRaw as jest.Mock).mock.calls.map((call) => call[1] as bigint);
      expect(keys).toEqual([...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    });

    it('passes the transaction executor to the usage provider (atomic re-measure)', async () => {
      const usage = jest.fn<Promise<bigint>, Parameters<QuotaUsageProvider>>(async () => 0n);
      registry.requireEnforceable.mockReturnValue(totalResource([QuotaScope.User], usage));
      const tx = makeTx();
      (tx.quota.findMany as jest.Mock).mockResolvedValue([
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 10n }),
      ]);

      await service.consume('storage_bytes', 1n, { userId: USER_ID }, tx);
      expect(usage).toHaveBeenCalledWith(QuotaScope.User, USER_ID, tx);
    });

    it('takes no lock and allows when no enforced row applies', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 0n });
      const tx = makeTx();
      (tx.quota.findMany as jest.Mock).mockResolvedValue([]);

      const result = await service.consume('storage_bytes', 1n, { userId: USER_ID }, tx);
      expect(result).toMatchObject({ allowed: true, scope: null });
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it('takes no lock when the resource has no applicable target in context', async () => {
      defineResource([QuotaScope.Household], { [QuotaScope.Household]: 0n });
      const tx = makeTx();

      const result = await service.consume('storage_bytes', 1n, { userId: USER_ID }, tx); // no householdId
      expect(result.allowed).toBe(true);
      expect(tx.quota.findMany).not.toHaveBeenCalled();
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it('charges only the household when the context names no user', async () => {
      defineResource([QuotaScope.User, QuotaScope.Household], {
        [QuotaScope.User]: 9n,
        [QuotaScope.Household]: 1n,
      });
      const tx = makeTx();
      (tx.quota.findMany as jest.Mock).mockResolvedValue([
        makeQuota({ scope: QuotaScope.User, scopeId: '*', limit: 5n }),
        makeQuota({ scope: QuotaScope.Household, scopeId: 'hh_1', limit: 5n }),
      ]);

      const result = await service.consume('storage_bytes', 1n, { householdId: 'hh_1' }, tx);

      expect(result.allowed).toBe(true);
      expect(result.constraints).toEqual([expect.objectContaining({ scope: QuotaScope.Household, scopeId: 'hh_1' })]);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it('rejects a negative amount before touching the tx', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 0n });
      const tx = makeTx();
      await expect(service.consume('storage_bytes', -1n, { userId: USER_ID }, tx)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });

    it('does NOT emit soft-overage inside the tx; returns it on the result for post-commit emission', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 5n });
      const tx = makeTx();
      (tx.quota.findMany as jest.Mock).mockResolvedValue([
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 5n, softOverage: true }),
      ]);

      const result = await service.consume('storage_bytes', 1n, { userId: USER_ID }, tx);

      expect(result.allowed).toBe(true);
      // Emitting here would fire for a write the caller's tx may still roll back.
      expect(emitter.emit).not.toHaveBeenCalled();
      expect(result.softOverages).toEqual([
        {
          scope: QuotaScope.User,
          scopeId: USER_ID,
          resource: 'storage_bytes',
          currentUsage: '5',
          attemptedAmount: '1',
          limit: '5',
        },
      ]);
    });
  });

  /**
   * #1934. A rolling quota counts what was made over its own period, and its
   * refusal says when enough of that will have stopped counting to try again.
   */
  describe('a rolling quota', () => {
    const NOW = new Date('2026-12-25T12:00:00Z');
    const HOUR_MS = 60 * 60 * 1000;
    const DAY_MS = 24 * HOUR_MS;
    const before = (ms: number) => new Date(NOW.getTime() - ms);
    const after = (ms: number) => new Date(NOW.getTime() + ms);

    let usage: jest.Mocked<RollingUsageProvider>;

    beforeEach(() => {
      jest.useFakeTimers({ now: NOW });
      usage = { count: jest.fn().mockResolvedValue(0n), countedAt: jest.fn().mockResolvedValue(null) };
      registry.requireEnforceable.mockReturnValue({
        key: 'household_invite_count',
        kind: 'Rolling',
        unit: 'Count',
        defaultPeriod: QuotaPeriod.Day,
        applicableScopes: [QuotaScope.User, QuotaScope.Household],
        usage,
      } satisfies RollingQuotaResource);
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    const userQuota = (overrides: Partial<Quota> = {}) =>
      makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 5n, period: QuotaPeriod.Day, ...overrides });

    const householdQuota = (overrides: Partial<Quota> = {}) =>
      makeQuota({
        scope: QuotaScope.Household,
        scopeId: HOUSEHOLD_ID,
        limit: 5n,
        period: QuotaPeriod.Week,
        ...overrides,
      });

    const check = (amount = 1n) =>
      service.check('household_invite_count', amount, { userId: USER_ID, householdId: HOUSEHOLD_ID });

    it.each([
      [QuotaPeriod.Day, DAY_MS],
      [QuotaPeriod.Week, 7 * DAY_MS],
      [QuotaPeriod.ThirtyDays, 30 * DAY_MS],
    ])('counts back over the period it is set to: %s', async (period, length) => {
      db.quota.findMany.mockResolvedValue([userQuota({ period })]);

      const { constraints } = await check();

      expect(usage.count).toHaveBeenCalledWith(QuotaScope.User, USER_ID, before(length), db);
      expect(constraints).toEqual([expect.objectContaining({ period })]);
    });

    it("counts over the resource's default when its row has no period", async () => {
      db.quota.findMany.mockResolvedValue([userQuota({ period: null })]);

      const { constraints } = await check();

      expect(usage.count).toHaveBeenCalledWith(QuotaScope.User, USER_ID, before(DAY_MS), db);
      expect(constraints).toEqual([expect.objectContaining({ period: QuotaPeriod.Day })]);
    });

    it('counts each quota over its own period when two apply', async () => {
      db.quota.findMany.mockResolvedValue([userQuota(), householdQuota()]);

      await check();

      expect(usage.count).toHaveBeenCalledWith(QuotaScope.User, USER_ID, before(DAY_MS), db);
      expect(usage.count).toHaveBeenCalledWith(QuotaScope.Household, HOUSEHOLD_ID, before(7 * DAY_MS), db);
    });

    it('looks for no free place while the check passes', async () => {
      usage.count.mockResolvedValue(4n);
      db.quota.findMany.mockResolvedValue([userQuota()]);

      await expect(check()).resolves.toMatchObject({ allowed: true });
      expect(usage.countedAt).not.toHaveBeenCalled();
    });

    // Enough of the oldest must stop counting for the amount to fit: one when
    // the quota is just full, and more when its limit was lowered under what
    // is already counted.
    it.each([
      ['full by one', { used: 5n, limit: 5n, amount: 1n, position: 1 }],
      ['past a lowered limit', { used: 7n, limit: 5n, amount: 1n, position: 3 }],
      ['short of room for all of a larger amount', { used: 4n, limit: 5n, amount: 3n, position: 2 }],
    ])('says when a place comes free for one that is %s', async (_name, { used, limit, amount, position }) => {
      usage.count.mockResolvedValue(used);
      usage.countedAt.mockResolvedValue(before(20 * HOUR_MS));
      db.quota.findMany.mockResolvedValue([userQuota({ limit })]);

      const result = await check(amount);

      expect(usage.countedAt).toHaveBeenCalledTimes(1);
      expect(usage.countedAt).toHaveBeenCalledWith(QuotaScope.User, USER_ID, before(DAY_MS), position, db);
      expect(result).toMatchObject({ allowed: false, period: QuotaPeriod.Day, nextPlaceAt: after(4 * HOUR_MS) });
    });

    it.each([
      ['a limit of zero', 0n, 1n],
      ['an amount larger than the whole limit', 3n, 5n],
    ])('names no time for %s, since waiting never helps', async (_name, limit, amount) => {
      usage.count.mockResolvedValue(0n);
      db.quota.findMany.mockResolvedValue([userQuota({ limit })]);

      await expect(check(amount)).resolves.toMatchObject({
        allowed: false,
        period: QuotaPeriod.Day,
        nextPlaceAt: null,
      });
      expect(usage.countedAt).not.toHaveBeenCalled();
    });

    // At the earlier of the two the other quota would still refuse.
    it('names the later time when two quotas refuse, whichever of them binds', async () => {
      usage.count.mockImplementation(async (scope) => (scope === QuotaScope.User ? 6n : 5n));
      usage.countedAt.mockImplementation(async (scope) =>
        scope === QuotaScope.User ? before(20 * HOUR_MS) : before(2 * DAY_MS),
      );
      db.quota.findMany.mockResolvedValue([userQuota(), householdQuota()]);

      await expect(check()).resolves.toMatchObject({
        allowed: false,
        scope: QuotaScope.User,
        period: QuotaPeriod.Day,
        nextPlaceAt: after(5 * DAY_MS),
      });
    });

    it('names no time when one of two refusing quotas never can make room', async () => {
      usage.count.mockResolvedValue(5n);
      usage.countedAt.mockResolvedValue(before(HOUR_MS));
      db.quota.findMany.mockResolvedValue([userQuota(), householdQuota({ limit: 0n })]);

      await expect(check()).resolves.toMatchObject({ allowed: false, nextPlaceAt: null });
    });

    it('leaves a soft quota that is also over out of the time', async () => {
      usage.count.mockResolvedValue(5n);
      usage.countedAt.mockResolvedValue(before(20 * HOUR_MS));
      db.quota.findMany.mockResolvedValue([userQuota(), householdQuota({ softOverage: true })]);

      await expect(check()).resolves.toMatchObject({ allowed: false, nextPlaceAt: after(4 * HOUR_MS) });
      expect(usage.countedAt).toHaveBeenCalledTimes(1);
    });

    it('names no time when the row it looked for stopped counting between the two reads', async () => {
      usage.count.mockResolvedValue(5n);
      usage.countedAt.mockResolvedValue(null);
      db.quota.findMany.mockResolvedValue([userQuota()]);

      await expect(check()).resolves.toMatchObject({ allowed: false, nextPlaceAt: null });
    });
  });

  // The call a write path makes: it takes the place, or refuses with the 402
  // the caller would otherwise build itself (#739).
  describe('take', () => {
    const txWith = (row: Partial<Quota> = {}) =>
      ({
        quota: {
          findMany: jest
            .fn()
            .mockResolvedValue([makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 5n, ...row })]),
        },
        $executeRaw: jest.fn().mockResolvedValue(1),
      }) as unknown as Prisma.TransactionClient;

    it('takes the place under the lock, and answers with no warnings when no soft quota was crossed', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 4n });
      const tx = txWith();

      await expect(service.take('storage_bytes', 1n, { userId: USER_ID }, tx)).resolves.toEqual([]);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    });

    it('answers with the soft quotas it crossed, and emits nothing itself', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 5n });

      await expect(
        service.take('storage_bytes', 1n, { userId: USER_ID }, txWith({ softOverage: true })),
      ).resolves.toEqual([
        {
          scope: QuotaScope.User,
          scopeId: USER_ID,
          resource: 'storage_bytes',
          currentUsage: '5',
          attemptedAmount: '1',
          limit: '5',
        },
      ]);
      expect(emitter.emit).not.toHaveBeenCalled();
    });

    it('refuses past a hard quota with 402, naming the quota that refused it', async () => {
      defineResource([QuotaScope.User], { [QuotaScope.User]: 4n });

      const error = await service.take('storage_bytes', 2n, { userId: USER_ID }, txWith()).then(
        () => undefined,
        (reason: unknown) => reason,
      );

      expect(error).toBeInstanceOf(QuotaExceededException);
      expect((error as QuotaExceededException).getResponse()).toEqual({
        statusCode: 402,
        error: 'Payment Required',
        message: t('errors.quota.exceeded.storage_bytes'),
        code: 'QUOTA_EXCEEDED',
        resource: 'storage_bytes',
        scope: QuotaScope.User,
        limit: '5',
        currentUsage: '4',
        attemptedAmount: '2',
      });
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('emitSoftOverages', () => {
    const event = {
      scope: QuotaScope.User,
      scopeId: USER_ID,
      resource: 'storage_bytes',
      currentUsage: '5',
      attemptedAmount: '1',
      limit: '5',
    } as const;

    it('emits each collected event (the post-commit hand-off for consume callers)', () => {
      service.emitSoftOverages([event]);
      expect(emitter.emit).toHaveBeenCalledWith(QuotaEvents.SoftOverage, event);
    });

    it('is a no-op for an empty list', () => {
      service.emitSoftOverages([]);
      expect(emitter.emit).not.toHaveBeenCalled();
    });
  });

  describe('setQuota', () => {
    beforeEach(() => {
      ability.getActingUserId.mockReturnValue(ACTOR_ID);
      registry.has.mockReturnValue(true);
      db.$transaction.mockImplementation((c) => c(db));
      db.quota.count.mockResolvedValue(1); // authorized by default
      db.$queryRaw.mockResolvedValue([{ id: HOUSEHOLD_ID }] as never); // the household share lock finds it live
      db.user.findUnique.mockResolvedValue({ id: USER_ID } as never);

      registry.require.mockReturnValue({
        key: 'storage_bytes',
        kind: 'Total',
        unit: 'Bytes',
        defaultPeriod: null,
        applicableScopes: [QuotaScope.Server, QuotaScope.Household, QuotaScope.HouseholdMember, QuotaScope.User],
      } satisfies QuotaResourceDefinition);
    });

    it('upserts a type-level default by the sentinel scopeId and emits quota.updated', async () => {
      db.quota.upsert.mockResolvedValue(
        makeQuota({ scope: QuotaScope.Household, scopeId: '*', resource: 'household_member_count', limit: 8n }),
      );

      const view = await service.setQuota(QuotaScope.Household, null, 'household_member_count', { limit: '8' });

      expect(ability.getActingUserId).toHaveBeenCalled();
      expect(db.quota.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            scope_scopeId_resource: { scope: QuotaScope.Household, scopeId: '*', resource: 'household_member_count' },
          },
          create: expect.objectContaining({
            scopeId: '*',
            limit: 8n,
            householdId: null,
            createdById: ACTOR_ID,
            updatedById: ACTOR_ID,
          }),
          update: expect.objectContaining({ updatedById: ACTOR_ID }),
        }),
      );
      expect(view).toMatchObject({ scopeId: null, limit: '8' });
      expect(emitter.emit).toHaveBeenCalledWith(
        QuotaEvents.Updated,
        expect.objectContaining({ scope: QuotaScope.Household, scopeId: null, limit: '8' }),
      );
    });

    it('authorizes the written row against the manage ability before committing', async () => {
      db.quota.upsert.mockResolvedValue(makeQuota({ scope: QuotaScope.Server, scopeId: '*', limit: 1n }));

      await service.setQuota(QuotaScope.Server, null, 'storage_bytes', { limit: '1' });

      expect(ability.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Quota, Action.manage);
      expect(db.quota.count).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ AND: [MOCK_RESOURCE_CONDITION] }) }),
      );
    });

    it('denormalizes householdId for a HouseholdMember instance', async () => {
      db.householdMember.findUnique.mockResolvedValue({ householdId: HOUSEHOLD_ID } as HouseholdMember);
      db.quota.upsert.mockResolvedValue(
        makeQuota({
          scope: QuotaScope.HouseholdMember,
          scopeId: MEMBER_ID,
          householdId: HOUSEHOLD_ID,
          resource: 'storage_bytes',
          limit: 1024n,
        }),
      );

      await service.setQuota(QuotaScope.HouseholdMember, MEMBER_ID, 'storage_bytes', { limit: '1024' });

      expect(db.householdMember.findUnique).toHaveBeenCalledWith({
        where: { id: MEMBER_ID, household: { deletedAt: null } },
        select: { householdId: true },
      });
      expect(db.quota.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ householdId: HOUSEHOLD_ID }) }),
      );
    });

    it('rolls back and forbids when the caller cannot manage the target row', async () => {
      db.quota.upsert.mockResolvedValue(makeQuota({ scope: QuotaScope.Server, scopeId: '*', limit: 1n }));
      db.quota.count.mockResolvedValue(0); // accessibleBy(manage) matches nothing

      await expect(service.setQuota(QuotaScope.Server, null, 'storage_bytes', { limit: '1' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    // Every answer past this point says something about the target: whether the
    // user exists (#1919), or has a quota of their own.
    it.each([
      ['no quota yet, and no limit', null, {}],
      ['no quota yet, and a limit', null, { limit: '1' }],
      ['a quota already', { id: 'q_1', limit: 5n }, {}],
    ])('forbids a caller who may not manage a target with %s, before it looks the user up', async (_n, row, dto) => {
      db.quota.findUnique.mockResolvedValue(row as Quota | null);
      ability.currentActorCan.mockReturnValue(false);

      const refusal = service.setQuota(QuotaScope.User, USER_ID, 'storage_bytes', dto);

      await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
      await expect(refusal).rejects.toThrow(/forbidden_manage/);
      expect(db.user.findUnique).not.toHaveBeenCalled();
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('asks about the quota as it would be saved, by id when there is one', async () => {
      db.householdMember.findUnique.mockResolvedValue({ householdId: HOUSEHOLD_ID } as HouseholdMember);
      db.quota.findUnique.mockResolvedValue({ id: 'q_1', limit: 5n } as Quota);
      db.quota.upsert.mockResolvedValue(
        makeQuota({ scope: QuotaScope.HouseholdMember, scopeId: MEMBER_ID, householdId: HOUSEHOLD_ID, limit: 9n }),
      );

      await service.setQuota(QuotaScope.HouseholdMember, MEMBER_ID, 'storage_bytes', { limit: '9' });

      expect(ability.currentActorCan).toHaveBeenCalledWith(
        Action.manage,
        ResourceType.Quota,
        expect.objectContaining({
          id: 'q_1',
          scope: QuotaScope.HouseholdMember,
          scopeId: MEMBER_ID,
          resource: 'storage_bytes',
          householdId: HOUSEHOLD_ID,
          limit: 9n,
        }),
      );
    });

    it('forbids when the caller has no manage ability (empty conditions)', async () => {
      db.quota.upsert.mockResolvedValue(makeQuota({ scope: QuotaScope.Server, scopeId: '*', limit: 1n }));
      ability.getCurrentResourceConditions.mockImplementation(() => {
        throw new ForbiddenException("You don't have permission to access this resource.");
      });

      await expect(service.setQuota(QuotaScope.Server, null, 'storage_bytes', { limit: '1' })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
    });

    // The column is a Postgres bigint; a larger limit would fail at the
    // database as a server error instead of a coded 400 (#1920).
    it.each(['9223372036854775808', '1'.repeat(40)])(
      'refuses a limit of %s, past the bigint maximum, with a coded 400 and writes nothing (#1920)',
      async (limit) => {
        const refusal = await service.setQuota(QuotaScope.Server, null, 'storage_bytes', { limit }).catch((e) => e);

        expect(refusal).toBeInstanceOf(CodedHttpException);
        expect(refusal.getStatus()).toBe(400);
        expect(refusal.getResponse()).toEqual({
          statusCode: 400,
          error: 'Bad Request',
          message: t('errors.quota.limit_too_large', { max: '9223372036854775807' }),
          code: 'QUOTA_LIMIT_TOO_LARGE',
          max: '9223372036854775807',
        });
        expect(db.quota.upsert).not.toHaveBeenCalled();
        expect(db.quota.update).not.toHaveBeenCalled();
      },
    );

    it('saves the bigint maximum exactly and reads it back as the same string (#1920)', async () => {
      db.quota.upsert.mockResolvedValue(
        makeQuota({ scope: QuotaScope.Server, scopeId: '*', limit: 9223372036854775807n }),
      );

      const view = await service.setQuota(QuotaScope.Server, null, 'storage_bytes', { limit: '9223372036854775807' });

      expect(db.quota.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ create: expect.objectContaining({ limit: 9223372036854775807n }) }),
      );
      expect(view.limit).toBe('9223372036854775807');
    });

    /** A rolling quota's period, set through the same route as its limit (#1934). */
    describe('the period', () => {
      const INVITES = 'household_invite_count';

      const invitesQuota = (overrides: Partial<Quota> = {}) =>
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, resource: INVITES, limit: 5n, ...overrides });

      const measuredAsRolling = () =>
        registry.require.mockReturnValue({
          key: INVITES,
          kind: 'Rolling',
          unit: 'Count',
          defaultPeriod: QuotaPeriod.Day,
          applicableScopes: [QuotaScope.User, QuotaScope.Household],
          usage: { count: jest.fn(), countedAt: jest.fn() },
        } satisfies RollingQuotaResource);

      it('stores and answers the one it is given', async () => {
        measuredAsRolling();
        db.quota.upsert.mockResolvedValue(invitesQuota({ period: QuotaPeriod.Week }));

        const view = await service.setQuota(QuotaScope.User, USER_ID, INVITES, {
          limit: '5',
          period: QuotaPeriod.Week,
        });

        expect(db.quota.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            create: expect.objectContaining({ period: QuotaPeriod.Week }),
            update: expect.objectContaining({ period: QuotaPeriod.Week }),
          }),
        );
        expect(view.period).toBe(QuotaPeriod.Week);
        expect(emitter.emit).toHaveBeenCalledWith(
          QuotaEvents.Updated,
          expect.objectContaining({ period: QuotaPeriod.Week }),
        );
      });

      it("creates one with the resource's default, and leaves a stored one alone, when it is left out", async () => {
        measuredAsRolling();
        db.quota.upsert.mockResolvedValue(invitesQuota({ period: QuotaPeriod.Day }));

        await service.setQuota(QuotaScope.User, USER_ID, INVITES, { limit: '5' });

        const [{ create, update }] = db.quota.upsert.mock.calls[0] as [Prisma.QuotaUpsertArgs];
        expect(create).toMatchObject({ period: QuotaPeriod.Day });
        expect(update).not.toHaveProperty('period');
      });

      it('changes only the period when that is all it is given', async () => {
        measuredAsRolling();
        db.quota.findUnique.mockResolvedValue(invitesQuota());
        db.quota.update.mockResolvedValue(invitesQuota({ period: QuotaPeriod.ThirtyDays }));

        await service.setQuota(QuotaScope.User, USER_ID, INVITES, { period: QuotaPeriod.ThirtyDays });

        const [{ data }] = db.quota.update.mock.calls[0] as [Prisma.QuotaUpdateArgs];
        expect(data).toMatchObject({ period: QuotaPeriod.ThirtyDays });
        expect(data).not.toHaveProperty('limit');
      });

      it('creates a total with none', async () => {
        db.quota.upsert.mockResolvedValue(makeQuota({ scope: QuotaScope.Server, scopeId: '*', limit: 1n }));

        const view = await service.setQuota(QuotaScope.Server, null, 'storage_bytes', { limit: '1' });

        expect(db.quota.upsert).toHaveBeenCalledWith(
          expect.objectContaining({ create: expect.objectContaining({ period: null }) }),
        );
        expect(view.period).toBeNull();
      });

      it('refuses one on a total with a coded 400, and writes nothing', async () => {
        const refusal = await service
          .setQuota(QuotaScope.Server, null, 'storage_bytes', { limit: '1', period: QuotaPeriod.Week })
          .catch((e) => e);

        expect(refusal).toBeInstanceOf(CodedHttpException);
        expect(refusal.getResponse()).toEqual({
          statusCode: 400,
          error: 'Bad Request',
          message: t('errors.quota.period_not_applicable'),
          code: 'QUOTA_PERIOD_NOT_APPLICABLE',
          resource: 'storage_bytes',
        });
        expect(db.$transaction).not.toHaveBeenCalled();
      });

      // The API never writes one, but a row can be written outside it, and
      // enforcement then counts over the default.
      it('answers with the default for a rolling quota stored without one, as it is enforced', async () => {
        measuredAsRolling();
        db.quota.findUnique.mockResolvedValue(invitesQuota({ period: null }));
        db.quota.update.mockResolvedValue(invitesQuota({ period: null }));

        const view = await service.setQuota(QuotaScope.User, USER_ID, INVITES, { enforced: true });

        expect(view.period).toBe(QuotaPeriod.Day);
        expect(emitter.emit).toHaveBeenCalledWith(
          QuotaEvents.Updated,
          expect.objectContaining({ period: QuotaPeriod.Day }),
        );
      });
    });

    it('rejects an unknown resource', async () => {
      registry.has.mockReturnValue(false);
      await expect(service.setQuota(QuotaScope.User, USER_ID, 'storage_bytes', { limit: '1' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects a Server-scope quota that carries an instance target', async () => {
      await expect(service.setQuota(QuotaScope.Server, 'nope', 'storage_bytes', { limit: '1' })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('updates only the provided fields without a limit, leaving others untouched', async () => {
      db.quota.findUnique.mockResolvedValue({ id: 'q_1' } as Quota);
      db.quota.update.mockResolvedValue(
        makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 5n, enforced: false }),
      );

      await service.setQuota(QuotaScope.User, USER_ID, 'storage_bytes', { enforced: false });

      expect(db.quota.upsert).not.toHaveBeenCalled();
      expect(db.quota.update).toHaveBeenCalledWith({
        where: { id: 'q_1' },
        data: expect.objectContaining({ enforced: false, updatedById: ACTOR_ID }),
      });
      const { data } = db.quota.update.mock.calls[0][0] as Prisma.QuotaUpdateArgs;

      expect(data).not.toHaveProperty('description');
      expect(data).not.toHaveProperty('limit');
    });

    it('rejects a limit-less update when the row does not exist', async () => {
      db.quota.findUnique.mockResolvedValue(null);

      await expect(
        service.setQuota(QuotaScope.User, USER_ID, 'storage_bytes', { description: 'x' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('accepts a User-scope type-level default (null target → sentinel)', async () => {
      db.quota.upsert.mockResolvedValue(makeQuota({ scope: QuotaScope.User, scopeId: '*', limit: 5n }));

      await service.setQuota(QuotaScope.User, null, 'storage_bytes', { limit: '5' });

      expect(db.quota.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { scope_scopeId_resource: { scope: QuotaScope.User, scopeId: '*', resource: 'storage_bytes' } },
        }),
      );
    });

    it('rejects a scope the resource is not measured in', async () => {
      registry.require.mockReturnValue({
        key: 'household_member_count',
        kind: 'Total',
        unit: 'Count',
        defaultPeriod: null,
        applicableScopes: [QuotaScope.Household],
      } satisfies QuotaResourceDefinition);
      await expect(
        service.setQuota(QuotaScope.User, USER_ID, 'household_member_count', { limit: '1' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('collapses a missing HouseholdMember target to Forbidden (no existence oracle)', async () => {
      db.householdMember.findUnique.mockResolvedValue(null);

      await expect(
        service.setQuota(QuotaScope.HouseholdMember, 'hm_missing', 'storage_bytes', { limit: '1024' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      // never reaches the row write — resolution fails before the transaction
      expect(db.$transaction).not.toHaveBeenCalled();
    });

    it('collapses a missing Household target to Forbidden too', async () => {
      db.household.findUnique.mockResolvedValue(null);

      await expect(
        service.setQuota(QuotaScope.Household, 'hh_missing', 'storage_bytes', { limit: '1024' }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    describe('a soft-deleted household (#552)', () => {
      beforeEach(() => {
        db.household.findUnique.mockResolvedValue({ id: HOUSEHOLD_ID } as never);
        db.householdMember.findUnique.mockResolvedValue({ householdId: HOUSEHOLD_ID } as HouseholdMember);
        db.quota.upsert.mockResolvedValue(
          makeQuota({ scope: QuotaScope.Household, scopeId: HOUSEHOLD_ID, householdId: HOUSEHOLD_ID, limit: 4n }),
        );
      });

      it('resolves a Household target only while the household is live', async () => {
        await service.setQuota(QuotaScope.Household, HOUSEHOLD_ID, 'storage_bytes', { limit: '4' });

        expect(db.household.findUnique).toHaveBeenCalledWith({
          where: { id: HOUSEHOLD_ID, deletedAt: null },
          select: { id: true },
        });
      });

      it.each([
        ['Household', QuotaScope.Household, HOUSEHOLD_ID],
        ['HouseholdMember', QuotaScope.HouseholdMember, MEMBER_ID],
      ] as const)('locks the resolved household before the write for a %s target', async (_name, scope, scopeId) => {
        await service.setQuota(scope, scopeId, 'storage_bytes', { limit: '4' });

        // The actor's own row comes first (#1919).
        const [query] = db.$queryRaw.mock.calls[1];
        expect(rawQueryText(query)).toMatch(/FROM households h[\s\S]*FOR SHARE/);
        expect(query).toEqual(expect.objectContaining({ values: [HOUSEHOLD_ID] }));
        expect(db.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(db.quota.upsert.mock.invocationCallOrder[0]);
      });

      it('forbids once the lock finds the household gone, and writes and announces nothing', async () => {
        // Resolution ran before the transaction and saw the household live; the
        // lock is what sees a delete that committed since. The answer is the one
        // resolution gives a household that is already gone: forbidden_manage.
        db.$queryRaw.mockResolvedValue([] as never);

        const refusal = service.setQuota(QuotaScope.HouseholdMember, MEMBER_ID, 'storage_bytes', { limit: '4' });

        await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
        await expect(refusal).rejects.toThrow(/forbidden_manage/);
        expect(db.quota.upsert).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it.each([
        ['a Server row', QuotaScope.Server, null],
        ['a User row', QuotaScope.User, USER_ID],
        ['a type-level Household default', QuotaScope.Household, null],
      ] as const)('takes no household lock for %s', async (_name, scope, scopeId) => {
        db.quota.upsert.mockResolvedValue(makeQuota({ scope, scopeId: scopeId ?? '*', limit: 4n }));

        await service.setQuota(scope, scopeId, 'storage_bytes', { limit: '4' });

        expect(db.$queryRaw.mock.calls.map(([query]) => rawQueryText(query))).not.toContainEqual(
          expect.stringContaining('households'),
        );
      });
    });

    // A user's quota has no foreign key to them, so the service is what keeps
    // one from naming nobody (#1919).
    describe('the users a quota names (#1919)', () => {
      const lockedUsers = () =>
        db.$queryRaw.mock.calls
          .map(([query]) => query as Prisma.Sql)
          .filter((query) => /FROM users u [\s\S]*FOR KEY SHARE$/.test(rawQueryText(query)))
          .flatMap(({ values }) => values);

      beforeEach(() => {
        db.quota.upsert.mockResolvedValue(makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 4n }));
      });

      it('holds the actor, then the user the quota is for, before it writes', async () => {
        await service.setQuota(QuotaScope.User, USER_ID, 'storage_bytes', { limit: '4' });

        expect(lockedUsers()).toEqual([ACTOR_ID, USER_ID]);
        expect(db.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(db.quota.upsert.mock.invocationCallOrder[0]);
      });

      it('forbids a quota for a user who does not exist, and writes and announces nothing', async () => {
        db.user.findUnique.mockResolvedValue(null);

        const refusal = service.setQuota(QuotaScope.User, 'nobody', 'storage_bytes', { limit: '4' });

        await expect(refusal).rejects.toBeInstanceOf(ForbiddenException);
        await expect(refusal).rejects.toThrow(/forbidden_manage/);
        expect(db.user.findUnique).toHaveBeenCalledWith({ where: { id: 'nobody' }, select: { id: true } });
        expect(db.quota.upsert).not.toHaveBeenCalled();
        expect(emitter.emit).not.toHaveBeenCalled();
      });

      it.each([
        ["the users' default", QuotaScope.User, null],
        ["the server's quota", QuotaScope.Server, null],
        ["a household's quota", QuotaScope.Household, HOUSEHOLD_ID],
      ] as const)('holds only the actor for %s, and looks no user up', async (_name, scope, scopeId) => {
        db.household.findUnique.mockResolvedValue({ id: HOUSEHOLD_ID } as never);

        await service.setQuota(scope, scopeId, 'storage_bytes', { limit: '4' });

        expect(lockedUsers()).toEqual([ACTOR_ID]);
        expect(db.user.findUnique).not.toHaveBeenCalled();
      });
    });
  });

  /**
   * #515. `GET /quotas` declares its own set, the quotas that belong to no
   * household (server, user and default rows), and the ceiling clips it. A
   * household's rows are read on that household's own route. Before, the
   * ceiling was the whole answer, so one list mixed every household a caller
   * administers with the server's quotas.
   *
   * #374 pages it and adds the filters.
   */
  describe('getQuotas', () => {
    beforeEach(() => {
      db.quota.findMany.mockResolvedValue([]);
      db.quota.count.mockResolvedValue(0);
    });

    it('asks the composer for the quotas that belong to no household', async () => {
      await service.getQuotas(pageOf(ListQuotasQueryDto));

      expect(compose).toHaveBeenCalledWith(ResourceType.Quota, Action.read, { householdId: null });
    });

    it('answers one page of the rows the caller can read, and the count of all of them', async () => {
      db.quota.findMany.mockResolvedValue([makeQuota({ scope: QuotaScope.User, scopeId: USER_ID, limit: 5n })]);
      db.quota.count.mockResolvedValue(21);

      const result = await service.getQuotas(pageOf(ListQuotasQueryDto, { page: 3, limit: 10 }));

      const where = { AND: [{ householdId: null, AND: [MOCK_RESOURCE_CONDITION] }] };
      expect(ability.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Quota, Action.read);
      expect(db.quota.findMany).toHaveBeenCalledWith({ where, orderBy: LIST_ORDER, skip: 20, take: 10 });
      expect(db.quota.count).toHaveBeenCalledWith({ where });
      expect(result).toEqual({
        rows: [expect.objectContaining({ scope: QuotaScope.User, limit: '5' })],
        total: 21,
      });
    });

    it('reads the page and the count from one snapshot', async () => {
      await service.getQuotas(pageOf(ListQuotasQueryDto));

      expect(db.$transaction).toHaveBeenCalledWith([expect.anything(), expect.anything()], REPEATABLE_READ);
    });

    it.each([
      ['scope', { scope: QuotaScope.User }, [{ scope: QuotaScope.User }]],
      ['resource', { resource: 'storage_bytes' as const }, [{ resource: 'storage_bytes' }]],
      [
        'scope and resource',
        { scope: QuotaScope.User, resource: 'storage_bytes' as const },
        [{ scope: QuotaScope.User }, { resource: 'storage_bytes' }],
      ],
    ])('filters by %s beside what the caller can read, in the page and the count', async (_name, filter, clauses) => {
      await service.getQuotas(pageOf(ListQuotasQueryDto, filter));

      const where = { AND: [{ householdId: null, AND: [MOCK_RESOURCE_CONDITION] }, ...clauses] };
      expect(db.quota.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(db.quota.count).toHaveBeenCalledWith({ where });
    });

    it('propagates ForbiddenException (never an unfiltered query) when the caller has no abilities', async () => {
      ability.getCurrentResourceConditions.mockImplementation(() => {
        throw new ForbiddenException("You don't have permission to access this resource.");
      });

      await expect(service.getQuotas(pageOf(ListQuotasQueryDto))).rejects.toBeInstanceOf(ForbiddenException);
      expect(db.quota.findMany).not.toHaveBeenCalled();
      expect(db.quota.count).not.toHaveBeenCalled();
    });
  });

  /**
   * #515. `GET /households/:householdId/quotas`: the household's own quota
   * and its members' quotas. The instance check comes first, so the answer for a
   * caller who may not read this household's quotas is 403, never an empty
   * list: a household member and an admin of another household would
   * otherwise get different answers for the same reason.
   */
  describe('getHouseholdQuotas', () => {
    beforeEach(() => {
      unwrapTransaction(db);
      db.household.count.mockResolvedValue(1);
      db.quota.findMany.mockResolvedValue([]);
      db.quota.count.mockResolvedValue(0);
    });

    it("checks the caller may read this household's quotas before reading any", async () => {
      ability.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException('forbidden');
      });

      await expect(service.getHouseholdQuotas(HOUSEHOLD_ID, pageOf(DefaultPaginationQueryDto))).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      expect(ability.assertCurrentActorCan).toHaveBeenCalledWith(Action.read, ResourceType.Quota, {
        householdId: HOUSEHOLD_ID,
      });
      // Refused before liveness, so a 403 never says whether the household exists.
      expect(db.household.count).not.toHaveBeenCalled();
      expect(db.quota.findMany).not.toHaveBeenCalled();
    });

    /**
     * The route's liveness guard passes through an actor that may not read
     * households, such as an API key scoped to quotas alone, and a soft
     * delete leaves the household's quota rows in place.
     */
    it('answers 404 for a missing or deleted household, and reads no quotas', async () => {
      db.household.count.mockResolvedValue(0);

      await expect(service.getHouseholdQuotas(HOUSEHOLD_ID, pageOf(DefaultPaginationQueryDto))).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(db.household.count).toHaveBeenCalledWith({ where: { id: HOUSEHOLD_ID, deletedAt: null } });
      expect(db.quota.findMany).not.toHaveBeenCalled();
    });

    it("asks the composer for the household's quotas", async () => {
      await service.getHouseholdQuotas(HOUSEHOLD_ID, pageOf(DefaultPaginationQueryDto));

      expect(compose).toHaveBeenCalledWith(ResourceType.Quota, Action.read, { householdId: HOUSEHOLD_ID });
    });

    /** What the read finds: the household's and the default quotas on `Household` scope, then the page. */
    const stubReads = (candidates: Quota[], page: Quota[] = []) =>
      db.quota.findMany.mockResolvedValueOnce(candidates).mockResolvedValueOnce(page);

    /** The page's `where`: the household's own rows, and the defaults that limit it. */
    const pageWhere = (defaultIds: string[]) => ({
      OR: [{ householdId: HOUSEHOLD_ID, AND: [MOCK_RESOURCE_CONDITION] }, { id: { in: defaultIds } }],
    });

    const ownQuota = (overrides: Partial<Quota> = {}) =>
      makeQuota({
        id: 'q_own',
        scope: QuotaScope.Household,
        scopeId: HOUSEHOLD_ID,
        householdId: HOUSEHOLD_ID,
        resource: 'household_member_count',
        limit: 8n,
        ...overrides,
      });

    const defaultQuota = (overrides: Partial<Quota> = {}) =>
      makeQuota({
        id: 'q_default',
        scope: QuotaScope.Household,
        scopeId: '*',
        resource: 'household_member_count',
        limit: 5n,
        ...overrides,
      });

    it('answers one page in the same order as the server list, and the count of all of them', async () => {
      stubReads(
        [],
        [
          ownQuota(),
          makeQuota({ scope: QuotaScope.HouseholdMember, scopeId: MEMBER_ID, householdId: HOUSEHOLD_ID, limit: 2n }),
        ],
      );
      db.quota.count.mockResolvedValue(12);

      const result = await service.getHouseholdQuotas(
        HOUSEHOLD_ID,
        pageOf(DefaultPaginationQueryDto, { page: 2, limit: 10 }),
      );

      const where = pageWhere([]);
      expect(db.quota.findMany).toHaveBeenLastCalledWith({ where, orderBy: LIST_ORDER, skip: 10, take: 10 });
      expect(db.quota.count).toHaveBeenCalledWith({ where });
      expect(result).toEqual({
        rows: [
          expect.objectContaining({ scope: QuotaScope.Household, limit: '8' }),
          expect.objectContaining({ scope: QuotaScope.HouseholdMember, limit: '2' }),
        ],
        total: 12,
      });
    });

    it('reads the defaults, the page and the count from one snapshot', async () => {
      await service.getHouseholdQuotas(HOUSEHOLD_ID, pageOf(DefaultPaginationQueryDto));

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), REPEATABLE_READ);
    });

    /**
     * #1916. A default limits every household with no quota of its own on that
     * resource, so a household whose only limit is a default used to read an
     * empty list. Which one applies is the rule enforcement resolves by.
     */
    describe('the default quotas that limit the household', () => {
      it.each<[string, Quota[], string[]]>([
        ['lists a default where the household has no quota of its own', [defaultQuota()], ['q_default']],
        [
          'lists a default that is switched off, which its row says means no limit',
          [defaultQuota({ enforced: false })],
          ['q_default'],
        ],
        ["leaves a default out where the household's own applies", [ownQuota(), defaultQuota()], []],
        [
          "leaves a default out where the household's own is switched off, which means no limit",
          [ownQuota({ enforced: false }), defaultQuota()],
          [],
        ],
        [
          'decides each resource on its own',
          [ownQuota(), defaultQuota(), defaultQuota({ id: 'q_invites', resource: 'household_invite_count' })],
          ['q_invites'],
        ],
      ])('%s', async (_name, candidates, defaultIds) => {
        stubReads(candidates);

        await service.getHouseholdQuotas(HOUSEHOLD_ID, pageOf(DefaultPaginationQueryDto));

        const where = pageWhere(defaultIds);
        expect(db.quota.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where }));
        expect(db.quota.count).toHaveBeenCalledWith({ where });
      });

      it("looks only at Household scope, for this household's quotas and the defaults", async () => {
        await service.getHouseholdQuotas(HOUSEHOLD_ID, pageOf(DefaultPaginationQueryDto));

        expect(db.quota.findMany).toHaveBeenNthCalledWith(1, {
          where: { scope: QuotaScope.Household, scopeId: { in: [HOUSEHOLD_ID, '*'] } },
        });
      });

      // A default is the server's, not the household's: who set it and the
      // note they left are for staff, on `GET /quotas`.
      it("keeps a default's note and authors out, and a household quota's in", async () => {
        const noted = { description: 'why', createdById: ACTOR_ID, updatedById: ACTOR_ID };
        const page = [defaultQuota(noted), ownQuota({ resource: 'household_invite_count', ...noted })];
        stubReads(page, page);

        const { rows } = await service.getHouseholdQuotas(HOUSEHOLD_ID, pageOf(DefaultPaginationQueryDto));

        expect(rows).toEqual([
          expect.objectContaining({
            id: 'q_default',
            scopeId: null,
            limit: '5',
            description: null,
            createdById: null,
            updatedById: null,
          }),
          expect.objectContaining({ id: 'q_own', scopeId: HOUSEHOLD_ID, ...noted }),
        ]);
      });
    });
  });
});
