/**
 * Plugin-administration permission slugs: `manage:plugin` and every
 * `manage:plugin:*` descendant. Whoever holds one decides which plugins get
 * which authority, so no plugin may hold one: a plugin approving grants for
 * plugins, or for a later version of itself, would escalate itself.
 *
 * The manifest lib keeps the same pattern (`PLUGIN_ADMIN_PERMISSION_SLUG_PATTERN`)
 * to refuse such a request at install time, and `@bge/database` cannot import
 * it. A runtime spec holds the two equal (#1206).
 */
export const PLUGIN_ADMINISTRATION_SLUG_PATTERN = /^manage:plugin(?::|$)/;

/**
 * Whether a core permission administers plugins. A declared permission's slug
 * is enveloped (`plugin|<slug>|...`), so it never matches; the consent rules
 * for declared permissions read its bare slug themselves.
 */
export function isPluginAdministration(permission: { readonly slug: string }): boolean {
  return PLUGIN_ADMINISTRATION_SLUG_PATTERN.test(permission.slug);
}
