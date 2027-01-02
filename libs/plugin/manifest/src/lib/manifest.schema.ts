import { z } from 'zod';
import {
  BARE_PLUGIN_PERMISSION_SLUG_PATTERN,
  CORE_MODEL_NAME_PATTERN,
  EVENT_SUBSCRIBE_PATTERN,
  IDENTIFIER_PATTERN,
  PLUGIN_CATEGORIES,
  PLUGIN_CONSENT_SCOPES,
  PLUGIN_EXECUTION_MODES,
  PLUGIN_SCOPES,
  PLUGIN_SLUG_PATTERN,
  TOPIC_NAME_PATTERN,
} from './constants.js';
import { localizedStringSchema } from './localized-string.js';

/**
 * STRUCTURAL manifest schema (issue #59 "Manifest type & JSON schema").
 *
 * Deliberately contains no `.refine()` / `.superRefine()` / `.transform()`:
 * zod refinements do not serialize into the generated JSON Schema, so any
 * rule expressed as a refinement would silently vanish from the artifact
 * published for plugin authors and `bge-plugin validate` (#84). Everything
 * JSON Schema can express (shapes, enums, patterns, bounds, strictness)
 * lives here; every cross-field or configuration-dependent rule lives in
 * the semantic pass (`manifest-validator.ts`) with a typed rejection code.
 */

export const pluginFeatureDeclarationSchema = z.strictObject({
  name: z.string().regex(IDENTIFIER_PATTERN),
  displayName: localizedStringSchema,
  description: localizedStringSchema,
});

export const pluginPermissionRequestSchema = z.strictObject({
  slug: z.string().min(3),
  required: z.boolean(),
  reason: localizedStringSchema,
  feature: z.string().regex(IDENTIFIER_PATTERN).optional(),
  /** Who must consent to grant it; defaulting to 'server' happens in the semantic pass output. */
  consentScope: z.enum(PLUGIN_CONSENT_SCOPES).optional(),
});

export const pluginTopicDeclarationSchema = z.strictObject({
  name: z.string().regex(TOPIC_NAME_PATTERN),
  displayName: localizedStringSchema,
  description: localizedStringSchema,
  scope: z.enum(PLUGIN_CONSENT_SCOPES),
  payloadSchemaVersion: z.number().int().min(1),
});

export const pluginUpdateCheckSchema = z.strictObject({
  /** Must answer from its own host and port: the server follows no redirect to another (#1099). */
  url: z.string().min(1),
  /** Clamped minimum 1h, default 24h — clamping is consumer behavior (#84), the floor is structural. */
  pollIntervalHours: z.number().int().min(1).optional(),
});

export const pluginScheduleSchema = z.strictObject({
  name: z.string().min(1),
  cron: z.string().min(9),
});

/**
 * A plugin secret one settings part declares (#581): a credential the server
 * stores encrypted, apart from the settings document, and never shows again.
 * The name's grammar, its uniqueness within the part and its clash with the
 * part's schema properties are semantic, each with its own rejection code.
 */
export const pluginSecretDeclarationSchema = z.strictObject({
  name: z.string().min(1),
  label: localizedStringSchema,
  description: localizedStringSchema.optional(),
  /** A unit whose required secret is not set needs configuration. */
  required: z.boolean(),
});

/**
 * The server's settings part (#581). No `required`: the Server switch takes
 * no settings document, since a server admin writes the server's settings on
 * their own, and the schema's own required properties and the part's required
 * secrets decide whether they fit.
 */
export const pluginServerSettingsSchema = z.strictObject({
  /** JSON Schema document for this part's settings; validated as an object, not interpreted here. */
  schema: z.record(z.string(), z.unknown()),
  secrets: z.array(pluginSecretDeclarationSchema).default(() => []),
});

/** A household's or a user's settings part (#581). */
export const pluginUnitSettingsSchema = z.strictObject({
  /** A first switch-on of a unit of this kind must bring a settings document (#581, #228). */
  required: z.boolean(),
  /** JSON Schema document for this part's settings; validated as an object, not interpreted here. */
  schema: z.record(z.string(), z.unknown()),
  secrets: z.array(pluginSecretDeclarationSchema).default(() => []),
});

export const pluginManifestSchema = z.strictObject({
  slug: z
    .string()
    .regex(
      PLUGIN_SLUG_PATTERN,
      "must be '<author>.<name>': the plugin author's GitHub handle in lowercase, a dot, then the plugin's own name",
    ),
  version: z.string().min(5),
  /** Semver RANGE — validity of the range and satisfaction against the running BGE version are semantic. */
  bgeCompat: z.string().min(1),
  category: z.enum(PLUGIN_CATEGORIES),
  scope: z.enum(PLUGIN_SCOPES),
  /** The execution mode the author asks for; the server decides the effective mode (#197). */
  executionMode: z.enum(PLUGIN_EXECUTION_MODES).optional(),
  displayName: localizedStringSchema,
  description: localizedStringSchema,
  features: z.array(pluginFeatureDeclarationSchema),
  permissions: z.strictObject({
    /**
     * BARE slugs only (`<action>:<subject>[:...]`) — the
     * `plugin|<slug>|<bare>` envelope is generated at validation/activation,
     * never author-written. Structural so the published JSON Schema artifact
     * carries the grammar for authors and `bge-plugin validate` (#84).
     */
    declares: z.array(
      z
        .string()
        .regex(
          BARE_PLUGIN_PERMISSION_SLUG_PATTERN,
          "must be a bare '<action>:<subject>' slug (Action verb first; the plugin| envelope is generated, never written)",
        ),
    ),
    checks: z.array(pluginPermissionRequestSchema),
  }),
  events: z.strictObject({
    subscribes: z.array(z.string().regex(EVENT_SUBSCRIBE_PATTERN)),
    emits: z.array(z.string().min(1)),
  }),
  topics: z.array(pluginTopicDeclarationSchema),
  network: z.strictObject({
    /**
     * The hosts the plugin may reach: each a fixed host with an optional port,
     * or the server setting that holds one (#1293, #1332). Whether an entry
     * reads as a host, or its setting can hold one, is semantic.
     */
    outboundDomains: z.array(z.union([z.string().min(1), z.strictObject({ setting: z.string().min(1) })])),
  }),
  storage: z.strictObject({
    ownTables: z.array(z.string().min(1)),
    readsCore: z.array(z.string().regex(CORE_MODEL_NAME_PATTERN)),
    writesCore: z.array(z.string().regex(CORE_MODEL_NAME_PATTERN)),
  }),
  jobs: z.strictObject({
    queues: z.array(z.string().min(1)),
    schedules: z.array(pluginScheduleSchema),
  }),
  /**
   * One optional settings part for each kind of consent unit (#581). A part
   * left out means that kind of unit has no settings. Which parts a plugin's
   * scope and requested permissions admit is semantic.
   */
  config: z
    .strictObject({
      household: pluginUnitSettingsSchema.optional(),
      server: pluginServerSettingsSchema.optional(),
      user: pluginUnitSettingsSchema.optional(),
    })
    .default(() => ({})),
  metadataSchemaVersion: z.number().int().min(1),
  updateCheck: pluginUpdateCheckSchema.optional(),
});
