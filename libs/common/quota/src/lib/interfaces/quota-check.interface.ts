import type { QuotaScope } from '@bge/database';
import type { QuotaSoftOverageEvent } from './quota-events.interface';

/**
 * The scope targets a check is charged to. `Server` is implicit, so it does
 * not appear here. Supply `userId` for the user the write is charged to, and
 * `householdId` / `householdMemberId` when the write is attributed to a
 * household or a specific membership. A scope the resource declares
 * applicable but whose id is absent here is simply not evaluated, so a write
 * charged to a household alone, such as an invite's approval (#166), names no
 * user.
 */
export interface QuotaCheckContext {
  readonly householdId?: string;
  readonly householdMemberId?: string;
  readonly userId?: string;
}

/**
 * One scope's contribution to a check. `scopeId` is the concrete target the
 * limit resolved against. `exceeded` is `usage + amount > limit`.
 */
export interface QuotaConstraint {
  readonly currentUsage: bigint;
  readonly exceeded: boolean;
  readonly limit: bigint;
  readonly scope: QuotaScope;
  readonly scopeId: string;
  readonly softOverage: boolean;
}

/**
 * What both outcomes of a check carry. `softOverage` describes the *binding*
 * constraint. `constraints` is the full per-scope breakdown for callers that
 * want it.
 *
 * `softOverages` are the ready-to-emit warnings for every soft cap this call
 * crossed. `check()` emits them eagerly (read path — nothing to roll back) and
 * still returns them for observability. `consume()` does NOT emit them: it runs
 * inside the caller's transaction, so emitting there would fire for a write
 * that may still roll back. A `consume()` caller must forward these to
 * `QuotaService.emitSoftOverages(...)` AFTER its transaction commits.
 */
interface QuotaOutcome {
  readonly constraints: readonly QuotaConstraint[];
  readonly softOverage: boolean;
  readonly softOverages: readonly QuotaSoftOverageEvent[];
}

/**
 * A check that no *hard* constraint refused. `scope`, `limit` and
 * `currentUsage` describe the binding constraint, the one with least headroom,
 * and are null when no quota applied.
 */
export interface QuotaAllowance extends QuotaOutcome {
  readonly allowed: true;
  readonly currentUsage: bigint | null;
  readonly limit: bigint | null;
  readonly scope: QuotaScope | null;
}

/**
 * A check a hard constraint refused. `scope`, `limit` and `currentUsage`
 * describe the exceeded one with least headroom. A refusal always has one, so
 * none of them is null (#739).
 */
export interface QuotaRefusal extends QuotaOutcome {
  readonly allowed: false;
  readonly currentUsage: bigint;
  readonly limit: bigint;
  readonly scope: QuotaScope;
}

/** Outcome of a check. Testing `allowed` tells the two apart. */
export type QuotaCheckResult = QuotaAllowance | QuotaRefusal;
