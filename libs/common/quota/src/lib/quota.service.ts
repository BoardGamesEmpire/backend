import type { Quota, QuotaPeriod } from '@bge/database';
import {
  Action,
  DatabaseService,
  lockLiveHousehold,
  lockUserKeyShare,
  Prisma,
  QuotaScope,
  ResourceType,
} from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { DefaultPaginationQueryDto, PaginatedRows } from '@bge/shared';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { createHash } from 'node:crypto';
import { QuotaEvents } from './constants/quota-events.constant';
import { QUOTA_PERIOD_MS } from './constants/quota-period';
import type { QuotaResource } from './constants/quota-resource';
import { DEFAULT_SCOPE_ID } from './constants/quota-resource';
import { periodOf, rollingPeriod } from './constants/quota-resource-traits';
import type { ListQuotasQueryDto } from './dto/list-quotas.query.dto';
import type { QuotaView } from './dto/quota-response.dto';
import type { SetQuotaDto } from './dto/set-quota.dto';
import { QuotaExceededException } from './exceptions/quota-exceeded.exception';
import type {
  EnforceableQuotaResource,
  QuotaCheckContext,
  QuotaCheckResult,
  QuotaConstraint,
  QuotaExecutor,
  QuotaSoftOverageEvent,
  QuotaUpdatedEvent,
  RollingQuotaResource,
} from './interfaces';
import { toHouseholdQuotaView, toPublicScopeId, toQuotaView, toStorageScopeId } from './quota.serialization';
import { QuotaResourceRegistry } from './registry/quota-resource.registry';

/** A scope the check should evaluate, paired with its resolved concrete target. */
interface ResolvedTarget {
  readonly scope: QuotaScope;
  readonly scopeId: string;
}

/**
 * Both quota lists' order. `scopeId` comes last because `(scope, scopeId,
 * resource)` is unique, so the order is total: no two rows tie, and paging
 * neither repeats a row nor skips one (#374).
 */
const QUOTA_ORDER = [
  { scope: 'asc' },
  { resource: 'asc' },
  { scopeId: 'asc' },
] satisfies Prisma.QuotaOrderByWithRelationInput[];

/** The largest `Quota.limit` the column holds: a Postgres `bigint`'s maximum (#1920). */
const MAX_QUOTA_LIMIT = 9223372036854775807n;

/** The subset of a quota row the resolver reads. */
type QuotaRow = {
  enforced: boolean;
  limit: bigint;
  period: QuotaPeriod | null;
  scope: QuotaScope;
  scopeId: string;
  softOverage: boolean;
};

/** An enforced quota row, with the concrete target it limits here. */
interface ApplicableQuota extends ResolvedTarget {
  readonly row: QuotaRow;
}

@Injectable()
export class QuotaService {
  private readonly logger = new Logger(QuotaService.name);

