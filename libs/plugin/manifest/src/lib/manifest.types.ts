import type { z } from 'zod';
import type { PluginConsentScopeValue } from './constants.js';
import type { ManifestWarning } from './errors.js';
import type {
  pluginFeatureDeclarationSchema,
  pluginManifestSchema,
  pluginPermissionRequestSchema,
  pluginScheduleSchema,
  pluginSecretDeclarationSchema,
  pluginServerSettingsSchema,
  pluginTopicDeclarationSchema,
  pluginUnitSettingsSchema,
  pluginUpdateCheckSchema,
} from './manifest.schema.js';

export type PluginManifest = z.infer<typeof pluginManifestSchema>;
export type PluginFeatureDeclaration = z.infer<typeof pluginFeatureDeclarationSchema>;
export type PluginPermissionRequest = z.infer<typeof pluginPermissionRequestSchema>;
export type PluginTopicDeclaration = z.infer<typeof pluginTopicDeclarationSchema>;
export type PluginUpdateCheck = z.infer<typeof pluginUpdateCheckSchema>;
export type PluginSchedule = z.infer<typeof pluginScheduleSchema>;
export type PluginSecretDeclaration = z.infer<typeof pluginSecretDeclarationSchema>;
export type PluginServerSettings = z.infer<typeof pluginServerSettingsSchema>;
export type PluginUnitSettings = z.infer<typeof pluginUnitSettingsSchema>;

/**
 * What every settings part declares, whichever kind of consent unit it is
 * for: its schema and its plugin secrets (#581). The server's part and a
 * unit's part each extend it; only a unit's adds `required`.
 */
export type PluginSettingsPartBase = Pick<PluginServerSettings, 'schema' | 'secrets'>;

/** A manifest's `config`: its settings parts, each present or not (#581). */
export type PluginSettings = PluginManifest['config'];

/** Whether a check targets the plugin's own declared catalog or the core vocabulary. */
export type PermissionCheckOrigin = 'plugin' | 'core';

/**
 * A permission request with the manifest's optional `consentScope` defaulted
 * ('server' per #59) and its routing resolved: `origin` is 'plugin' when
 * the slug appears in `permissions.declares` (bare form), 'core' otherwise;
 * `canonicalSlug` is the at-rest form — the generated `plugin|<slug>|<bare>`
 * envelope for own checks, the slug as written for core checks. Grants,
 * `PluginPermission` rows, and lifecycle payloads carry `canonicalSlug`.
 */
export type NormalizedPermissionRequest = Omit<PluginPermissionRequest, 'consentScope'> & {
  readonly canonicalSlug: string;
  readonly consentScope: PluginConsentScopeValue;
  readonly origin: PermissionCheckOrigin;
};

/** One `declares[]` entry with its generated canonical form. */
export interface DeclaredPluginPermission {
  readonly bareSlug: string;
  readonly canonicalSlug: string;
}

/**
 * Successful validation output. `externalPermissionChecks` are the
 * `checks[].slug` entries outside the plugin's own namespace — their shape
 * is validated here, their EXISTENCE in the `Permission` table is an install
 * pipeline step (#59 validation step 3, DB half) that Phase C owns. Handing
 * the partition to the pipeline keeps this lib database-free.
 */
export interface PluginManifestValidationResult {
  /** Every `declares[]` entry expanded to canonical form — the install pipeline's `PluginPermission` seed input. */
  readonly declaredPermissions: readonly DeclaredPluginPermission[];

  readonly externalPermissionChecks: readonly string[];
  readonly manifest: PluginManifest;
  readonly permissionChecks: readonly NormalizedPermissionRequest[];
  readonly warnings: readonly ManifestWarning[];
}
