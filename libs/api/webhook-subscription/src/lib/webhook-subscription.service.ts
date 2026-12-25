import {
  Action,
  DatabaseService,
  isPrismaDependentRecordNotFoundError,
  lockLiveHousehold,
  Prisma,
  ResourceType,
  WebhookSubscriptionStatus,
} from '@bge/database';
import { I18nMessage, t } from '@bge/i18n';
import type { AppAbility } from '@bge/permissions';
import { AbilityService, resolveScopeSubjectId, ScopeComposer } from '@bge/permissions';
import type { QuotaSoftOverageEvent } from '@bge/quota';
import { QuotaExceededException, QuotaService, WEBHOOK_SUBSCRIPTION_OFF } from '@bge/quota';
import { EncryptionService } from '@bge/services';
import type { WebhookEventType } from '@bge/webhooks';
import { CreateWebhookSubscriptionDto, UpdateWebhookSubscriptionDto, WebhookEventRegistry } from '@bge/webhooks';
import { subject } from '@casl/ability';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { DeliveryScope, DeliveryStop, WebhookSubscriptionWithEventTypes } from './webhook-delivery-judge';
import { deliveryStopRefusal, householdDeliveryStop, WebhookDeliveryJudge } from './webhook-delivery-judge';

const SECRET_PREFIX = 'whsec_';

/**
 * Placeholder returned in the `secret` field on reads. The stored secret is
 * encrypted at rest and the plaintext is revealed exactly once — at create, and
 * when rotated via update. Every other path returns this sentinel so the
 * ciphertext never leaves the service and stale plaintext is never re-served.
 */
export const WEBHOOK_SECRET_REDACTED = '__redacted__';

/**
 * A webhook subscription as the API returns it: the secret redacted, unless
 * this response reveals it, and what stops its deliveries, worked out when it
 * is read (#727). An empty `deliveryStoppedBy` means nothing does. It is
 * `null` only on a write's answer whose judgment failed after the write
 * committed; a read works it out again.
 */
export type PresentedWebhookSubscription = WebhookSubscriptionWithEventTypes & {
  deliveryStoppedBy: DeliveryStop[] | null;
};

@Injectable()
export class WebhookSubscriptionService {
  private readonly logger = new Logger(WebhookSubscriptionService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly registry: WebhookEventRegistry,
    private readonly encryption: EncryptionService,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
    private readonly quotas: QuotaService,
    private readonly judge: WebhookDeliveryJudge,
  ) {}

