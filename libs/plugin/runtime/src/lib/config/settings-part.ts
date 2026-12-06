import type { PluginManifest, PluginSettingsPart } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_SETTINGS_PARTS } from '@boardgamesempire/plugin-manifest';
import { PluginSettingsPartMissingError } from './config-schema.errors';
import type { PluginConfigSchemaService, PluginConfigValidationInput } from './plugin-config-schema.service';

/** What `PluginConfigSchemaService` compiles for one settings part: the plugin, its version, the part's schema. */
export type PluginSettingsSchemaTarget = Omit<PluginConfigValidationInput, 'config'>;

/**
 * The schema target of one settings part of the manifest (#581), or `null`
 * when the manifest leaves that part out. Every reader and writer of a part
 * builds its target here, so none can judge one part by another's schema.
 */
export function settingsSchemaTargetOf(
  manifest: PluginManifest,
  part: PluginSettingsPart,
): PluginSettingsSchemaTarget | null {
  const settings = manifest.config[part];

  return settings === undefined ? null : { slug: manifest.slug, version: manifest.version, schema: settings.schema };
}

/**
 * The schema target a settings write validates against (#581). A write to a
 * part the manifest leaves out is refused with
 * `PluginSettingsPartMissingError`: that kind of consent unit has no settings,
 * so nothing it sends could be valid.
 */
export function writableSettingsSchemaTargetOf(
  manifest: PluginManifest,
  part: PluginSettingsPart,
): PluginSettingsSchemaTarget {
  const target = settingsSchemaTargetOf(manifest, part);

  if (target === null) {
    throw new PluginSettingsPartMissingError(manifest.slug, part);
  }

  return target;
}

/**
 * Compiles every settings part's schema the manifest declares, ahead of the
 * reads that will judge against them (#697, #581). A caller outside any
 * transaction warms them so the first read of a unit after an install or an
 * activation does not compile inside a lock window. Silent on an unusable
 * schema, as `PluginConfigSchemaService.warm` is.
 */
export function warmSettingsSchemas(configSchema: PluginConfigSchemaService, manifest: PluginManifest): void {
  for (const part of PLUGIN_SETTINGS_PARTS) {
    const target = settingsSchemaTargetOf(manifest, part);

    if (target !== null) {
      configSchema.warm(target);
    }
  }
}
