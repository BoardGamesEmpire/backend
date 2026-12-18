import type { Prisma } from '@bge/database';
import { DatabaseService, ResourceType } from '@bge/database';
import type { I18nMessage } from '@bge/i18n';
import { CodedHttpException, t } from '@bge/i18n';
import type { ApikeyWithScopes, AppAbility, UserWithRoles } from '@bge/permissions';
import { AbilityFactory, everyAbilityCan, PermissionsService } from '@bge/permissions';
import type { WebhookEventType } from '@bge/webhooks';
import { WebhookEventRegistry, WebhookVisibilityService } from '@bge/webhooks';
import { accessibleBy } from '@casl/prisma';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { Http } from '@status/codes';

/** Subscription with its event-type rows hydrated — the shape every read/mutate path returns. */
export type WebhookSubscriptionWithEventTypes = Prisma.WebhookSubscriptionGetPayload<{
  include: { eventTypes: true };
}>;

/**
 * What can stand between a webhook subscription and its deliveries (#727).
 * The create, update and reactivate refusals carry the same codes, so a client
 * learns one vocabulary.
 */
export type DeliveryStopCode =
  | 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN'
  | 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_RETIRED'
  | 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN'
  | 'WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN'
  | 'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE';

export interface DeliveryStop {
  code: DeliveryStopCode;

  /** Only on the `WEBHOOK_SUBSCRIPTION_EVENT_TYPE_*` codes: the other types may still deliver. */
  eventType?: WebhookEventType;

  message: I18nMessage;
}

/** The scope a judgment runs over: a stored row's, or a create's. */
export interface DeliveryScope {
  eventTypes: readonly WebhookEventType[];
  householdId: string | null;
  resourceId: string | null;
  resourceType: ResourceType;
}

/** Stops in the stored row itself, not in its creator's authority: 409, not 403. */
const ROW_STOPS: ReadonlySet<DeliveryStopCode> = new Set([
  'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE',
  'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_RETIRED',
]);

/** The refusal a write answers with when `stop` stands in its way. */
export function deliveryStopRefusal(stop: DeliveryStop): CodedHttpException {
  const status = ROW_STOPS.has(stop.code) ? Http.Conflict : Http.Forbidden;
  const fields = stop.eventType === undefined ? undefined : { eventType: stop.eventType };

  return new CodedHttpException(status, stop.code, stop.message, { fields });
}

/** A household the subscription names that its creator can no longer see. */
export function householdDeliveryStop(householdId: string): DeliveryStop {
  return {
    code: 'WEBHOOK_SUBSCRIPTION_HOUSEHOLD_FORBIDDEN',
    message: t('errors.webhook_subscription.forbidden_household', { householdId }),
  };
}

const API_KEY_UNUSABLE: DeliveryStop = {
  code: 'WEBHOOK_SUBSCRIPTION_API_KEY_UNUSABLE',
  message: t('errors.webhook_subscription.api_key_unusable'),
};

/**
 * Judges what stops a webhook subscription's deliveries, returning each stop
 * rather than throwing it (#727). Writes refuse with the first stop; reads
 * report them all, worked out
 * on every read and never stored, so a subscription whose creator regains the
 * authority reads clear again with nothing to lift, as dispatch resumes
 * delivering to it.
 *
 * The checks run in a fixed order: every event type, then the household, then
 * the one record.
 */
@Injectable()
export class WebhookDeliveryJudge {
  constructor(
    private readonly db: DatabaseService,
    private readonly registry: WebhookEventRegistry,
    private readonly visibility: WebhookVisibilityService,
    private readonly permissions: PermissionsService,
    private readonly abilityFactory: AbilityFactory,
  ) {}

  /**
   * Whether the abilities hold each type's `requiredAction` on its subject at
   * all, before any instance is named. Not a read check: a type stricter than
   * `read` is checked for its own action.
   *
   * A stored type the registry no longer knows is a stop of its own, rather
   * than a failed read: dispatch fans out only registered types, so it
   * delivers nothing, and one such row must not stop its owner listing,
   * reading or disabling the rest (#727). Create and update refuse unknown
   * types before they get here; reactivate meets them in the stored row.
   */
  typeStops(eventTypes: readonly WebhookEventType[], abilities: AppAbility[]): DeliveryStop[] {
    const stops: DeliveryStop[] = [];

    for (const eventType of eventTypes) {
      const descriptor = this.registry.get(eventType);

      if (!descriptor) {
        stops.push({
          code: 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_RETIRED',
          eventType,
          message: t('errors.webhook_subscription.event_type_retired', { type: eventType }),
        });
      } else if (!everyAbilityCan(abilities, descriptor.requiredAction, descriptor.subject)) {
        stops.push({
          code: 'WEBHOOK_SUBSCRIPTION_EVENT_TYPE_FORBIDDEN',
          eventType,
          message: t('errors.webhook_subscription.forbidden_subject_access', {
            action: descriptor.requiredAction,
            subject: descriptor.subject,
          }),
        });
      }
    }

    return stops;
  }

