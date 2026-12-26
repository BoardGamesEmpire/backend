import type { Quota } from '@bge/database';
import type { QuotaResource } from './constants/quota-resource';
import { DEFAULT_SCOPE_ID } from './constants/quota-resource';
import { periodOf } from './constants/quota-resource-traits';
import type { QuotaView } from './dto/quota-response.dto';

/**
 * Storage sentinel → public `null` (a type-level default has no instance id).
 */
export function toPublicScopeId(scopeId: string): string | null {
  return scopeId === DEFAULT_SCOPE_ID ? null : scopeId;
}

/**
 * Public `null`/absent → storage sentinel.
 */
export function toStorageScopeId(scopeId: string | null | undefined): string {
  return scopeId == null ? DEFAULT_SCOPE_ID : scopeId;
}

/**
 * DB row → wire view: bigint `limit` as string, sentinel `scopeId` as null,
 * and the period the quota is enforced over ({@link periodOf}).
 */
export function toQuotaView(quota: Quota): QuotaView {
  return {
    id: quota.id,
    scope: quota.scope,
    scopeId: toPublicScopeId(quota.scopeId),
    householdId: quota.householdId,
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma types `Quota.resource` as a plain string; quota writes accept only QuotaResource values (#1321)
    resource: quota.resource as QuotaResource,
    limit: quota.limit.toString(),
    period: periodOf(quota.resource, quota.period),
    softOverage: quota.softOverage,
    enforced: quota.enforced,
    description: quota.description,
    createdById: quota.createdById,
    updatedById: quota.updatedById,
  };
}

/**
 * {@link toQuotaView} for a household's own list (#1916). A default there is
 * the server's row, shown for its limit: the note on it and who set it are for
 * staff, on `GET /quotas`, so they are null whoever asks.
 */
export function toHouseholdQuotaView(quota: Quota): QuotaView {
  const view = toQuotaView(quota);

  return view.scopeId === null ? { ...view, description: null, createdById: null, updatedById: null } : view;
}
