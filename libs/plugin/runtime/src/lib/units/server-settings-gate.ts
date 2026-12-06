import type { PluginUnitDormancy, Prisma } from '@bge/database';
import { derivePluginUnitDormancy } from '@bge/database';
import type { PluginManifestValidationResult } from '@boardgamesempire/plugin-manifest';
import { PluginConfigSchemaUnusableError } from '../config/config-schema.errors';
import type { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { activeManifestOf } from '../manifest/active-manifest';
import { PluginServerSettingsRequiredError } from './unit.errors';

/**
 * The Server unit's dormancy under the active manifest (#697): the dormancy
 * rule asked about the server's settings alone. The switch-on gate below and
 * the plugin loader both ask it here, so they judge one document the way
 * every reader of "served" does, and a change to what the server's settings
 * are (the plugin secrets #581 adds) is made in one place. `secrets` are the
 * names of the plugin secrets the server part holds.
 *
 * The manifest here has been read, so `unavailable` means a schema that
 * cannot be used, and `needs_configuration` a document the schema rejects.
 */
export function serverUnitDormancy(
  configSchema: PluginConfigSchemaService,
  active: PluginManifestValidationResult,
  document: unknown,
  secrets: ReadonlySet<string>,
): PluginUnitDormancy | null {
  return derivePluginUnitDormancy({
    scopeType: 'Server',
    manifest: activeManifestOf(active, configSchema),
    server: { document, secrets },
    unit: null,
  });
}

/**
 * The server's half of every switch-on gate (#697): a household's switch-on,
 * whether or not it sends a document, and a user's. The dormancy rule judges
 * the server's settings (`Plugin.config`) for every unit, and reads every
 * household and user unit `unavailable` while the active schema cannot be
 * used or rejects them, so a switch-on that went through would leave its unit
 * switched on in a state the read calls dormant.
 *
 * Asked through the rule for the Server unit, so the gate and the read cannot
 * disagree about one document, and because the Server unit's dormancy tells
 * the two causes apart: `unavailable` is a schema that cannot be used, since
 * the manifest here has been read, and `needs_configuration` is the server's
 * document the schema rejects. The first throws
 * PluginConfigSchemaUnusableError with the compiler's reason, the second
 * PluginServerSettingsRequiredError. Neither is anything a household admin or
 * a user can cure.
 */
export function assertServerSettingsAdmitSwitchOn(
  configSchema: PluginConfigSchemaService,
  active: PluginManifestValidationResult,
  serverConfig: Prisma.JsonValue,
): void {
  const { manifest } = active;
  // No secret store yet: #581 adds the names the server part holds.
  const dormancy = serverUnitDormancy(configSchema, active, serverConfig, new Set<string>());

  switch (dormancy) {
    case null:
      return;

    case 'unavailable':
      // Establishing the schema again throws the typed error with the
      // compiler's reason; the fallback only covers a rule that found
      // another cause.
      configSchema.assertUsable({ slug: manifest.slug, version: manifest.version, schema: manifest.config.schema });

      throw new PluginConfigSchemaUnusableError(manifest.slug, manifest.version, 'the config schema cannot be used');

    case 'needs_configuration':
      throw new PluginServerSettingsRequiredError(manifest.slug);

    default:
      // A new dormancy value fails to compile here until the gate decides how
      // to refuse it.
      throw new RangeError(`Unhandled plugin unit dormancy: ${JSON.stringify(dormancy satisfies never)}`);
  }
}
