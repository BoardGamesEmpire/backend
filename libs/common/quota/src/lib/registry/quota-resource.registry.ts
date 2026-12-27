import { DatabaseService, InviteType, Prisma, QuotaScope, WebhookSubscriptionStatus } from '@bge/database';
import { Injectable } from '@nestjs/common';
import type { QuotaResource } from '../constants/quota-resource';
import { QUOTA_RESOURCE_TRAITS } from '../constants/quota-resource-traits';
import type {
  EnforceableQuotaResource,
  QuotaExecutor,
  QuotaResourceDefinition,
  RollingUsageProvider,
} from '../interfaces';

/**
 * The webhook subscription statuses that take no place in
 * `webhook_subscription_count` (#1253). Listed as the ones that are off, so a
 * status added later counts until someone decides it shouldn't.
 */
export const WEBHOOK_SUBSCRIPTION_OFF: readonly WebhookSubscriptionStatus[] = [
  WebhookSubscriptionStatus.Disabled,
  WebhookSubscriptionStatus.Failed,
];

/** The invites of one type a user sent after `since`. */
const sentInvites = (type: InviteType, inviterId: string, since: Date) =>
  ({ type, inviterId, createdAt: { gt: since } }) satisfies Prisma.InviteWhereInput;

/**
 * Stateless catalogue of every quota-eligible resource. Mirrors
 * WebhookEventRegistry: a constant map, no DB. Pairs each resource's fixed
 * facts, from `QUOTA_RESOURCE_TRAITS`, with how to measure its usage for a
 * concrete target.
 *
 * A resource without a `usage` provider is registered but not yet enforceable:
 * the model needed to measure it doesn't exist. A quota on it can be set ahead
 * through the admin API, but `check()` against it throws (fail loudly: no write
 * path should be calling it yet).
 */
@Injectable()
export class QuotaResourceRegistry {
  private readonly definitions: ReadonlyMap<QuotaResource, QuotaResourceDefinition> = new Map<
    QuotaResource,
    QuotaResourceDefinition
  >([
    [
      'household_member_count',
      {
        key: 'household_member_count',
        ...QUOTA_RESOURCE_TRAITS.household_member_count,
        usage: this.countHouseholdMembers.bind(this),
      },
    ],
    [
      // Counts the subscriptions that are on: one disabled by its owner or by
      // failed deliveries frees its place, and reactivating it takes one back
      // (#1253).
      'webhook_subscription_count',
      {
        key: 'webhook_subscription_count',
        ...QUOTA_RESOURCE_TRAITS.webhook_subscription_count,
        usage: this.countWebhookSubscriptions.bind(this),
      },
    ],
    [
      'storage_bytes',
      {
        key: 'storage_bytes',
        ...QUOTA_RESOURCE_TRAITS.storage_bytes,
        usage: this.sumStorageBytes.bind(this),
      },
    ],
    [
      // Pending #59 (plugin loader): no install model yet.
      'plugin_install_count',
      {
        key: 'plugin_install_count',
        ...QUOTA_RESOURCE_TRAITS.plugin_install_count,
      },
    ],
    [
      // At User scope, the invites the inviter sent over the quota's period. At
      // Household scope, the invites the household made over it: one sent
      // directly counts from when it was sent, and a member's invite that waited
      // for approval (#166) counts from its approval, so the proposals an owner
      // never approves take none of the household's. A counted invite counts
      // whatever its status since, so revoking one frees no place, and a
      // withheld invite (#278) counts like any other, so the quota can't tell
      // the inviter which it was.
      'household_invite_count',
      {
        key: 'household_invite_count',
        ...QUOTA_RESOURCE_TRAITS.household_invite_count,
        usage: {
          count: this.countHouseholdInvites.bind(this),
          countedAt: this.householdInviteCountedAt.bind(this),
        } satisfies RollingUsageProvider,
      },
    ],
    [
      // The household invite quota's twin for events (#742): the event invites
      // the inviter sent over the quota's period, whatever their status since,
      // so revoking one frees no place. Event invites are sent by id, so none
      // is withheld.
      'event_invite_count',
      {
        key: 'event_invite_count',
        ...QUOTA_RESOURCE_TRAITS.event_invite_count,
        usage: {
          count: this.countEventInvites.bind(this),
          countedAt: this.eventInviteCountedAt.bind(this),
        } satisfies RollingUsageProvider,
      },
    ],
    [
      // The events a user created over the quota's period and, at Household
      // scope, those made in the household, whoever created them (#1932).
      // Unlike most counts it has no `deletedAt` filter, and none on cancel or
      // archive: every event created counts, so creating and deleting can't
      // get past the quota.
      'event_count',
      {
        key: 'event_count',
        ...QUOTA_RESOURCE_TRAITS.event_count,
        usage: {
          count: this.countEvents.bind(this),
          countedAt: this.eventCountedAt.bind(this),
        } satisfies RollingUsageProvider,
      },
    ],
    [
      // The households a user created that aren't deleted (#1931). Counted by
      // who created them, so an ownership transfer changes nobody's count, and
      // a restore brings a household back into its founder's.
      'household_count',
      {
        key: 'household_count',
        ...QUOTA_RESOURCE_TRAITS.household_count,
        usage: this.countHouseholds.bind(this),
      },
    ],
    [
      // The entries in a user's collection that aren't removed (#1933), however
      // many copies each has. One game on two platforms is two entries.
      'collection_entry_count',
      {
        key: 'collection_entry_count',
        ...QUOTA_RESOURCE_TRAITS.collection_entry_count,
        usage: this.countCollectionEntries.bind(this),
      },
    ],
  ]);