  /** Every stop for `scope`, judged with `abilities`. */
  async stopsFor(scope: DeliveryScope, abilities: AppAbility[]): Promise<DeliveryStop[]> {
    const stops = this.typeStops(scope.eventTypes, abilities);

    if (scope.householdId !== null) {
      // One count with a clause per ability, as the instance check runs.
      const count = await this.db.household.count({
        where: { id: scope.householdId, deletedAt: null, AND: this.householdClauses(abilities) },
      });

      if (count === 0) {
        stops.push(householdDeliveryStop(scope.householdId));
      }
    }

    return [...stops, ...(await this.instanceStops(scope, stops, abilities))];
  }

  /**
   * The abilities a write's checks run against for a stored row: the actor's,
   * and, when the user's session acts on one made through a key, that key's
   * too, as dispatch judges it (#723). The key is read as dispatch reads it,
   * so one that is deleted, disabled, expired or not the creator's own stops
   * the row. Its scopes render where the creator holds them (#266), so a
   * creator with no graph left stops it the same way.
   */
  async recordedKeyAbilities(
    row: WebhookSubscriptionWithEventTypes,
    actorAbilities: AppAbility[],
    actingKeyId: string | null,
  ): Promise<{ abilities: AppAbility[] } | { stop: DeliveryStop }> {
    // A key acting on its own webhook subscription already holds its ability.
    if (row.apiKeyId === null || row.apiKeyId === actingKeyId) {
      return { abilities: actorAbilities };
    }

    const key = (await this.permissions.loadApiKeyScopeGraphs([row.apiKeyId])).get(row.apiKeyId);
    if (!key || key.referenceId !== row.createdById) {
      return { stop: API_KEY_UNUSABLE };
    }

    const owner = await this.permissions.getUserRoleGraph(row.createdById);
    if (!owner) {
      return { stop: API_KEY_UNUSABLE };
    }

    // The session's one ability is the key owner's: reads return only the
    // acting user's own webhook subscriptions.
    const [ownerAbility] = actorAbilities;
    return { abilities: this.abilityFactory.createForApiKeyActor(owner, key, ownerAbility) };
  }

