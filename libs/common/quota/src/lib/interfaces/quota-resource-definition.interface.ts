import type { DatabaseService, Prisma, QuotaScope } from '@bge/database';
import type { QuotaResource } from '../constants/quota-resource';
import type { RollingQuotaTraits, TotalQuotaTraits } from '../constants/quota-resource-traits';

/**
 * Either the root client or an interactive-transaction client. Usage providers
 * accept one so `consume()` can re-measure under an advisory lock inside the
 * caller's transaction; `check()` passes the root client.
 */
export type QuotaExecutor = DatabaseService | Prisma.TransactionClient;

/**
 * Computes how much of a total there is for one resolved scope target.
 *
 * `scopeId` is the resolved target for `scope`: a concrete instance id for
 * User/Household/HouseholdMember, and the default sentinel ('*') for Server,
 * whose usage is the global aggregate — ignore `scopeId` in that branch.
 * Returns a non-negative bigint. Implementations branch on `scope` when a
 * resource is measured in more than one scope (e.g. storage at Server + User).
 */
export type QuotaUsageProvider = (scope: QuotaScope, scopeId: string, db?: QuotaExecutor) => Promise<bigint>;

/**
 * Measures a rolling quota for one resolved scope target (#1934). The caller
 * works out `since` from the quota's period, so a provider knows nothing of
 * periods. Both methods look at the same rows: those counted after `since`.
 */
export interface RollingUsageProvider {
  count(scope: QuotaScope, scopeId: string, since: Date, db?: QuotaExecutor): Promise<bigint>;

  /**
   * When the row at `position` was counted, from 1 for the oldest, or null
   * when fewer rows count. Once that moment is a whole period old, that row
   * and every one before it have stopped counting.
   */
  countedAt(
    scope: QuotaScope,
    scopeId: string,
    since: Date,
    position: number,
    db?: QuotaExecutor,
  ): Promise<Date | null>;
}

/**
 * A resource limited by how much of it exists. `usage` is left out while the
 * model it would measure doesn't exist: a quota can be set ahead, and checking
 * one throws rather than silently passing.
 */
export interface TotalQuotaResource extends TotalQuotaTraits {
  readonly key: QuotaResource;
  readonly usage?: QuotaUsageProvider;
}

/** A resource limited by how much of it is made over a period (#1934). */
export interface RollingQuotaResource extends RollingQuotaTraits {
  readonly key: QuotaResource;
  readonly usage: RollingUsageProvider;
}

/**
 * Code-defined description of a quota-eligible resource: its fixed facts, from
 * `QUOTA_RESOURCE_TRAITS`, and how it is measured. A check is evaluated against
 * exactly its `applicableScopes`, intersected with the scope ids in the check's
 * context.
 */
export type QuotaResourceDefinition = RollingQuotaResource | TotalQuotaResource;

/** A total that can be measured. */
export interface EnforceableTotalQuotaResource extends TotalQuotaResource {
  readonly usage: QuotaUsageProvider;
}

/** A resource that can be measured, and so enforced. `kind` says which way. */
export type EnforceableQuotaResource = EnforceableTotalQuotaResource | RollingQuotaResource;