  /**
   * Creates a subscription owned by the acting user. The subscription is a
   * standing grant: we verify at create that the creator can currently take
   * each requested event type's `requiredAction` (`read` unless the descriptor
   * says otherwise) on its subject, and — when scoped — on the named instance,
   * and that they can read the named household. This is the coarse gate;
   * per-event instance authorization still runs at dispatch, so this rejects
   * only subscriptions the creator could never legitimately receive (including
   * a user a direct permission denies, #87).
   *
   * The signing secret is stored encrypted (`EncryptionService`) and returned
   * in plaintext exactly once, here — the caller cannot retrieve it again.
   *
   * A webhook subscription made through an API key records that key, and
   * dispatch holds it to the key's scope as well as its creator's (#723).
   *
   * Each subscription that is on counts against its creator's
   * `webhook_subscription_count` quota (#1253): 402 past a hard quota, and a
   * soft quota's warning only after the insert commits.
   */
  async create(dto: CreateWebhookSubscriptionDto): Promise<PresentedWebhookSubscription> {
    const userId = this.abilityService.getActingUserId();
    const abilities = this.requireAbilities(t('errors.webhook_subscription.forbidden_create'));

    // The route's type check asks only whether some subscription may be
    // managed. `manage` covers create, so ask it of the row this writes: an API
    // key whose scope is pinned to one subscription names a row that exists,
    // never the new one, and so may not create another (#1418).
    const written = subject(ResourceType.WebhookSubscription, { createdById: userId });
    if (!abilities.every((ability) => ability.can(Action.manage, written))) {
      throw new ForbiddenException(t('errors.webhook_subscription.forbidden_create'));
    }

    this.assertTypesMatchResource(dto.eventTypes, dto.resourceType);
    await this.assertDelivers(
      {
        eventTypes: dto.eventTypes,
        householdId: dto.householdId ?? null,
        resourceId: dto.resourceId ?? null,
        resourceType: dto.resourceType,
      },
      abilities,
    );

    const apiKeyId = this.abilityService.getActingApiKeyId();
    const plaintextSecret = dto.secret ?? this.generateSecret();
    const secret = this.encryption.encrypt(plaintextSecret);
    const householdId = dto.householdId;

    const { created, softOverages } = await this.db.$transaction(async (tx) => {
      // The readability check above saw the household live but locked nothing,
      // so a soft-delete can commit before the insert lands (#552). The share
      // lock waits out one in flight and reports one that committed. Its
      // answer is the check's own 403: a request that loses the race reads
      // like one that arrived just after the delete.
      if (householdId && !(await lockLiveHousehold(tx, householdId))) {
        throw deliveryStopRefusal(householdDeliveryStop(householdId));
      }

      const softOverages = await this.takeQuotaPlace(userId, tx);

      const subscription = await tx.webhookSubscription.create({
        data: {
          url: dto.url,
          secret,
          resourceType: dto.resourceType,
          resourceId: dto.resourceId ?? null,
          household: householdId ? { connect: { id: householdId } } : undefined,
          status: WebhookSubscriptionStatus.Active,
          createdBy: { connect: { id: userId } },
          apiKeyId,
          eventTypes: {
            create: dto.eventTypes.map((eventType) => ({ eventType })),
          },
        },
        include: { eventTypes: true },
      });

      return { created: subscription, softOverages };
    });

    this.quotas.emitSoftOverages(softOverages);
    this.logger.debug(`Created webhook subscription ${created.id} for user ${userId} on ${created.resourceType}`);

    return this.reveal(await this.presentWritten(created), plaintextSecret);
  }

  /**
   * Lists the acting user's own subscriptions (excluding soft-deleted),
   * secrets redacted.
   *
   * The scope is the acting user's live subscriptions, and the ceiling clips
   * it (#515). For a session the two coincide. For an API key they don't: a
   * key scoped to one subscription carries a ceiling of that one row, and
   * without it the list answered with every subscription the key's owner has.
   *
   * `resolveScopeSubjectId` refuses `plugin`, `system` and `external` actors:
   * "my subscriptions" has no meaning without a user, and the refusal must
   * never soften into an empty list. PROVISIONAL — #395.
   */
  async list(): Promise<PresentedWebhookSubscription[]> {
    const userId = resolveScopeSubjectId(this.abilityService);
    const subscriptions = await this.db.webhookSubscription.findMany({
      where: this.scopeComposer.compose(ResourceType.WebhookSubscription, Action.read, {
        createdById: userId,
        deletedAt: null,
      }),
      include: { eventTypes: true },
      orderBy: { createdAt: 'desc' },
    });
    return this.present(subscriptions);
  }

  /**
   * One of the acting user's live subscriptions, clipped by the `read` ceiling
   * (#590), so an API key reads only the subscriptions its scope names.
   */
  async getById(id: string): Promise<PresentedWebhookSubscription> {
    const [presented] = await this.present([await this.findOwn(id)]);

    return presented;
  }