  constructor(
    private readonly databaseService: DatabaseService,
    private readonly registry: QuotaResourceRegistry,
    private readonly eventEmitter: EventEmitter2,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  /**
   * Read-only headroom evaluation: reads usage live with no lock, so concurrent
   * writers can both pass against the same figure and overshoot a *hard* quota.
   * Use for fast-fail/UI; the race-free pre-write gate is `consume(...)`.
   * A caller already inside an interactive transaction passes it as
   * `executor`, so the check reads on that connection rather than taking a
   * second one from the pool while the first is held (#1251).
   */
  async check(
    resource: QuotaResource,
    amount: bigint,
    ctx: QuotaCheckContext,
    executor: QuotaExecutor = this.databaseService,
  ): Promise<QuotaCheckResult> {
    if (amount < 0n) {
      throw new BadRequestException(t('errors.quota.check_amount_negative'));
    }

    const definition = this.registry.requireEnforceable(resource);

    const targets = this.resolveTargets(definition.applicableScopes, ctx);
    if (targets.length === 0) {
      return this.unconstrained();
    }

    const applicable = await this.loadApplicable(executor, resource, targets);
    if (applicable.length === 0) {
      return this.unconstrained();
    }

    // Read path — no transaction to roll back, so warn eagerly (warn-every).
    const result = await this.evaluate(executor, definition, applicable, amount);
    this.emitSoftOverages(result.softOverages);
    return result;
  }

  /**
   * Race-free counterpart to `check()`. MUST be called inside the caller's
   * interactive transaction, and the caller MUST perform the usage-moving write
   * in that SAME transaction. Acquires a transaction-scoped advisory lock on
   * every applicable (enforced) scope — ascending by key so overlapping sets
   * lock in one order (deadlock-free) — then re-measures usage under the lock.
   * The lock is held until the transaction commits/rolls back, so two consumers
   * of the same quota serialize across measure+write and a hard one can't be
   * overshot. Limits are read just before locking; concurrent admin limit edits
   * (which don't take this lock) are out of scope, by design.
   */
  async consume(
    resource: QuotaResource,
    amount: bigint,
    ctx: QuotaCheckContext,
    tx: Prisma.TransactionClient,
  ): Promise<QuotaCheckResult> {
    if (amount < 0n) {
      throw new BadRequestException(t('errors.quota.consume_amount_negative'));
    }

    const definition = this.registry.requireEnforceable(resource);

    const targets = this.resolveTargets(definition.applicableScopes, ctx);
    if (targets.length === 0) {
      return this.unconstrained();
    }

    const applicable = await this.loadApplicable(tx, resource, targets);
    if (applicable.length === 0) {
      return this.unconstrained();
    }

    const lockKeys = [
      ...new Set(applicable.map(({ scope, scopeId }) => this.advisoryLockKey(resource, scope, scopeId))),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of lockKeys) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${key})`;
    }

    // Runs inside the caller's transaction — do NOT emit here. Any soft-overage
    // warnings ride back on `result.softOverages`; the caller emits them via
    // `emitSoftOverages` after commit, so they never fire for a rolled-back write.
    return this.evaluate(tx, definition, applicable, amount);
  }

  /**
   * Takes `amount` of the resource in the caller's transaction, or refuses
   * with 402 past a hard quota: `consume`, with its refusal thrown (#739). The
   * caller makes the write it measured next, in the same transaction, and
   * passes the soft quotas handed back to `emitSoftOverages` after commit.
   */
  async take(
    resource: QuotaResource,
    amount: bigint,
    ctx: QuotaCheckContext,
    tx: Prisma.TransactionClient,
  ): Promise<readonly QuotaSoftOverageEvent[]> {
    const result = await this.consume(resource, amount, ctx, tx);
    if (!result.allowed) {
      throw new QuotaExceededException(resource, result, amount);
    }

    return result.softOverages;
  }

  /** Enforced quota rows that apply to the targets (instance row, else type-level default). */
  private async loadApplicable(
    executor: QuotaExecutor,
    resource: QuotaResource,
    targets: ResolvedTarget[],
  ): Promise<ApplicableQuota[]> {
    const rows = await executor.quota.findMany({
      where: {
        resource,
        OR: targets.flatMap(({ scope, scopeId }) =>
          scopeId === DEFAULT_SCOPE_ID
            ? [{ scope, scopeId }]
            : [
                { scope, scopeId },
                { scope, scopeId: DEFAULT_SCOPE_ID },
              ],
        ),
      },
    });

    const applicable: ApplicableQuota[] = [];
    for (const { scope, scopeId } of targets) {
      const row = this.mostSpecific(rows, scope, scopeId);
      if (row && row.enforced) {
        applicable.push({ scope, scopeId, row });
      }
    }

    return applicable;
  }

  /**
   * Measures usage (via `executor`), builds constraints, collects soft-overage
   * warnings, and picks the binding. It does NOT emit: emission is the caller's
   * to time. `check()` emits immediately; `consume()` hands the warnings back so
   * the caller emits them after its transaction commits (see `QuotaCheckResult`).
   *
   * A rolling quota's usage is counted over its own period, back from one `now`
   * for every quota the check meets (#1934).
   */
  private async evaluate(
    executor: QuotaExecutor,
    definition: EnforceableQuotaResource,
    applicable: ApplicableQuota[],
    amount: bigint,
  ): Promise<QuotaCheckResult> {
    const now = Date.now();

    const constraints = await Promise.all(
      applicable.map(async ({ scope, scopeId, row }): Promise<QuotaConstraint> => {
        const { currentUsage, period } = await this.measure(executor, definition, { scope, scopeId, row }, now);

        return {
          scope,
          scopeId,
          limit: row.limit,
          currentUsage,
          period,
          softOverage: row.softOverage,
          exceeded: currentUsage + amount > row.limit,
        };
      }),
    );

    const softOverages = constraints
      .filter((c) => c.exceeded && c.softOverage)
      .map(
        (violation) =>
          ({
            scope: violation.scope,
            scopeId: toPublicScopeId(violation.scopeId),
            resource: definition.key,
            currentUsage: violation.currentUsage.toString(),
            attemptedAmount: amount.toString(),
            limit: violation.limit.toString(),
          }) satisfies QuotaSoftOverageEvent,
      );

    const hardViolations = constraints.filter((c) => c.exceeded && !c.softOverage);
    const binding = this.pickBinding(hardViolations.length > 0 ? hardViolations : constraints);

    const outcome = {
      scope: binding.scope,
      currentUsage: binding.currentUsage,
      limit: binding.limit,
      softOverage: binding.softOverage,
      constraints,
      softOverages,
    };

    if (hardViolations.length === 0) {
      return { ...outcome, allowed: true };
    }

    return {
      ...outcome,
      allowed: false,
      period: binding.period,
      nextPlaceAt:
        definition.kind === 'Rolling'
          ? await this.nextPlaceAt(executor, definition, hardViolations, amount, now)
          : null,
    };
  }

  /** How much of the resource one quota's target has, over the quota's period when it is rolling. */
  private async measure(
    executor: QuotaExecutor,
    definition: EnforceableQuotaResource,
    { scope, scopeId, row }: ApplicableQuota,
    now: number,
  ): Promise<Pick<QuotaConstraint, 'currentUsage' | 'period'>> {
    if (definition.kind === 'Total') {
      return { currentUsage: await definition.usage(scope, scopeId, executor), period: null };
    }

    const period = rollingPeriod(definition, row.period);
    const since = new Date(now - QUOTA_PERIOD_MS[period]);

    return { currentUsage: await definition.usage.count(scope, scopeId, since, executor), period };
  }

  /**
   * When `amount` would fit every rolling quota that refused it, if nothing
   * else is taken meanwhile (#1934). In each, enough of the oldest must stop
   * counting to make room, which the last of those does a whole period after it
   * was counted. The answer is the latest of the quotas' times: at an earlier
   * one, another quota would still refuse.
   *
   * Null when waiting can't help, because one of them is smaller than the
   * amount even when empty, or when the row it looked for stopped counting
   * since usage was read.
   */
  private async nextPlaceAt(
    executor: QuotaExecutor,
    definition: RollingQuotaResource,
    exceeded: readonly QuotaConstraint[],
    amount: bigint,
    now: number,
  ): Promise<Date | null> {
    if (exceeded.some(({ limit }) => amount > limit)) {
      return null;
    }

    let latest = now;
    for (const { scope, scopeId, currentUsage, limit, period } of exceeded) {
      const length = QUOTA_PERIOD_MS[rollingPeriod(definition, period)];
      const toLeave = Number(currentUsage + amount - limit);
      const countedAt = await definition.usage.countedAt(scope, scopeId, new Date(now - length), toLeave, executor);
      if (countedAt === null) {
        return null;
      }

      latest = Math.max(latest, countedAt.getTime() + length);
    }

    return new Date(latest);
  }

  /**
   * Emits the soft-overage warnings a `check()`/`consume()` collected.
   * `check()` calls this itself (read path). A `consume()` caller MUST call it
   * only AFTER its transaction commits — the warnings describe usage a rollback
   * would undo. No-op on an empty list.
   */
  emitSoftOverages(events: readonly QuotaSoftOverageEvent[]): void {
    for (const event of events) {
      this.eventEmitter.emit(QuotaEvents.SoftOverage, event);
    }
  }

  /** Stable signed-64-bit key for pg_advisory_xact_lock(bigint). A collision only
   *  over-serializes two unrelated quotas; it never under-locks. */
  private advisoryLockKey(resource: QuotaResource, scope: QuotaScope, scopeId: string): bigint {
    return createHash('sha1').update(`quota:${resource}:${scope}:${scopeId}`).digest().readBigInt64BE(0);
  }

  /**
   * The quotas that belong to no household: server and user quotas, and the
   * default quotas. The ceiling clips them (#515). A household's own and
   * per-member quotas are {@link getHouseholdQuotas}'s, so a household owner
   * or admin, whose only quota permission is on their household's rows, gets
   * an empty list here rather than every household they administer mixed in
   * with the server's quotas.
   *
   * One page of them, with the total for the envelope (#374). `scope` and
   * `resource` are filters beside the ceiling: they narrow what the request
   * asks for, not what the actor may see.
   */
  async getQuotas(query: ListQuotasQueryDto): Promise<PaginatedRows<QuotaView>> {
    const where: Prisma.QuotaWhereInput = {
      AND: [
        this.scopeComposer.compose(ResourceType.Quota, Action.read, { householdId: null }),
        ...(query.scope === undefined ? [] : [{ scope: query.scope }]),
        ...(query.resource === undefined ? [] : [{ resource: query.resource }]),
      ],
    };

    // One snapshot, so a quota set between the two cannot make `total`
    // disagree with the rows.
    const [rows, total] = await this.databaseService.$transaction(
      [
        this.databaseService.quota.findMany({ where, orderBy: QUOTA_ORDER, skip: query.skip, take: query.pageSize }),
        this.databaseService.quota.count({ where }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    return { rows: rows.map(toQuotaView), total };
  }

  /**
   * One page of the quotas that limit one household: every quota row bound to
   * it (its own and its members'), and the household default for each resource
   * it has no quota of its own on (#1916). Read by the household's owners and
   * admins, by staff and by the Owner.
   *
   * The instance check comes first, as on the invite list. Without it the
   * ceiling alone would answer, and a household member would get 403 at the
   * type gate (they hold no quota permission at all) while an admin of another
   * household got an empty list: the answer would depend on unrelated roles.
   *
   * Liveness comes second, as on the invite list, so only an actor who may
   * read the quotas learns that the household is gone. The route's liveness
   * guard answers first for a user session, but it passes through an actor
   * that may not read households, such as an API key scoped to quotas alone,
   * and a soft delete leaves the household's quota rows in place. The 404 is
   * the guard's own.
   *
   * The defaults sit beside the ceiling, not under it: an owner's permission
   * covers only their household's rows, and the instance check above is what
   * lets them learn the limits on it. Reading defaults any other way stays
   * with staff, on `GET /quotas`.
   */
  async getHouseholdQuotas(householdId: string, query: DefaultPaginationQueryDto): Promise<PaginatedRows<QuotaView>> {
    this.abilityService.assertCurrentActorCan(Action.read, ResourceType.Quota, { householdId });

    const live = await this.databaseService.household.count({ where: { id: householdId, deletedAt: null } });
    if (live === 0) {
      throw new NotFoundException(t('errors.household.not_found', { id: householdId }));
    }

    const own = this.scopeComposer.compose(ResourceType.Quota, Action.read, { householdId });

    // One snapshot, so a quota set between the reads can neither show a
    // default beside the household's own nor make `total` disagree.
    return this.databaseService.$transaction(
      async (tx) => {
        const where: Prisma.QuotaWhereInput = {
          OR: [own, { id: { in: await this.householdDefaultIds(tx, householdId) } }],
        };
        const rows = await tx.quota.findMany({ where, orderBy: QUOTA_ORDER, skip: query.skip, take: query.pageSize });
        const total = await tx.quota.count({ where });

        return { rows: rows.map(toHouseholdQuotaView), total };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * The household default quotas that limit this household: those on a
   * resource it has no quota of its own on. `mostSpecific` decides, as it does
   * for enforcement, so the list and a refusal name the same limit. A quota of
   * its own that is switched off still wins, and means no limit. Two rows a
   * resource at most, so the read needs no bound.
   */
  private async householdDefaultIds(executor: QuotaExecutor, householdId: string): Promise<string[]> {
    const candidates = await executor.quota.findMany({
      where: { scope: QuotaScope.Household, scopeId: { in: [householdId, DEFAULT_SCOPE_ID] } },
    });

    return [...new Set(candidates.map(({ resource }) => resource))].flatMap((resource) => {
      const applies = this.mostSpecific(
        candidates.filter((row) => row.resource === resource),
        QuotaScope.Household,
        householdId,
      );

      return applies?.scopeId === DEFAULT_SCOPE_ID ? [applies.id] : [];
    });
  }

  async setQuota(
    scope: QuotaScope,
    publicScopeId: string | null,
    resource: QuotaResource,
    dto: SetQuotaDto,
  ): Promise<QuotaView> {
    const actorId = this.abilityService.getActingUserId();

    if (!this.registry.has(resource)) {
      throw new BadRequestException(t('errors.quota.unknown_resource', { resource }));
    }

    const definition = this.registry.require(resource);
    if (!definition.applicableScopes.includes(scope)) {
      throw new BadRequestException(
        t('errors.quota.scope_not_applicable', {
          resource,
          scope,
          applicable: definition.applicableScopes.join(', '),
        }),
      );
    }

    if (dto.period !== undefined && definition.kind === 'Total') {
      throw new CodedHttpException(
        Http.BadRequest,
        'QUOTA_PERIOD_NOT_APPLICABLE',
        t('errors.quota.period_not_applicable'),
        { fields: { resource } },
      );
    }

    this.assertScopeTargetCoherent(scope, publicScopeId);

    const scopeId = toStorageScopeId(publicScopeId);

    let householdId: string | null;
    try {
      householdId = await this.resolveHouseholdId(scope, scopeId);
    } catch (error) {
      if (error instanceof NotFoundException) {
        throw new ForbiddenException(t('errors.quota.forbidden_manage'));
      }

      throw error;
    }

    const limit = dto.limit !== undefined ? this.parseLimit(dto.limit) : undefined;
    const key = { scope_scopeId_resource: { scope, scopeId, resource } };

    const patch = {
      ...(limit !== undefined ? { limit } : {}),
      ...(dto.period !== undefined ? { period: dto.period } : {}),
      ...(dto.softOverage !== undefined ? { softOverage: dto.softOverage } : {}),
      ...(dto.enforced !== undefined ? { enforced: dto.enforced } : {}),
      ...(dto.description !== undefined ? { description: dto.description } : {}),
      householdId,
      updatedById: actorId,
    } satisfies Prisma.QuotaUncheckedUpdateInput;

    // The route lets in anyone who may manage some quota, a household's owner
    // for its members' included, so ask about this one, as it would be saved,
    // before any answer that depends on its target. Those below differ by
    // whether the user exists and whether the quota does (#1919). Its id is
    // named when it exists, for a grant that covers a single quota.
    const stored = await this.databaseService.quota.findUnique({ where: key });
    const saved = { ...stored, scope, scopeId, resource, ...patch };
    if (!this.abilityService.currentActorCan(Action.manage, ResourceType.Quota, saved)) {
      throw new ForbiddenException(t('errors.quota.forbidden_manage'));
    }

    const quota = await this.databaseService.$transaction(async (tx) => {
      // Deleting an account locks its user's row, then reaches the quotas they
      // created or changed. The row written below names the actor, so taking the
      // quota first would leave the two waiting on each other (#1919).
      await lockUserKeyShare(tx, actorId);

      // A user's quota has no foreign key to them, so nothing else refuses one
      // for a user who isn't there. Held until the commit, so their account
      // can't be deleted, with the quotas it has, while this adds another. The
      // answer is the one below: forbidden, never a 404.
      if (scope === QuotaScope.User && scopeId !== DEFAULT_SCOPE_ID) {
        await lockUserKeyShare(tx, scopeId);

        if ((await tx.user.findUnique({ where: { id: scopeId }, select: { id: true } })) === null) {
          throw new ForbiddenException(t('errors.quota.forbidden_manage'));
        }
      }

      // A quota bound to a household is that household's state. Resolution
      // above read it live without a lock, so a soft-delete can commit before
      // the write (#552); the share lock waits out one in flight and reports
      // one that committed. The answer is resolution's own: a missing target
      // is forbidden, never a 404, so the endpoint is no existence oracle.
      if (householdId !== null && !(await lockLiveHousehold(tx, householdId))) {
        throw new ForbiddenException(t('errors.quota.forbidden_manage'));
      }

      let row: Quota;
      if (limit !== undefined) {
        row = await tx.quota.upsert({
          where: key,
          update: patch,
          create: {
            scope,
            scopeId,
            resource,
            limit,
            period: definition.kind === 'Rolling' ? rollingPeriod(definition, dto.period ?? null) : null,
            softOverage: dto.softOverage ?? false,
            enforced: dto.enforced ?? true,
            description: dto.description ?? null,
            householdId,
            createdById: actorId,
            updatedById: actorId,
          },
        });
      } else {
        const existing = await tx.quota.findUnique({ where: key, select: { id: true } });
        if (!existing) {
          throw new BadRequestException(t('errors.quota.limit_required'));
        }

        row = await tx.quota.update({ where: { id: existing.id }, data: patch });
      }

      const authorized = await tx.quota.count({
        where: {
          id: row.id,
          // eslint-disable-next-line no-restricted-syntax -- authorizes the one row just written, not a collection read
          AND: this.abilityService.getCurrentResourceConditions(ResourceType.Quota, Action.manage),
        },
      });

      if (authorized === 0) {
        throw new ForbiddenException(t('errors.quota.forbidden_manage'));
      }

      return row;
    });

    this.eventEmitter.emit(QuotaEvents.Updated, {
      scope,
      scopeId: publicScopeId,
      householdId,
      resource,
      limit: quota.limit.toString(),
      period: periodOf(resource, quota.period),
      softOverage: quota.softOverage,
      enforced: quota.enforced,
    } satisfies QuotaUpdatedEvent);

    this.logger.debug(`Quota set: ${resource} @ ${scope}/${scopeId} = ${quota.limit} by ${actorId}`);

    return toQuotaView(quota);
  }

  private resolveTargets(applicableScopes: readonly QuotaScope[], ctx: QuotaCheckContext): ResolvedTarget[] {
    const targets: ResolvedTarget[] = [];
    for (const scope of applicableScopes) {
      switch (scope) {
        case QuotaScope.Server: {
          targets.push({ scope, scopeId: DEFAULT_SCOPE_ID });
          break;
        }

        case QuotaScope.User: {
          if (ctx.userId) {
            targets.push({ scope, scopeId: ctx.userId });
          }

          break;
        }

        case QuotaScope.Household: {
          if (ctx.householdId) {
            targets.push({ scope, scopeId: ctx.householdId });
          }

          break;
        }

        case QuotaScope.HouseholdMember: {
          if (ctx.householdMemberId) {
            targets.push({ scope, scopeId: ctx.householdMemberId });
          }

          break;
        }
      }
    }

    return targets;
  }

  /** Instance row for the target, else the type-level default row, else undefined. */
  private mostSpecific<TRow extends QuotaRow>(
    rows: readonly TRow[],
    scope: QuotaScope,
    scopeId: string,
  ): TRow | undefined {
    return (
      rows.find((row) => row.scope === scope && row.scopeId === scopeId) ??
      rows.find((row) => row.scope === scope && row.scopeId === DEFAULT_SCOPE_ID)
    );
  }

  /** Least-headroom constraint (limit − usage) — the one that "binds". */
  private pickBinding(pool: QuotaConstraint[]): QuotaConstraint {
    return pool.reduce((tightest, candidate) =>
      candidate.limit - candidate.currentUsage < tightest.limit - tightest.currentUsage ? candidate : tightest,
    );
  }

  private assertScopeTargetCoherent(scope: QuotaScope, publicScopeId: string | null): void {
    if (scope === QuotaScope.Server && publicScopeId !== null) {
      throw new BadRequestException(t('errors.quota.server_no_target'));
    }
  }

  private async resolveHouseholdId(scope: QuotaScope, scopeId: string): Promise<string | null> {
    if (scopeId === DEFAULT_SCOPE_ID) {
      return null;
    }

    switch (scope) {
      case QuotaScope.Household: {
        const household = await this.databaseService.household.findUnique({
          where: { id: scopeId, deletedAt: null },
          select: { id: true },
        });

        if (!household) {
          throw new NotFoundException(t('errors.quota.household_not_found', { scopeId }));
        }

        return scopeId;
      }

      case QuotaScope.HouseholdMember: {
        // Member rows survive a household's soft delete, so the member alone
        // does not say the household is live.
        const member = await this.databaseService.householdMember.findUnique({
          where: { id: scopeId, household: { deletedAt: null } },
          select: { householdId: true },
        });

        if (!member) {
          throw new NotFoundException(t('errors.quota.household_member_not_found', { scopeId }));
        }

        return member.householdId;
      }

      default: {
        return null;
      }
    }
  }

  /** Parse a decimal-string limit to a non-negative bigint; 400 on anything else. */
  private parseLimit(raw: string): bigint {
    if (!/^\d+$/.test(raw)) {
      throw new BadRequestException(t('errors.quota.limit_invalid', { raw }));
    }

    const limit = BigInt(raw);

    // A larger value would fail at the database as a server error (#1920).
    if (limit > MAX_QUOTA_LIMIT) {
      const max = MAX_QUOTA_LIMIT.toString();
      throw new CodedHttpException(
        Http.BadRequest,
        'QUOTA_LIMIT_TOO_LARGE',
        t('errors.quota.limit_too_large', { max }),
        { fields: { max } },
      );
    }

    return limit;
  }

  private unconstrained(): QuotaCheckResult {
    return {
      allowed: true,
      scope: null,
      currentUsage: null,
      limit: null,
      softOverage: false,
      constraints: [],
      softOverages: [],
    };
  }
}