  /**
   * What stops each row, judged as dispatch judges a delivery: with the
   * creator's graph and the key the row records, never with whoever reads it.
   * A key that is missing or not the creator's own leaves nothing to judge the
   * row by, so it is the row's only stop. Keys are read in one batch, and the
   * households once per set of abilities.
   */
  async stopsForRows(rows: readonly WebhookSubscriptionWithEventTypes[]): Promise<Map<string, DeliveryStop[]>> {
    const result = new Map<string, DeliveryStop[]>();
    if (rows.length === 0) {
      return result;
    }

    const ownerIds = [...new Set(rows.map((row) => row.createdById))];
    const keyIds = [...new Set(rows.flatMap((row) => (row.apiKeyId === null ? [] : [row.apiKeyId])))];
    const [owners, keys] = await Promise.all([
      this.permissions.loadUserRoleGraphs(ownerIds),
      keyIds.length === 0 ? new Map<string, ApikeyWithScopes>() : this.permissions.loadApiKeyScopeGraphs(keyIds),
    ]);

    // Rows sharing a creator and key share their abilities.
    const groups = new Map<string, { abilities: AppAbility[]; rows: WebhookSubscriptionWithEventTypes[] }>();
    const ownerAbilities = new Map<string, AppAbility>();

    for (const row of rows) {
      const owner = owners.get(row.createdById);
      if (!owner) {
        // Every row is the reader's own, and a user under a ban, or deleted,
        // has no graph here. The request passed the actor check before that
        // landed, so refuse it as that check now would, not with a 500.
        throw new ForbiddenException(t('common.forbidden.view'));
      }

      const key = row.apiKeyId === null ? null : keys.get(row.apiKeyId);
      if (key === undefined || (key !== null && key.referenceId !== row.createdById)) {
        result.set(row.id, [API_KEY_UNUSABLE]);
        continue;
      }

      const groupKey = `${row.createdById}:${row.apiKeyId ?? ''}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = { abilities: this.abilitiesFor(owner, key, ownerAbilities), rows: [] };
        groups.set(groupKey, group);
      }

      group.rows.push(row);
    }

    for (const { abilities, rows: grouped } of groups.values()) {
      const visibleHouseholds = await this.visibleHouseholds(grouped, abilities);
      // Rows in a group share their abilities, so a record is checked once
      // per action however many of them name it.
      const visibleRecords = new Map<string, boolean>();

      for (const row of grouped) {
        const scope = this.scopeOf(row);
        const stops = this.typeStops(scope.eventTypes, abilities);

        if (scope.householdId !== null && !visibleHouseholds.has(scope.householdId)) {
          stops.push(householdDeliveryStop(scope.householdId));
        }

        result.set(row.id, [...stops, ...(await this.instanceStops(scope, stops, abilities, visibleRecords))]);
      }
    }

    return result;
  }

  /** As dispatch builds them: the creator's user ability, narrowed by the key when there is one. */
  private abilitiesFor(
    owner: UserWithRoles,
    key: ApikeyWithScopes | null,
    ownerAbilities: Map<string, AppAbility>,
  ): AppAbility[] {
    let ownerAbility = ownerAbilities.get(owner.id);
    if (!ownerAbility) {
      ownerAbility = this.abilityFactory.createForUser(owner);
      ownerAbilities.set(owner.id, ownerAbility);
    }

    return key === null ? [ownerAbility] : this.abilityFactory.createForApiKeyActor(owner, key, ownerAbility);
  }

  private async visibleHouseholds(
    rows: readonly WebhookSubscriptionWithEventTypes[],
    abilities: AppAbility[],
  ): Promise<Set<string>> {
    const ids = [...new Set(rows.flatMap((row) => (row.householdId === null ? [] : [row.householdId])))];
    if (ids.length === 0) {
      return new Set();
    }

    const visible = await this.db.household.findMany({
      where: { id: { in: ids }, deletedAt: null, AND: this.householdClauses(abilities) },
      select: { id: true },
    });

    return new Set(visible.map(({ id }) => id));
  }

  /**
   * The instance check dispatch runs, once per distinct action of the types
   * not already stopped, so a type stricter than `read` is checked for its own
   * action and a lost type isn't named twice. Always against the live row,
   * even for a type whose dispatch reads the deleted one: a subscription
   * scoped to a deleted subject has nothing left to receive. `visible` memoizes
   * the answers for one set of abilities.
   */
  private async instanceStops(
    scope: DeliveryScope,
    typeStops: readonly DeliveryStop[],
    abilities: AppAbility[],
    visible = new Map<string, boolean>(),
  ): Promise<DeliveryStop[]> {
    if (scope.resourceId === null) {
      return [];
    }

    // An unknown type is among the stopped ones, so every type left has a descriptor.
    const stopped = new Set(typeStops.map((stop) => stop.eventType));
    const actions = new Set(
      scope.eventTypes.flatMap((type) => {
        const descriptor = stopped.has(type) ? undefined : this.registry.get(type);
        return descriptor ? [descriptor.requiredAction] : [];
      }),
    );

    for (const action of actions) {
      const memoKey = `${scope.resourceType}:${scope.resourceId}:${action}`;
      let seen = visible.get(memoKey);
      if (seen === undefined) {
        seen = await this.visibility.isVisibleTo(scope.resourceType, scope.resourceId, abilities, { action });
        visible.set(memoKey, seen);
      }

      if (!seen) {
        return [
          {
            code: 'WEBHOOK_SUBSCRIPTION_INSTANCE_FORBIDDEN',
            message: t('errors.webhook_subscription.forbidden_instance', {
              resourceType: scope.resourceType,
              resourceId: scope.resourceId,
            }),
          },
        ];
      }
    }

    return [];
  }

  /**
   * Read only, whatever the types require: the household is the
   * subscription's container, not its subject, and this asks whether the
   * owner can see it at all.
   */
  private householdClauses(abilities: AppAbility[]): Prisma.HouseholdWhereInput[] {
    return abilities.map((ability) => accessibleBy(ability).ofType(ResourceType.Household));
  }

  private scopeOf(row: WebhookSubscriptionWithEventTypes): DeliveryScope {
    return {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the column is a plain string; the service writes only validated WebhookEventType values to it (#1321)
      eventTypes: row.eventTypes.map((eventType) => eventType.eventType as WebhookEventType),
      householdId: row.householdId,
      resourceId: row.resourceId,
      resourceType: row.resourceType,
    };
  }
}