  /**
   * The row {@link getById} reads, as stored. Every write reads through here
   * first, which makes a refused write's 403 mean the row exists and the
   * actor may read it.
   *
   * The subject comes from `resolveScopeSubjectId`, as the list's does, so the
   * by-id routes refuse a userless actor exactly as the list does and #395
   * moves both at once.
   */
  private async findOwn(id: string): Promise<WebhookSubscriptionWithEventTypes> {
    const userId = resolveScopeSubjectId(this.abilityService);
    const subscription = await this.db.webhookSubscription.findFirst({
      where: {
        id,
        createdById: userId,
        deletedAt: null,
        // eslint-disable-next-line no-restricted-syntax -- single-row fetch by id, not a collection read
        AND: this.abilityService.getCurrentResourceConditions(ResourceType.WebhookSubscription, Action.read),
      },
      include: { eventTypes: true },
    });

    if (!subscription) {
      throw new NotFoundException(t('errors.webhook_subscription.not_found', { id }));
    }

    return subscription;
  }

  /**
   * Updates the mutable subset. Scope (`resourceType`/`resourceId`/
   * `householdId`) is immutable; changing `eventTypes` re-runs the subject
   * check, and the instance check on a scoped subscription, because a new type
   * can require a stricter action than the ones it replaces. Rotating the
   * secret re-encrypts and reveals the new plaintext once (same contract as
   * create); otherwise the secret is redacted on the way out. The checks run
   * against the recorded key too ({@link withRecordedKey}).
   */
  async update(id: string, dto: UpdateWebhookSubscriptionDto): Promise<PresentedWebhookSubscription> {
    if (Object.keys(dto).length === 0) {
      throw new BadRequestException(t('common.at_least_one_field'));
    }

    const existing = await this.getWritable(id);

    if (dto.eventTypes) {
      const abilities = await this.withRecordedKey(
        existing,
        this.requireAbilities(t('errors.webhook_subscription.forbidden_change_events')),
      );

      this.assertTypesMatchResource(dto.eventTypes, existing.resourceType);
      // The household can't change, so only the types and the record are
      // checked again.
      await this.assertDelivers(
        {
          eventTypes: dto.eventTypes,
          householdId: null,
          resourceId: existing.resourceId,
          resourceType: existing.resourceType,
        },
        abilities,
      );
    }

    const rotatedSecret = dto.secret;
    const updated = await this.writeScoped(
      id,
      Action.update,
      {
        url: dto.url,
        secret: rotatedSecret !== undefined ? this.encryption.encrypt(rotatedSecret) : undefined,
      },
      // `@IsOptional()` lets `null` through validation; null leaves the event types alone.
      { eventTypes: dto.eventTypes ?? undefined },
    );

    const presented = await this.presentWritten(updated);

    return rotatedSecret !== undefined ? this.reveal(presented, rotatedSecret) : presented;
  }

  /**
   * Owner-initiated disable. Distinct status from failure auto-disable.
   */
  async disable(id: string): Promise<PresentedWebhookSubscription> {
    await this.getWritable(id);

    const updated = await this.writeScoped(id, Action.update, {
      status: WebhookSubscriptionStatus.Disabled,
      disabledAt: new Date(),
    });

    return this.presentWritten(updated);
  }

