/**
 * Shared vocabulary for the plugin manifest (issue #59, Phase A).
 *
 * This lib is deliberately framework-free (zod + semver only) so the same
 * validator can be embedded in the `@boardgamesempire/plugin-toolkit` author
 * CLI (#84) without dragging NestJS or the generated database client along. The
 * `PluginCategory` / scope tuples below are therefore the manifest-side
 * source of truth; `@bge/plugin` asserts bijection with the Prisma enums in
 * a spec so the two surfaces cannot drift silently.
 */

/**
 * The author name, which is the first part of a plugin slug (#1102): a GitHub
 * handle in lowercase. 1–39 letters, digits and hyphens, with no hyphen at
 * either end and no two in a row. It may start with a digit, as a handle may.
 */
export const PLUGIN_AUTHOR_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/;

/**
 * A plugin slug, such as `alice.s3-storage` (#1102): the author name, a dot,
 * then the plugin's own name, which is kebab-case, 3–64 chars, and must start
 * with a letter. It has exactly one dot and at most 104 chars. Two authors can
 * use one name, and a server can run both plugins.
 */
export const PLUGIN_SLUG_PATTERN = new RegExp(`^${PLUGIN_AUTHOR_PATTERN.source.slice(1, -1)}\\.[a-z][a-z0-9-]{2,63}$`);

/** The author name of a slug that passed {@link PLUGIN_SLUG_PATTERN}: the part before its dot (#1102). */
export const pluginAuthorOf = (slug: string): string => slug.split('.', 1)[0];

/**
 * A plugin registry's own slug, such as `bge-official`: kebab-case, 3–64
 * chars, must start with a letter. It has no author part, since it only has to
 * be unique on the one server whose admin added the registry (#1102).
 */
export const PLUGIN_REGISTRY_SLUG_PATTERN = /^[a-z][a-z0-9-]{2,63}$/;

// The plugin artifact checksum pattern lives in `@boardgamesempire/plugin-contract`
// (`PLUGIN_ARTIFACT_SHA256_PATTERN`), beside the branded type it parses (#1117).

/**
 * Author names a plugin slug may NOT have (#1102): the kebab-cased suffixes of
 * the lifecycle routing keys (`PluginEvent` in
 * `@boardgamesempire/plugin-contract`). A plugin slugged `installed.digest`
 * would emit under `plugin.installed.*`, making wildcard listeners on the
 * `plugin.` prefix ambiguous between lifecycle traffic and plugin-emitted
 * domain events. The plugin's own name comes after the author name, so any of
 * these may be one. Maintained by hand here because this lib does not depend on
 * that one; the drift spec in `@bge/plugin` (`reserved-slugs.spec.ts`) asserts
 * exact equality with the `PluginEvent` vocabulary so the two cannot diverge
 * silently.
 */
export const RESERVED_PLUGIN_AUTHOR_NAMES: ReadonlySet<string> = new Set([
  'installed',
  'uninstalled',
  'config-updated',
  'update-check-completed',
  'update-pending',
  'update-approved',
  'update-rejected',
  'load-failed',
  're-consent-requested',
  'consent-given',
  'consent-refused',
  'unit-switched-on',
  'unit-switched-off',
  'updated',
  'execution-mode-changed',
]);

/** Manifest categories — mirrors the Prisma `PluginCategory` enum (bijection spec in `@bge/plugin`). */
export const PLUGIN_CATEGORIES = [
  'data-gateway',
  'notification-channel',
  'storage-driver',
  'media-integration',
  'feedback-sink',
  'analytics-sink',
  'observability',
  'backup-sink',
  'calendar-sync',
  'recommendation-engine',
  'event-hook',
] as const;
export type PluginCategoryValue = (typeof PLUGIN_CATEGORIES)[number];

/**
 * The release channels a plugin release can be published on, most settled
 * first (#1097). The order is load-bearing: `newestVersion` keeps the first of
 * equal versions, so a release on `stable` wins over the same version on
 * `beta`. A server admin switches each channel on or off; mirrors the Prisma
 * `PluginReleaseChannel` enum (mapped in `@bge/plugin`).
 */
export const PLUGIN_RELEASE_CHANNELS = ['stable', 'beta', 'dev'] as const;
export type PluginReleaseChannelValue = (typeof PLUGIN_RELEASE_CHANNELS)[number];

/**
 * The `registrySchemaVersion`s a server can read (#1097). Only a breaking
 * change to the index format adds one; a new optional field does not.
 */
export const REGISTRY_SCHEMA_VERSIONS = [1] as const;
export type RegistrySchemaVersion = (typeof REGISTRY_SCHEMA_VERSIONS)[number];

export const PLUGIN_SCOPES = ['server', 'household'] as const;
export type PluginScopeValue = (typeof PLUGIN_SCOPES)[number];

export const PLUGIN_CONSENT_SCOPES = ['server', 'household', 'user'] as const;
export type PluginConsentScopeValue = (typeof PLUGIN_CONSENT_SCOPES)[number];

/**
 * Whether a requested permission is required at household or user consent
 * scope: introducing one, or making one required, is an escalation that sends
 * each household or user that has not consented to review pending (#59). The
 * manifest validator warns on it, and the update comparison (#1093) finds the
 * same escalation between two manifests.
 */
export const isRequiredAtUnitConsentScope = (required: boolean, consentScope: PluginConsentScopeValue): boolean =>
  required && consentScope !== 'server';

/**
 * The parts of a manifest's `config`, one for each kind of consent unit
 * (#581). Each part is optional: a plugin with no part for a kind of unit has
 * no settings for it, and nothing can be written there.
 */
