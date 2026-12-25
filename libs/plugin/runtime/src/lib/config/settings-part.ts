import type {
  OutboundSettingFormat,
  PluginManifest,
  PluginSecretDeclaration,
  PluginSettingsPart,
} from '@boardgamesempire/plugin-manifest';
import {
  outboundDomainSettings,
  outboundSettingFormatOf,
  PLUGIN_SETTINGS_PARTS,
} from '@boardgamesempire/plugin-manifest';
import { outboundHostOfSetting } from '../context/outbound-hosts';
import type { PluginSecretService } from '../secrets/plugin-secret.service';
import type { PluginConfigIssue } from './config-schema.errors';
import {
  MORE_ISSUES_KEYWORD,
  OUTBOUND_HOST_KEYWORD,
  PluginConfigValidationError,
  PluginSettingsUndeclaredError,
  UNCHECKABLE_KEYWORD,
} from './config-schema.errors';
import type { PluginConfigSchemaService, PluginConfigValidationInput } from './plugin-config-schema.service';
import { escapedPointerSegment } from './settings-issue';

/**
 * What a document of one settings part is judged by: what
 * `PluginConfigSchemaService` compiles (the plugin, its version, the part's
 * schema), and the settings that must name a host.
 */
export interface PluginSettingsSchemaTarget extends Omit<PluginConfigValidationInput, 'config'> {
  /** The settings the plugin takes hosts from, with their format. Only the server's part has any (#1293). */
  readonly hostSettings: ReadonlyMap<string, OutboundSettingFormat>;
}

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

  return settings === undefined
    ? null
    : {
        slug: manifest.slug,
        version: manifest.version,
        schema: settings.schema,
        hostSettings: part === 'server' ? hostSettingsOf(manifest) : new Map(),
      };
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

function hostSettingsOf(manifest: PluginManifest): ReadonlyMap<string, OutboundSettingFormat> {
  return new Map(
    outboundDomainSettings(manifest).flatMap((name): [string, OutboundSettingFormat][] => {
      const format = outboundSettingFormatOf(manifest, name);

      return format === null ? [] : [[name, format]];
    }),
  );
}

/** What a settings write or a switch-on sends: the whole document, the plugin secrets by name, or both. */
export interface SentSettings {
  readonly config?: Record<string, unknown>;
  readonly secrets?: Readonly<Record<string, unknown>>;
}

/**
 * Refuses sent settings that their part rejects (#581, #228): the
 * document's schema issues, then its settings that name no host the server
 * can use (#1293), then the secrets' issues, in one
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
    ...(sent.config === undefined ? [] : settingsDocumentIssues(configSchema, target, sent.config)),
    ...(sent.secrets === undefined ? [] : secretStore.validateChanges(target.slug, declared, sent.secrets)),
  ];

  if (issues.length > 0) {
    throw new PluginConfigValidationError(target.slug, issues);
  }
}

/**
 * What one settings part says against a document: its schema's issues, then
 * its settings that name no host the server can use (#1293). A write and
 * every read of a stored document are judged here, so a value a write would
 * refuse isn't taken for good because it was stored before the plugin took a
 * host from it.
 */
export function settingsDocumentIssues(
  configSchema: Pick<PluginConfigSchemaService, 'validate'>,
  target: PluginSettingsSchemaTarget,
  config: Record<string, unknown>,
): readonly PluginConfigIssue[] {
  const schemaIssues = configSchema.validate({ ...target, config });

  return [...schemaIssues, ...outboundHostIssues(target, config, schemaIssues)];
}

/**
 * One issue for each host setting that holds a value the server could not
 * connect to (#1293). A schema's `uri` also admits `ftp:` and `mailto:`, and
 * the plugin would go on without the host with nothing said. A value the
 * schema already refuses has its issue; when the schema's list stops short, or
 * the document could not be checked, which values it refused isn't known, so
 * none is added.
 */
function outboundHostIssues(
  { hostSettings }: PluginSettingsSchemaTarget,
  config: Readonly<Record<string, unknown>>,
  schemaIssues: readonly PluginConfigIssue[],
): readonly PluginConfigIssue[] {
  if (schemaIssues.some(({ keyword }) => keyword === MORE_ISSUES_KEYWORD || keyword === UNCHECKABLE_KEYWORD)) {
    return [];
  }

  const refused = new Set(schemaIssues.map(({ path }) => path));

  return [...hostSettings].flatMap(([name, format]) => {
    const path = `/${escapedPointerSegment(name)}`;
    const value = Object.hasOwn(config, name) ? config[name] : undefined;

    return typeof value !== 'string' || refused.has(path) || outboundHostOfSetting(value, format) !== null
      ? []
      : [
          {
            path,
            keyword: OUTBOUND_HOST_KEYWORD,
            message: 'names no host the server can connect to over http or https',
            params: { format },
          },
        ];
  });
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