  /**
   * Re-activates a Disabled/Failed subscription: resets the failure counter and
   * re-runs the *full* create-time authorization — subject grant plus the
   * instance/household scope checks — since the creator's access may have
   * narrowed while the subscription was down. (Dispatch re-gates every subject
   * regardless, but re-activation should not silently restore a scope the
   * creator can no longer reach.) The checks run against the recorded key too
   * ({@link withRecordedKey}).
   *
   * A subscription that is off takes no place in its creator's
   * `webhook_subscription_count` quota, so turning it back on takes one: 402
   * when the quota is already full, and a soft quota's warning only after the
   * write commits (#1253). One already on is counted, and takes nothing more.
   */
  async reactivate(id: string): Promise<PresentedWebhookSubscription> {
    const actorAbilities = this.requireAbilities(t('errors.webhook_subscription.forbidden_reactivate'));

    const existing = await this.getWritable(id);
    const abilities = await this.withRecordedKey(existing, actorAbilities);
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- the column is a plain string; this service writes only validated WebhookEventType values to it (#1321)
    const types = existing.eventTypes.map((row) => row.eventType as WebhookEventType);

    await this.assertDelivers(
      {
        eventTypes: types,
        householdId: existing.householdId,
        resourceId: existing.resourceId,
        resourceType: existing.resourceType,
      },
      abilities,
    );

    const { updated, softOverages } = await this.db.$transaction(async (tx) => {
      // Whether this takes a place is decided under the quota's lock, from the
      // status read again after it: decided from the read above, a disable that
      // committed meanwhile freed the place, a create took it, and this write
      // turned the row on uncounted (#1967). Consuming nothing takes the lock;
      // its answer is ignored, since a row that stays on takes no place even
      // when usage is already past a lowered limit.
      await this.quotas.consume('webhook_subscription_count', 0n, { userId: existing.createdById }, tx);
      const current = await tx.webhookSubscription.findUnique({ where: { id }, select: { status: true } });
      const takesPlace = current !== null && WEBHOOK_SUBSCRIPTION_OFF.includes(current.status);
      const softOverages = takesPlace ? await this.takeQuotaPlace(existing.createdById, tx) : [];
      const updated = await this.writeScoped(
        id,
        Action.update,
        { status: WebhookSubscriptionStatus.Active, consecutiveFailures: 0, disabledAt: null },
        { tx },
      );

      return { updated, softOverages };
    });

    this.quotas.emitSoftOverages(softOverages);

    return this.presentWritten(updated);
  }

  /**
   * Soft delete. The deleted row has no deliveries left to stop, so it is
   * returned without `deliveryStoppedBy` (#727).
   */
  async remove(id: string): Promise<WebhookSubscriptionWithEventTypes> {
    await this.getWritable(id);
    const updated = await this.writeScoped(id, Action.delete, {
      deletedAt: new Date(),
      status: WebhookSubscriptionStatus.Disabled,
    });

    return this.redact(updated);
  }

  /**
   * {@link findOwn}, before a write. A write through an API key may change
   * only a webhook subscription made through that key, not one the user's
   * session or another key made (#723). Its refusal has its own message, so a
   * client can tell it from a missing permission.
   */
  private async getWritable(id: string): Promise<WebhookSubscriptionWithEventTypes> {
    const existing = await this.findOwn(id);
    const apiKeyId = this.abilityService.getActingApiKeyId();

    if (apiKeyId !== null && existing.apiKeyId !== apiKeyId) {
      throw new ForbiddenException(t('errors.webhook_subscription.forbidden_other_key'));
    }

    return existing;
  }

  /**
   * The abilities a webhook subscription's checks run against: the actor's,
   * and, when the user's session acts on one made through a key, that key's
   * too, as dispatch judges it (#723). Without the key, the session could
   * reactivate one whose key is gone, or add an event type the key can't
   * reach, and get a 200 for a webhook subscription that never delivers. The
   * key is read as dispatch reads it, so one that is deleted, disabled,
   * expired or not the creator's own is refused.
   *
   * The key's scopes render where its creator holds them (#266), so its
   * ability is built from the creator's graph. A creator with no graph left
   * gives the key nowhere to render, and is refused the same way.
   */
  private async withRecordedKey(
    existing: WebhookSubscriptionWithEventTypes,
    abilities: AppAbility[],
  ): Promise<AppAbility[]> {
    const judged = await this.judge.recordedKeyAbilities(existing, abilities, this.abilityService.getActingApiKeyId());
    if ('stop' in judged) {
      throw deliveryStopRefusal(judged.stop);
    }

    return judged.abilities;
  }

  /**
   * Takes one place in `userId`'s `webhook_subscription_count` quota (#1253),
   * or refuses with 402. It runs under the quota's lock in `tx`, the
   * transaction of the write that turns a subscription on, so two writes can't
   * both take the last place. Returns the soft quotas it passed, for the
   * caller to warn of once `tx` commits.
   */
  private async takeQuotaPlace(
    userId: string,
    tx: Prisma.TransactionClient,
  ): Promise<readonly QuotaSoftOverageEvent[]> {
    const decision = await this.quotas.consume('webhook_subscription_count', 1n, { userId }, tx);
    if (!decision.allowed) {
      throw new QuotaExceededException(
        // eslint-disable-next-line no-restricted-syntax -- quota metric key, not user copy; QuotaExceededException localizes its message in @bge/quota
        'webhook_subscription_count',
        decision.scope!,
        decision.limit!,
        decision.currentUsage!,
        1n,
      );
    }

    return decision.softOverages;
  }

  /**
   * Writes one subscription through `action`'s ceiling (#590). The type gate
   * on the route and the read in `getById` both pass for an actor who may read
   * the row but not change it, such as an API key with `read` on every
   * subscription and `manage` on one, so the write has to carry the ceiling
   * itself.
   *
   * A write through an API key also matches only that key's own webhook
   * subscriptions, as {@link getWritable} has already checked, so the reach a
   * webhook subscription recorded at creation never changes (#723). A write
   * through the user's session is not limited by key and leaves the recorded
   * key alone.
   *
   * The write requires a live row. So a write that matches nothing (P2025)
   * has three causes: the ceiling, the key filter, or a delete that committed
   * after the request's first check. That check, run again, tells them apart,
   * and is conclusive because nothing restores a deleted webhook
   * subscription: a deleted row answers 404, as a request arriving after the
   * delete would. One that passes it again was refused by the ceiling: 403
   * (#767).
   *
   * Postgres re-checks that requirement for a write queued behind a delete
   * only when it sits in the UPDATE itself. A Prisma update with nested
   * writes doesn't keep it there: it reads the row's id through the filter,
   * runs the nested writes, then updates by id alone. So `eventTypes` are
   * replaced in a transaction of their own, after a guarded UPDATE of the
   * row, which is the statement that waits for the delete and re-checks it.
   * The UPDATE sets `updatedAt` itself, since a PATCH of the event types alone
   * names no column, and Prisma skips the UPDATE of a patch that names none.
   *
   * A write that must commit with something else, such as the quota place a
   * reactivation takes (#1253), runs in the caller's `tx`. Such a write can't
   * replace event types, which take a transaction of their own.
   */
  private async writeScoped(
    id: string,
    action: typeof Action.update | typeof Action.delete,
    data: Prisma.WebhookSubscriptionUpdateInput,
    options: { eventTypes?: readonly string[] } | { tx: Prisma.TransactionClient } = {},
  ): Promise<WebhookSubscriptionWithEventTypes> {
    const tx = 'tx' in options ? options.tx : undefined;
    const eventTypes = 'eventTypes' in options ? options.eventTypes : undefined;
    const apiKeyId = this.abilityService.getActingApiKeyId();
    const where: Prisma.WebhookSubscriptionWhereUniqueInput = {
      id,
      deletedAt: null,
      // eslint-disable-next-line no-restricted-syntax -- single-row write by id, not a collection read
      AND: this.abilityService.getCurrentResourceConditions(ResourceType.WebhookSubscription, action),
      ...(apiKeyId !== null && { apiKeyId }),
    };

    try {
      if (eventTypes === undefined) {
        return await (tx ?? this.db).webhookSubscription.update({ where, data, include: { eventTypes: true } });
      }

      return await this.db.$transaction(async (tx) => {
        await tx.webhookSubscription.update({ where, data: { ...data, updatedAt: new Date() }, select: { id: true } });
        await tx.webhookSubscriptionEventType.deleteMany({ where: { subscriptionId: id } });
        await tx.webhookSubscriptionEventType.createMany({
          data: eventTypes.map((eventType) => ({ subscriptionId: id, eventType })),
        });

        return tx.webhookSubscription.findUniqueOrThrow({ where: { id }, include: { eventTypes: true } });
      });
    } catch (error) {
      if (isPrismaDependentRecordNotFoundError(error)) {
        await this.getWritable(id);

        this.logger.warn(`Refused ${action} on webhook subscription ${id}: outside the actor's ceiling`);
        throw new ForbiddenException(
          t(action === Action.delete ? 'common.forbidden.delete' : 'common.forbidden.update'),
        );
      }

      throw error;
    }
  }

  /**
   * Resolves the acting principal's abilities for the imperative `.can()` /
   * `accessibleBy` checks below. An empty set must fail loudly: `[].every()` is
   * vacuously true, so without this guard a principal with no abilities would
   * *pass* the subject checks.
   */
  private requireAbilities(message: I18nMessage): AppAbility[] {
    const abilities = this.abilityService.getCurrentAbilities();
    if (abilities.length === 0) {
      throw new ForbiddenException(message);
    }

    return abilities;
  }

  private assertTypesMatchResource(types: readonly WebhookEventType[], resourceType: ResourceType): void {
    for (const type of types) {
      const descriptor = this.registry.get(type);
      if (!descriptor) {
        throw new BadRequestException(t('errors.webhook_subscription.unknown_event_type', { type }));
      }

      if (descriptor.subject !== resourceType) {
        throw new BadRequestException(
          t('errors.webhook_subscription.event_type_resource_mismatch', { type, resourceType }),
        );
      }
    }
  }

  /**
   * Refuses a write with the first thing that would stop the subscription's
   * deliveries, coded as the reads report it (#727).
   */
  private async assertDelivers(scope: DeliveryScope, abilities: AppAbility[]): Promise<void> {
    const [stop] = await this.judge.stopsFor(scope, abilities);
    if (stop) {
      throw deliveryStopRefusal(stop);
    }
  }

  /**
   * Swaps the stored ciphertext for the one-time plaintext on the returned record.
   */
  private reveal<T extends WebhookSubscriptionWithEventTypes>(subscription: T, plaintextSecret: string): T {
    return { ...subscription, secret: plaintextSecret };
  }

  /** Redacts each row and says what stops its deliveries, judged in one pass (#727). */
  private async present(
    subscriptions: readonly WebhookSubscriptionWithEventTypes[],
  ): Promise<PresentedWebhookSubscription[]> {
    const stops = await this.judge.stopsForRows(subscriptions);

    return subscriptions.map((subscription) => ({
      ...this.redact(subscription),
      deliveryStoppedBy: stops.get(subscription.id) ?? [],
    }));
  }

  /**
   * {@link present} for the row a write just committed. Judged as a read
   * judges it, not taken from the write's checks: those ran with the
   * request's cached abilities, while reads and dispatch rebuild the
   * creator's from the database (#727). A judgment that fails here can't undo
   * the write, so it answers with `deliveryStoppedBy: null` rather than an
   * error, which would tell the client a committed write failed, and lose a
   * secret that was revealed only in this answer.
   */
  private async presentWritten(subscription: WebhookSubscriptionWithEventTypes): Promise<PresentedWebhookSubscription> {
    try {
      const [presented] = await this.present([subscription]);

      return presented;
    } catch (error) {
      this.logger.warn(
        `Could not judge webhook subscription ${subscription.id} after a write committed: ` +
          (error instanceof Error ? error.message : String(error)),
      );

      return { ...this.redact(subscription), deliveryStoppedBy: null };
    }
  }

  /**
   * Replaces the stored ciphertext with the redaction sentinel on the returned record.
   */
  private redact(subscription: WebhookSubscriptionWithEventTypes): WebhookSubscriptionWithEventTypes {
    return { ...subscription, secret: WEBHOOK_SECRET_REDACTED };
  }

  private generateSecret(): string {
    return `${SECRET_PREFIX}${randomBytes(32).toString('base64url')}`;
  }
}