export const PLUGIN_SETTINGS_PARTS = ['household', 'server', 'user'] as const;
export type PluginSettingsPart = (typeof PLUGIN_SETTINGS_PARTS)[number];

/**
 * A plugin secret's name (#581): camelCase, starting with a lowercase letter,
 * so it reads as the key a plugin uses for it and can't be mistaken for a
 * path. Unique within its settings part, and never also a property of that
 * part's schema.
 */
export const PLUGIN_SECRET_NAME_PATTERN = /^[a-z][a-zA-Z0-9]*$/;

/** The longest value a plugin secret holds, in characters (#581). A value is never empty. */
export const PLUGIN_SECRET_MAX_LENGTH = 4096;

/**
 * The execution mode a manifest asks for (#197). It is the author's request
 * only: the server works out the effective mode on read, and a server admin
 * can override it.
 */
export const PLUGIN_EXECUTION_MODES = ['in-process', 'separate-process'] as const;
export type PluginExecutionModeValue = (typeof PLUGIN_EXECUTION_MODES)[number];

/**
 * Permission action verbs — mirrors the Prisma `Action` enum (drift spec in
 * `@bge/plugin`, same pattern as `PLUGIN_CATEGORIES`). Load-bearing:
 * a bare declared slug MUST lead with one of these so `PluginAbilityFactory`
 * can turn an own-namespace grant into a CASL `(action, subject)` rule
 * deterministically.
 */
export const PERMISSION_ACTION_VERBS = ['create', 'read', 'update', 'delete', 'manage'] as const;
export type PermissionActionVerb = (typeof PERMISSION_ACTION_VERBS)[number];

/**
 * Bare plugin-declared permission slug: `<action>:<subject>[:...]` —
 * an `Action` verb, then one or more core-grammar segments. Authors write
 * ONLY this form; the `plugin|<pluginSlug>|<bare>` envelope is generated
 * (`expandPluginPermissionSlug`), which deletes the Phase A prefix-
 * misspelling rejection class outright. Structural (in the zod schema and
 * therefore the published JSON Schema artifact), not semantic — the verb
 * list is configuration-independent.
 */
export const BARE_PLUGIN_PERMISSION_SLUG_PATTERN = new RegExp(
  `^(?:${PERMISSION_ACTION_VERBS.join('|')}):[a-z][a-z0-9_-]*(?::[a-z][a-z0-9_-]*)*$`,
);

/** Feature / topic / schedule identifier segments, and a queue name after its prefix: kebab-case. */
export const IDENTIFIER_PATTERN = /^[a-z][a-z0-9-]*$/;

/**
 * Dotted event names: `game.import.completed`. Every segment after the first
 * may start with a digit: a plugin's events are named `plugin.<slug>.<event>`,
 * and an author name may start with one (#1102).
 */
export const EVENT_NAME_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*$/;

/** Subscribe patterns additionally allow a trailing `.*` / `.**` wildcard segment. */
export const EVENT_SUBSCRIBE_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)*(\.\*{1,2})?$/;

/** Dotted topic names: `library.sync-completed`. */
export const TOPIC_NAME_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$/;

/** Core model names referenced by `storage.readsCore` / `storage.writesCore` (Prisma model PascalCase). */
export const CORE_MODEL_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*$/;

/**
 * A plugin-owned table as `storage.ownTables` lists it (#1856): a bare
 * snake_case name. The server builds the table's real name, which keeps two
 * plugins' tables apart (#204). PostgreSQL cuts an identifier off at 63 bytes
 * without an error, so no name here is longer.
 */
export const OWN_TABLE_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

/** Charset guard for cron fields; full parse happens at schedule registration (Phase C). */
export const CRON_FIELD_PATTERN = /^[0-9*,/\-LW?#A-Za-z]+$/;

/** Default minimum trimmed length for a permission request `reason`. */
export const DEFAULT_MIN_REASON_LENGTH = 12;

/**
 * Low-effort reason text rejected regardless of length. Kept intentionally
 * blunt — reason quality beyond this is a registry-review concern (#84),
 * not a validator concern (#60 out-of-scope note).
 */
export const LOW_EFFORT_REASON_PATTERN =
  /^(?:n\/?a|todo|tbd|test(?:ing)?|reason|because|placeholder|lorem(?:\s+ipsum)?.*|x+|\.+|-+)$/i;

/** `$id` stamped on the generated JSON Schema artifact consumed by `bge-plugin validate` (#84). */
export const PLUGIN_MANIFEST_JSON_SCHEMA_ID = 'https://boardgamesempire.dev/schemas/plugin-manifest/v1.json';

/**
 * Prefix helpers keep the namespacing rules in one place. Permission slugs
 * are deliberately absent: their envelope is GENERATED, never author-written
 * — see `plugin-permission-slug.ts`. Plugin-owned tables are absent too: a
 * manifest lists them by bare name (#1856).
 *
 * A manifest names each queue `plugin.<slug>.<queue>`, the queue part
 * kebab-case. Dots, not colons: BullMQ refuses a queue name that contains a
 * `:`, so every name the manifest validator accepts must be one BullMQ can
 * register (#462).
 *
 * Nothing registers plugin queues with BullMQ yet. Whatever wires them must
 * register each queue's full name in braces (`{plugin.<slug>.<queue>}`) so its
 * keys share one hash tag (#462). Braces alone won't pass the queue hash-tag
 * check: it reads only names it can follow to a string literal, and reports a
 * name built from the slug as unresolved. The wiring must teach the check that
 * form too, for example through one helper that builds every braced plugin
 * queue name.
 */
export const pluginQueuePrefix = (slug: string): string => `plugin.${slug}.`;
export const pluginEmitPrefix = (slug: string): string => `plugin.${slug}.`;
