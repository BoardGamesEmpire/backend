import { QuotaPeriod, QuotaScope } from '@bge/database';
import type { QuotaResource } from './quota-resource';
import { isQuotaResource } from './quota-resource';

/**
 * What a quota on the resource limits: how much exists (`Total`), or how much
 * was made over a period looking back from now (`Rolling`) (#1934).
 */
export const QUOTA_KINDS = ['Total', 'Rolling'] as const;

export type QuotaKind = (typeof QUOTA_KINDS)[number];

/** What a quota's limit is a number of (#1922). */
export const QUOTA_UNITS = ['Count', 'Bytes'] as const;

export type QuotaUnit = (typeof QUOTA_UNITS)[number];

interface QuotaTraits {
  /** The scopes the resource is measured in. A quota at any other would limit nothing. */
  readonly applicableScopes: readonly QuotaScope[];

  readonly unit: QuotaUnit;
}

export interface TotalQuotaTraits extends QuotaTraits {
  readonly defaultPeriod: null;
  readonly kind: 'Total';
}

export interface RollingQuotaTraits extends QuotaTraits {
  /** The period of a quota that is set without one. */
  readonly defaultPeriod: QuotaPeriod;

  readonly kind: 'Rolling';
}

export type QuotaResourceTraits = RollingQuotaTraits | TotalQuotaTraits;

/**
 * What is fixed about each quota resource: what it limits, its unit and where
 * it applies. How it is measured is `QuotaResourceRegistry`'s, which needs a
 * database; this needs none, so a row can be read against it anywhere.
 */
export const QUOTA_RESOURCE_TRAITS = {
  household_member_count: {
    kind: 'Total',
    unit: 'Count',
    applicableScopes: [QuotaScope.Household],
    defaultPeriod: null,
  },

  // User-scoped: a webhook subscription's household is optional, its creator is not.
  webhook_subscription_count: {
    kind: 'Total',
    unit: 'Count',
    applicableScopes: [QuotaScope.User],
    defaultPeriod: null,
  },

  // Storage is charged to MediaObject.ownerId (the controlling principal, the
  // service account once media is contributed), summed per user and globally.
  // Households are share *targets*, not owners, so storage is not measured at
  // Household scope: charging share targets would count the same bytes twice.
  storage_bytes: {
    kind: 'Total',
    unit: 'Bytes',
    applicableScopes: [QuotaScope.Server, QuotaScope.User],
    defaultPeriod: null,
  },

  plugin_install_count: {
    kind: 'Total',
    unit: 'Count',
    applicableScopes: [QuotaScope.Server, QuotaScope.Household],
    defaultPeriod: null,
  },

  household_invite_count: {
    kind: 'Rolling',
    unit: 'Count',
    applicableScopes: [QuotaScope.User, QuotaScope.Household],
    defaultPeriod: QuotaPeriod.Day,
  },

  // User scope only: an event has no quotas of its own (#742).
  event_invite_count: {
    kind: 'Rolling',
    unit: 'Count',
    applicableScopes: [QuotaScope.User],
    defaultPeriod: QuotaPeriod.Day,
  },

  // Events created, by their creator and in their household (#1932).
  event_count: {
    kind: 'Rolling',
    unit: 'Count',
    applicableScopes: [QuotaScope.User, QuotaScope.Household],
    defaultPeriod: QuotaPeriod.ThirtyDays,
  },

  // Charged to the household's founder, whoever owns it now (#1931).
  household_count: {
    kind: 'Total',
    unit: 'Count',
    applicableScopes: [QuotaScope.User],
    defaultPeriod: null,
  },

  collection_entry_count: {
    kind: 'Total',
    unit: 'Count',
    applicableScopes: [QuotaScope.User],
    defaultPeriod: null,
  },
} as const satisfies Record<QuotaResource, QuotaResourceTraits>;

/** The period a rolling quota counts over: the one set on it, else its resource's default. */
export function rollingPeriod(traits: RollingQuotaTraits, stored: QuotaPeriod | null): QuotaPeriod {
  return stored ?? traits.defaultPeriod;
}

/**
 * The period a stored quota has, as enforcement reads it: null for a total,
 * and the resource's default for a rolling quota written with none. A resource
 * this version doesn't know keeps what its row says, since the column is a
 * plain string and one stray row must not fail a whole list.
 */
export function periodOf(resource: string, stored: QuotaPeriod | null): QuotaPeriod | null {
  if (!isQuotaResource(resource)) {
    return stored;
  }

  const traits: QuotaResourceTraits = QUOTA_RESOURCE_TRAITS[resource];

  return traits.kind === 'Rolling' ? rollingPeriod(traits, stored) : null;
}
