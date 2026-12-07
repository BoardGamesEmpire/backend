import type { PluginManifest, PluginSecretDeclaration, PluginSettingsPart } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_SETTINGS_PARTS } from '@boardgamesempire/plugin-manifest';
import type { PluginSecretService } from '../secrets/plugin-secret.service';
import { PluginConfigValidationError, PluginSettingsUndeclaredError } from './config-schema.errors';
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

/** A settings part a write can send settings to: its schema target and its plugin secret declarations (#581). */
export interface WritableSettingsPart {
  readonly declared: readonly PluginSecretDeclaration[];
  readonly target: PluginSettingsSchemaTarget;
}

/**
 * The settings part a settings write validates against (#581). A write to a
 * part the manifest leaves out is refused with
 * `PluginSettingsUndeclaredError`: that kind of consent unit has no settings,
 * so nothing it sends could be valid.
 */
export function writableSettingsPartOf(manifest: PluginManifest, part: PluginSettingsPart): WritableSettingsPart {
  const target = settingsSchemaTargetOf(manifest, part);

  if (target === null) {
    throw new PluginSettingsUndeclaredError(manifest.slug, part);
  }

  return { target, declared: declaredSecretsOf(manifest, part) };
}

/** What a settings write or a switch-on sends: the whole document, the plugin secrets by name, or both. */
export interface SentSettings {
  readonly config?: Record<string, unknown>;
  readonly secrets?: Readonly<Record<string, unknown>>;
}

/**
 * Refuses sent settings that their part rejects (#581, #228): the
 * document's schema issues, then the secrets' issues, in one
 * `PluginConfigValidationError`, so a form that sends both hears about
 * everything at once. What is left out is not judged. Every writer of
 * settings asks it here before its transaction: the server's settings PATCH,
 * a household's or user's settings PATCH, and a switch-on that sends
 * settings.
 */
export function assertSentSettingsValid(
  configSchema: Pick<PluginConfigSchemaService, 'validate'>,
  secretStore: Pick<PluginSecretService, 'validateChanges'>,
  part: WritableSettingsPart,
  sent: SentSettings,
): void {
  const { declared, target } = part;
  const issues = [
    ...(sent.config === undefined ? [] : configSchema.validate({ ...target, config: sent.config })),
    ...(sent.secrets === undefined ? [] : secretStore.validateChanges(target.slug, declared, sent.secrets)),
  ];

  if (issues.length > 0) {
    throw new PluginConfigValidationError(target.slug, issues);
  }
}

/**
 * The plugin secrets one settings part of the manifest declares, in its
 * order (#581); none when the manifest leaves that part out. Every reader
 * and writer of a unit's secrets names them here, so each lists, writes and
 * reveals exactly the part's declarations.
 */
export function declaredSecretsOf(
  manifest: PluginManifest,
  part: PluginSettingsPart,
): readonly PluginSecretDeclaration[] {
  return manifest.config[part]?.secrets ?? [];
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
