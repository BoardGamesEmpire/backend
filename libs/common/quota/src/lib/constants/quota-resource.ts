/**
 * Code-side quota resource taxonomy. The DB column `Quota.resource` is a plain
 * string; this union is the source of truth for which keys are valid, validated
 * at the API boundary and resolved against the `QuotaResourceRegistry`.
 *
 * Adding a resource starts with a key here. The compiler then asks for its
 * facts in `QUOTA_RESOURCE_TRAITS` and its message in `QuotaExceededException`;
 * the registry's definition, which measures it, is checked by its spec.
 */
export const QUOTA_RESOURCES = [
  'household_member_count',
  'webhook_subscription_count',
  'storage_bytes',
  'plugin_install_count',
  'household_invite_count',
  'event_invite_count',
  'event_count',
  'household_count',
  'collection_entry_count',
] as const;

export type QuotaResource = (typeof QUOTA_RESOURCES)[number];

export function isQuotaResource(value: string): value is QuotaResource {
  const resources: readonly string[] = QUOTA_RESOURCES;

  return resources.includes(value);
}

/**
 * Sentinel `scopeId` for a type-level default (and the single `Server` row).
 * The DB stores this; the service treats `scopeId === null` as the default at
 * every public surface and maps to/from this value at the DB boundary.
 */
export const DEFAULT_SCOPE_ID = '*';
