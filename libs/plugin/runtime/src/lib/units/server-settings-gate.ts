import type { PluginUnitDormancy, Prisma } from '@bge/database';
import { pluginUnitDormancyOf } from '@bge/database';
import type { PluginManifestValidationResult, PluginSettingsPart } from '@boardgamesempire/plugin-manifest';
import { PluginConfigSchemaUnusableError } from '../config/config-schema.errors';
import type { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { settingsSchemaTargetOf } from '../config/settings-part';
import { activeManifestOf } from '../manifest/active-manifest';
import { PluginServerSettingsRequiredError } from './unit.errors';

/**
 * The Server unit's dormancy under the active manifest (#697): the dormancy
 * rule asked about the server's settings alone. The switch-on gate below and
 * the plugin loader both ask it here, so they judge the server's settings
 * the way every reader of "served" does.
 *
 * The manifest here has been read, so `unavailable` means a `server` part
 * schema that cannot be used, and `needs_configuration` a document that
 * schema rejects or a required server secret that isn't set (#581). A
 * manifest with no `server` part has no server settings to fail.
 *
 * `serverSecrets` are the names set for the Server unit. A caller whose
 * active `server` part requires no secret passes an empty set without
 * reading them.
 */
export function serverUnitDormancyOf(
  configSchema: PluginConfigSchemaService,
  active: PluginManifestValidationResult,
  serverConfig: Prisma.JsonValue,
  serverSecrets: ReadonlySet<string>,
): PluginUnitDormancy | null {
  return pluginUnitDormancyOf({
    scopeType: 'Server',
    manifest: activeManifestOf(active, configSchema),
    serverDocument: serverConfig,
    serverSecrets,
  });
}

/**
 * Throws PluginConfigSchemaUnusableError for the schema of the settings part
 * the dormancy rule found unusable (#581). Establishing that schema again
 * throws the typed error with the compiler's reason. The throw after it is a
 * defensive fallback for a rule that found another cause; neither gate
 * expects to reach it.
 */
export function throwConfigSchemaUnusable(
  configSchema: PluginConfigSchemaService,
  active: PluginManifestValidationResult,
  part: PluginSettingsPart,
): never {
  const { manifest } = active;
  const target = settingsSchemaTargetOf(manifest, part);

  if (target !== null) {
    configSchema.assertUsable(target);
  }

  throw new PluginConfigSchemaUnusableError(
    manifest.slug,
    manifest.version,
    `the ${part} settings schema cannot be used`,
  );
}

/**
 * The server's half of every switch-on gate (#697): a household's switch-on,
 * whether or not it sends a document, and a user's. The dormancy rule judges
 * the server's settings (`Plugin.config`) for every unit, and reads every
 * household and user unit `unavailable` while the active `server` part's
 * schema cannot be used or rejects them, so a switch-on that went through
 * would leave its unit switched on in a state the read calls dormant.
 *
 * Asked through the rule for the Server unit, so the gate and the read cannot
 * disagree about the server's settings, and because the Server unit's
 * dormancy tells the two causes apart: `unavailable` is a schema that cannot
 * be used, since the manifest here has been read, and `needs_configuration`
 * is the server's document the schema rejects, or a required server secret
 * that isn't set (#581). The first throws PluginConfigSchemaUnusableError
 * with the compiler's reason, the second PluginServerSettingsRequiredError.
 * Neither is anything a household admin or a user can cure.
 */
export function assertServerSettingsAdmitSwitchOn(
  configSchema: PluginConfigSchemaService,
  active: PluginManifestValidationResult,
  serverConfig: Prisma.JsonValue,
  serverSecrets: ReadonlySet<string>,
): void {
  const dormancy = serverUnitDormancyOf(configSchema, active, serverConfig, serverSecrets);

  switch (dormancy) {
    case null:
      return;

    case 'unavailable':
      return throwConfigSchemaUnusable(configSchema, active, 'server');

    case 'needs_configuration':
      throw new PluginServerSettingsRequiredError(active.manifest.slug);

    default:
      // A new dormancy value fails to compile here until the gate decides how
      // to refuse it.
      throw new RangeError(`Unhandled plugin unit dormancy: ${JSON.stringify(dormancy satisfies never)}`);
  }
}