  constructor(private readonly databaseService: DatabaseService) {}

  has(resource: string): resource is QuotaResource {
    const known: ReadonlyMap<string, QuotaResourceDefinition> = this.definitions;

    return known.has(resource);
  }

  /** Definition for a known resource, throwing if absent (programmer error). */
  require(resource: QuotaResource): QuotaResourceDefinition {
    const definition = this.definitions.get(resource);
    if (!definition) {
      throw new Error(`No quota resource definition registered for "${resource}"`);
    }

    return definition;
  }

  /**
   * Definition of a resource that can be measured, throwing if it is
   * registered but has no usage provider yet. What `check()` and `consume()`
   * read.
   */
  requireEnforceable(resource: QuotaResource): EnforceableQuotaResource {
    const definition = this.require(resource);
    if (definition.kind === 'Rolling') {
      return definition;
    }

    if (!definition.usage) {
      throw new Error(`Quota resource "${resource}" is registered but not yet enforceable (no usage provider)`);
    }

    return { ...definition, usage: definition.usage };
  }

  /** Every registered resource key. */
  keys(): QuotaResource[] {
    return [...this.definitions.keys()];
  }

  private async countHouseholdMembers(_scope: QuotaScope, scopeId: string, db?: QuotaExecutor) {
    const client = db ?? this.databaseService;
    const count = await client.householdMember.count({ where: { householdId: scopeId } });
    return BigInt(count);
  }

  private async countWebhookSubscriptions(_scope: QuotaScope, scopeId: string, db?: QuotaExecutor) {
    const client = db ?? this.databaseService;
    const count = await client.webhookSubscription.count({
      where: { createdById: scopeId, deletedAt: null, status: { notIn: [...WEBHOOK_SUBSCRIPTION_OFF] } },
    });
    return BigInt(count);
  }

  private async countHouseholdInvites(scope: QuotaScope, scopeId: string, since: Date, db?: QuotaExecutor) {
    this.assertHouseholdInviteScope(scope);

    const client = db ?? this.databaseService;
    const count = await client.invite.count({
      where:
        scope === QuotaScope.User
          ? sentInvites(InviteType.Household, scopeId, since)
          : {
              type: InviteType.Household,
              householdId: scopeId,
              OR: [
                { needsApproval: false, createdAt: { gt: since } },
                { needsApproval: true, approvedAt: { gt: since } },
              ],
            },
    });
    return BigInt(count);
  }

  /**
   * At Household scope an invite counts from its creation or, if it needed
   * approval, from its approval. One Prisma `orderBy` can't put the two in one
   * order, so this reads `countHouseholdInvites`' two arms as SQL. No invite
   * is in both, or it would be listed twice.
   */
  private async householdInviteCountedAt(
    scope: QuotaScope,
    scopeId: string,
    since: Date,
    position: number,
    db?: QuotaExecutor,
  ): Promise<Date | null> {
    this.assertHouseholdInviteScope(scope);

    if (scope === QuotaScope.User) {
      return this.sentAt(sentInvites(InviteType.Household, scopeId, since), position, db);
    }

    const client = db ?? this.databaseService;
    const [row] = await client.$queryRaw<{ countedAt: Date }[]>(Prisma.sql`
      SELECT created_at AS "countedAt"
      FROM invites
      WHERE type = 'Household'::invite_types AND household_id = ${scopeId}
        AND needs_approval = false AND created_at > ${since}
      UNION ALL
      SELECT approved_at AS "countedAt"
      FROM invites
      WHERE type = 'Household'::invite_types AND household_id = ${scopeId}
        AND needs_approval = true AND approved_at > ${since}
      ORDER BY "countedAt"
      OFFSET ${position - 1}
      LIMIT 1
    `);

    return row?.countedAt ?? null;
  }

