import type { DatabaseService } from '@bge/database';
import { InviteType, QuotaPeriod, QuotaScope, WebhookSubscriptionStatus } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import type { QuotaResource } from '../constants/quota-resource';
import { QUOTA_RESOURCES } from '../constants/quota-resource';
import { QuotaResourceRegistry } from './quota-resource.registry';

describe('QuotaResourceRegistry', () => {
  let registry: QuotaResourceRegistry;
  let db: MockDatabaseService;

  beforeEach(() => {
    db = createMockDatabaseService();
    registry = new QuotaResourceRegistry(db as unknown as DatabaseService);
  });

  afterEach(() => jest.clearAllMocks());

  /** How a total is measured, failing for a rolling resource. */
  const total = (resource: QuotaResource) => {
    const definition = registry.requireEnforceable(resource);
    if (definition.kind !== 'Total') {
      throw new Error(`${resource} is not a total`);
    }

    return definition.usage;
  };

  /** How a rolling resource is measured, failing for a total. */
  const rolling = (resource: QuotaResource) => {
    const definition = registry.requireEnforceable(resource);
    if (definition.kind !== 'Rolling') {
      throw new Error(`${resource} is not rolling`);
    }

    return definition.usage;
  };

  describe('catalogue', () => {
    it('recognizes registered resources and rejects unknown strings', () => {
      expect(registry.has('household_member_count')).toBe(true);
      expect(registry.has('webhook_subscription_count')).toBe(true);
      expect(registry.has('household_invite_count')).toBe(true);
      expect(registry.has('event_invite_count')).toBe(true);
      expect(registry.has('event_count')).toBe(true);
      expect(registry.has('not_a_resource')).toBe(false);
    });

    it('registers every quota resource, under its own key', () => {
      expect([...registry.keys()].sort()).toEqual([...QUOTA_RESOURCES].sort());
      expect(registry.keys().map((resource) => registry.require(resource).key)).toEqual(registry.keys());
    });

    it('declares which quotas are rolling, over what by default, and the unit of each (#1934, #1922)', () => {
      const facts = registry.keys().map((resource) => {
        const { kind, unit, defaultPeriod } = registry.require(resource);

        return [resource, kind, unit, defaultPeriod];
      });

      expect(facts).toEqual([
        ['household_member_count', 'Total', 'Count', null],
        ['webhook_subscription_count', 'Total', 'Count', null],
        ['storage_bytes', 'Total', 'Bytes', null],
        ['plugin_install_count', 'Total', 'Count', null],
        ['household_invite_count', 'Rolling', 'Count', QuotaPeriod.Day],
        ['event_invite_count', 'Rolling', 'Count', QuotaPeriod.Day],
        ['event_count', 'Rolling', 'Count', QuotaPeriod.ThirtyDays],
        ['household_count', 'Total', 'Count', null],
        ['collection_entry_count', 'Total', 'Count', null],
      ]);
    });

    it('declares the corrected scopes (webhooks User, storage Server+User)', () => {
      expect(registry.require('webhook_subscription_count').applicableScopes).toEqual([QuotaScope.User]);
      expect(registry.require('storage_bytes').applicableScopes).toEqual([QuotaScope.Server, QuotaScope.User]);
      expect(registry.require('household_count').applicableScopes).toEqual([QuotaScope.User]);
      expect(registry.require('collection_entry_count').applicableScopes).toEqual([QuotaScope.User]);
    });

    it('measures household invites per inviter and per household, and event invites per inviter', () => {
      expect(registry.require('household_invite_count').applicableScopes).toEqual([
        QuotaScope.User,
        QuotaScope.Household,
      ]);
      expect(registry.require('event_invite_count').applicableScopes).toEqual([QuotaScope.User]);
    });

    it('measures events per creator and per household (#1932)', () => {
      expect(registry.require('event_count').applicableScopes).toEqual([QuotaScope.User, QuotaScope.Household]);
    });
  });

  describe('requireEnforceable', () => {
    it.each(QUOTA_RESOURCES.filter((resource) => resource !== 'plugin_install_count'))(
      'answers with how %s is measured',
      (resource) => {
        expect(registry.requireEnforceable(resource)).toMatchObject({ key: resource, usage: expect.anything() });
      },
    );

    it('throws for registered-but-pending resources', () => {
      expect(() => registry.requireEnforceable('plugin_install_count')).toThrow(/not yet enforceable/);
    });
  });

  describe('usage providers', () => {
    it('counts household members for the given household', async () => {
      db.householdMember.count.mockResolvedValue(3);

      const usage = await total('household_member_count')(QuotaScope.Household, 'hh_1');

      expect(db.householdMember.count).toHaveBeenCalledWith({ where: { householdId: 'hh_1' } });
      expect(usage).toBe(3n);
    });

    it("counts the user's webhook subscriptions that are neither deleted nor off (#1253)", async () => {
      db.webhookSubscription.count.mockResolvedValue(2);

      const usage = await total('webhook_subscription_count')(QuotaScope.User, 'user_1');

      expect(db.webhookSubscription.count).toHaveBeenCalledWith({
        where: {
          createdById: 'user_1',
          deletedAt: null,
          status: {
            notIn: [WebhookSubscriptionStatus.Disabled, WebhookSubscriptionStatus.Failed],
          },
        },
      });
      expect(usage).toBe(2n);
    });

    it('sums bytes owned by the user at User scope', async () => {
      db.mediaObject.aggregate.mockResolvedValue({ _sum: { sizeBytes: 5000n } } as never);

      const usage = await total('storage_bytes')(QuotaScope.User, 'user_1');

      expect(db.mediaObject.aggregate).toHaveBeenCalledWith({
        _sum: { sizeBytes: true },
        where: { ownerId: 'user_1' },
      });
      expect(usage).toBe(5000n);
    });

    it('sums all bytes at Server scope and treats an empty table as 0', async () => {
      db.mediaObject.aggregate.mockResolvedValue({ _sum: { sizeBytes: null } } as never);

      const usage = await total('storage_bytes')(QuotaScope.Server, '*');

      expect(db.mediaObject.aggregate).toHaveBeenCalledWith({
        _sum: {
          sizeBytes: true,
        },
        where: {},
      });
      expect(usage).toBe(0n);
    });

    it('counts the households a user created that are not deleted (#1931)', async () => {
      db.household.count.mockResolvedValue(3);

      const usage = await total('household_count')(QuotaScope.User, 'user_1');

      expect(db.household.count).toHaveBeenCalledWith({ where: { createdById: 'user_1', deletedAt: null } });
      expect(usage).toBe(3n);
    });

    it("counts the entries in a user's collection that are not removed (#1933)", async () => {
      db.gameCollection.count.mockResolvedValue(12);

      const usage = await total('collection_entry_count')(QuotaScope.User, 'user_1');

      expect(db.gameCollection.count).toHaveBeenCalledWith({ where: { userId: 'user_1', deletedAt: null } });
      expect(usage).toBe(12n);
    });

    it('throws for an unsupported storage scope', async () => {
      await expect(total('storage_bytes')(QuotaScope.Household, 'h1')).rejects.toThrow(/not defined for scope/);
    });

    /**
     * The registry is handed the start of the period and knows nothing of its
     * length, which is the quota's (#1934). A row counted exactly at the start
     * is out, so a place taken then comes free at that moment.
     */
    describe('household invites (#279)', () => {
      const SINCE = new Date('2026-10-13T12:00:00Z');

      it('counts the invites a user sent since then, whatever their status or mark', async () => {
        db.invite.count.mockResolvedValue(4);

        const usage = await rolling('household_invite_count').count(QuotaScope.User, 'user_1', SINCE);

        expect(db.invite.count).toHaveBeenCalledWith({
          where: { type: InviteType.Household, inviterId: 'user_1', createdAt: { gt: SINCE } },
        });
        expect(usage).toBe(4n);
      });

      // The two arms never match one invite, so `countedAt`, which lists them
      // one after the other, finds each invite once as the count does.
      it('counts the invites a household made: sent directly, or approved, since then', async () => {
        db.invite.count.mockResolvedValue(7);

        const usage = await rolling('household_invite_count').count(QuotaScope.Household, 'hh_1', SINCE);

        expect(db.invite.count).toHaveBeenCalledWith({
          where: {
            type: InviteType.Household,
            householdId: 'hh_1',
            OR: [
              { needsApproval: false, createdAt: { gt: SINCE } },
              { needsApproval: true, approvedAt: { gt: SINCE } },
            ],
          },
        });
        expect(usage).toBe(7n);
      });

      it('finds when the nth oldest invite a user sent was sent (#1934)', async () => {
        const createdAt = new Date('2026-10-14T08:00:00Z');
        db.invite.findMany.mockResolvedValue([{ createdAt }] as never);

        const at = await rolling('household_invite_count').countedAt(QuotaScope.User, 'user_1', SINCE, 3);

        expect(db.invite.findMany).toHaveBeenCalledWith({
          where: { type: InviteType.Household, inviterId: 'user_1', createdAt: { gt: SINCE } },
          orderBy: { createdAt: 'asc' },
          skip: 2,
          take: 1,
          select: { createdAt: true },
        });
        expect(at).toEqual(createdAt);
      });

      // An invite that waited counts from its approval, which one Prisma
      // `orderBy` can't mix with another's creation, so this one is raw SQL.
      // The e2e suite runs it; here it is only seen to be asked.
      it("finds when a household's nth oldest invite was made, in one read of both kinds (#1934)", async () => {
        const countedAt = new Date('2026-10-14T09:00:00Z');
        db.$queryRaw.mockResolvedValue([{ countedAt }] as never);

        const at = await rolling('household_invite_count').countedAt(QuotaScope.Household, 'hh_1', SINCE, 3);

        const [query] = db.$queryRaw.mock.calls[0];
        expect(rawQueryText(query)).toMatch(/needs_approval = false[\s\S]*UNION ALL[\s\S]*needs_approval = true/);
        expect(query).toEqual(expect.objectContaining({ values: ['hh_1', SINCE, 'hh_1', SINCE, 2] }));
        expect(at).toEqual(countedAt);
      });

      it.each([
        ['a user', QuotaScope.User],
        ['a household', QuotaScope.Household],
      ])('finds nothing for %s with fewer invites than that', async (_name, scope) => {
        db.invite.findMany.mockResolvedValue([]);
        db.$queryRaw.mockResolvedValue([] as never);

        await expect(rolling('household_invite_count').countedAt(scope, 'id_1', SINCE, 3)).resolves.toBeNull();
      });

      it('reads on the transaction it is handed', async () => {
        const tx = createMockDatabaseService();
        tx.invite.count.mockResolvedValue(1);
        tx.invite.findMany.mockResolvedValue([]);
        tx.$queryRaw.mockResolvedValue([] as never);
        const usage = rolling('household_invite_count');

        await usage.count(QuotaScope.User, 'user_1', SINCE, tx as never);
        await usage.countedAt(QuotaScope.User, 'user_1', SINCE, 1, tx as never);
        await usage.countedAt(QuotaScope.Household, 'hh_1', SINCE, 1, tx as never);

        expect(tx.invite.count).toHaveBeenCalledTimes(1);
        expect(tx.invite.findMany).toHaveBeenCalledTimes(1);
        expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
        expect(db.invite.count).not.toHaveBeenCalled();
        expect(db.invite.findMany).not.toHaveBeenCalled();
        expect(db.$queryRaw).not.toHaveBeenCalled();
      });

      it('throws for a scope it is not measured in', async () => {
        const usage = rolling('household_invite_count');

        await expect(usage.count(QuotaScope.Server, '*', SINCE)).rejects.toThrow(/not defined for scope/);
        await expect(usage.countedAt(QuotaScope.Server, '*', SINCE, 1)).rejects.toThrow(/not defined for scope/);
      });
    });

    describe('event invites (#742)', () => {
      const SINCE = new Date('2026-10-13T12:00:00Z');
      const where = { type: InviteType.Event, inviterId: 'user_1', createdAt: { gt: SINCE } };

      it('counts the event invites a user sent since then, and no household invites', async () => {
        db.invite.count.mockResolvedValue(3);

        const usage = await rolling('event_invite_count').count(QuotaScope.User, 'user_1', SINCE);

        expect(db.invite.count).toHaveBeenCalledWith({ where });
        expect(usage).toBe(3n);
      });

      it('finds when the nth oldest of them was sent (#1934)', async () => {
        const createdAt = new Date('2026-10-14T08:00:00Z');
        db.invite.findMany.mockResolvedValue([{ createdAt }] as never);

        const at = await rolling('event_invite_count').countedAt(QuotaScope.User, 'user_1', SINCE, 1);

        expect(db.invite.findMany).toHaveBeenCalledWith({
          where,
          orderBy: { createdAt: 'asc' },
          skip: 0,
          take: 1,
          select: { createdAt: true },
        });
        expect(at).toEqual(createdAt);
      });

      it('counts on the transaction it is handed', async () => {
        const tx = createMockDatabaseService();
        tx.invite.count.mockResolvedValue(1);

        await rolling('event_invite_count').count(QuotaScope.User, 'user_1', SINCE, tx as never);

        expect(tx.invite.count).toHaveBeenCalledTimes(1);
        expect(db.invite.count).not.toHaveBeenCalled();
      });

      it.each([QuotaScope.Server, QuotaScope.Household, QuotaScope.HouseholdMember])(
        'throws for a scope other than User: %s',
        async (scope) => {
          const usage = rolling('event_invite_count');

          await expect(usage.count(scope, 'id_1', SINCE)).rejects.toThrow(/not defined for scope/);
          await expect(usage.countedAt(scope, 'id_1', SINCE, 1)).rejects.toThrow(/not defined for scope/);
        },
      );
    });

    describe('events created (#1932)', () => {
      const SINCE = new Date('2026-10-13T12:00:00Z');
      const scopes = [
        [QuotaScope.User, 'user_1', { createdById: 'user_1', createdAt: { gt: SINCE } }],
        [QuotaScope.Household, 'hh_1', { householdId: 'hh_1', createdAt: { gt: SINCE } }],
      ] as const;

      // No `deletedAt`, `cancelledAt` or `archivedAt` filter, so creating and
      // then deleting an event can't get past the quota.
      it.each(scopes)('counts every event created after `since` at %s scope', async (scope, scopeId, where) => {
        db.event.count.mockResolvedValue(3);

        const usage = await rolling('event_count').count(scope, scopeId, SINCE);

        expect(db.event.count).toHaveBeenCalledWith({ where });
        expect(usage).toBe(3n);
      });

      it.each(scopes)('finds when the nth oldest of them was created at %s scope', async (scope, scopeId, where) => {
        const createdAt = new Date('2026-10-14T08:00:00Z');
        db.event.findMany.mockResolvedValue([{ createdAt }] as never);

        const at = await rolling('event_count').countedAt(scope, scopeId, SINCE, 3);

        expect(db.event.findMany).toHaveBeenCalledWith({
          where,
          orderBy: { createdAt: 'asc' },
          skip: 2,
          take: 1,
          select: { createdAt: true },
        });
        expect(at).toEqual(createdAt);
      });

      it('answers null when fewer events count', async () => {
        db.event.findMany.mockResolvedValue([]);

        await expect(rolling('event_count').countedAt(QuotaScope.User, 'user_1', SINCE, 3)).resolves.toBeNull();
      });

      it('counts on the transaction it is handed', async () => {
        const tx = createMockDatabaseService();
        tx.event.count.mockResolvedValue(1);
        tx.event.findMany.mockResolvedValue([]);
        const usage = rolling('event_count');

        await usage.count(QuotaScope.User, 'user_1', SINCE, tx as never);
        await usage.countedAt(QuotaScope.User, 'user_1', SINCE, 1, tx as never);

        expect(tx.event.count).toHaveBeenCalledTimes(1);
        expect(tx.event.findMany).toHaveBeenCalledTimes(1);
        expect(db.event.count).not.toHaveBeenCalled();
        expect(db.event.findMany).not.toHaveBeenCalled();
      });

      it.each([QuotaScope.Server, QuotaScope.HouseholdMember])(
        'throws for a scope it is not measured at: %s',
        async (scope) => {
          const usage = rolling('event_count');

          await expect(usage.count(scope, 'id_1', SINCE)).rejects.toThrow(/not defined for scope/);
          await expect(usage.countedAt(scope, 'id_1', SINCE, 1)).rejects.toThrow(/not defined for scope/);
        },
      );
    });
  });
});