  private assertHouseholdInviteScope(scope: QuotaScope): void {
    if (scope !== QuotaScope.User && scope !== QuotaScope.Household) {
      throw new Error(`household_invite_count usage is not defined for scope '${scope}'`);
    }
  }

  private async countEventInvites(scope: QuotaScope, scopeId: string, since: Date, db?: QuotaExecutor) {
    this.assertEventInviteScope(scope);

    const client = db ?? this.databaseService;
    const count = await client.invite.count({ where: sentInvites(InviteType.Event, scopeId, since) });
    return BigInt(count);
  }

  private async eventInviteCountedAt(
    scope: QuotaScope,
    scopeId: string,
    since: Date,
    position: number,
    db?: QuotaExecutor,
  ): Promise<Date | null> {
    this.assertEventInviteScope(scope);

    return this.sentAt(sentInvites(InviteType.Event, scopeId, since), position, db);
  }

  private assertEventInviteScope(scope: QuotaScope): void {
    if (scope !== QuotaScope.User) {
      throw new Error(`event_invite_count usage is not defined for scope '${scope}'`);
    }
  }

  private async countEvents(scope: QuotaScope, scopeId: string, since: Date, db?: QuotaExecutor) {
    const client = db ?? this.databaseService;
    const count = await client.event.count({ where: this.createdEvents(scope, scopeId, since) });
    return BigInt(count);
  }

  private async eventCountedAt(
    scope: QuotaScope,
    scopeId: string,
    since: Date,
    position: number,
    db?: QuotaExecutor,
  ): Promise<Date | null> {
    const client = db ?? this.databaseService;
    const [event] = await client.event.findMany({
      where: this.createdEvents(scope, scopeId, since),
      orderBy: { createdAt: 'asc' },
      skip: position - 1,
      take: 1,
      select: { createdAt: true },
    });

    return event?.createdAt ?? null;
  }

  /** The events `event_count` counts for one target: those created after `since`. */
  private createdEvents(scope: QuotaScope, scopeId: string, since: Date): Prisma.EventWhereInput {
    if (scope === QuotaScope.User) {
      return { createdById: scopeId, createdAt: { gt: since } };
    }

    if (scope === QuotaScope.Household) {
      return { householdId: scopeId, createdAt: { gt: since } };
    }

    throw new Error(`event_count usage is not defined for scope '${scope}'`);
  }

  /** When the invite at `position` was sent, from 1 for the oldest of those `where` matches. */
  private async sentAt(where: Prisma.InviteWhereInput, position: number, db?: QuotaExecutor): Promise<Date | null> {
    const client = db ?? this.databaseService;
    const [invite] = await client.invite.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      skip: position - 1,
      take: 1,
      select: { createdAt: true },
    });

    return invite?.createdAt ?? null;
  }

  private async countHouseholds(_scope: QuotaScope, scopeId: string, db?: QuotaExecutor) {
    const client = db ?? this.databaseService;
    const count = await client.household.count({ where: { createdById: scopeId, deletedAt: null } });
    return BigInt(count);
  }

  private async countCollectionEntries(_scope: QuotaScope, scopeId: string, db?: QuotaExecutor) {
    const client = db ?? this.databaseService;
    const count = await client.gameCollection.count({ where: { userId: scopeId, deletedAt: null } });
    return BigInt(count);
  }

  private async sumStorageBytes(scope: QuotaScope, scopeId: string, db?: QuotaExecutor): Promise<bigint> {
    if (scope !== QuotaScope.Server && scope !== QuotaScope.User) {
      // storage_bytes declares only [Server, User]; a new scope must opt in here
      // explicitly rather than be silently treated as User and skew accounting.
      throw new Error(`storage_bytes usage is not defined for scope '${scope}'`);
    }

    const client = db ?? this.databaseService;
    const { _sum } = await client.mediaObject.aggregate({
      _sum: { sizeBytes: true },
      where: scope === QuotaScope.Server ? {} : { ownerId: scopeId },
    });
    return _sum?.sizeBytes ?? 0n;
  }
}
