import type { HouseholdPlugin, Prisma } from '@bge/database';
import { derivePluginUnitDormancy, retainedConfigOf } from '@bge/database';
import type { PluginManifestValidationResult } from '@boardgamesempire/plugin-manifest';
import { PluginConfigSchemaUnusableError } from '../config/config-schema.errors';
import type { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { MANIFEST_SCOPE_TO_PRISMA } from '../install/manifest-enum.maps';
import { activeManifestOf, configDocumentIssues } from '../manifest/active-manifest';
import { assertServerSettingsAdmitSwitchOn } from './server-settings-gate';
import { PluginUnitConfigRequiredError, PluginUnitScopeError } from './unit.errors';

/**
 * The household configuration gate (#323, #1151, #697). A household unit's
 * dormancy is worked out when read, by `derivePluginUnitDormancy`, from the
 * active manifest, the server's settings and the document its unit enablement
 * holds. A consent act's switch-on that supplies no document asks the same
 * rule about the document it would leave the unit holding, so a switch-on
 * never leaves a unit switched on in a state the read calls dormant.
 */

/**
 * Refuses a household switch-on that supplies no document when the rule finds
 * the unit dormant, with the typed error for the rule's cause. Never returns
 * normally when the rule answers non-null.
 *
 * The document is the unit enablement's `config`, or `{}` when the household
 * has none; `serverConfig` is `Plugin.config`, which the rule judges for every
 * unit (#697). Where two refusals apply, the order is:
 *
 * 1. No household surface in the manifest: PluginUnitScopeError.
 * 2. A config schema that cannot be used: PluginConfigSchemaUnusableError.
 * 3. A server document the schema rejects: PluginServerSettingsRequiredError.
 *    The first three read `unavailable`, which no household configuration
 *    cures; the second and third are `assertServerSettingsAdmitSwitchOn`'s,
 *    which every switch-on path asks.
 * 4. A first switch-on the manifest requires a document for
 *    (`requiresHouseholdConfig`): PluginUnitConfigRequiredError with no
 *    issues, whatever the rule says about `{}`.
 * 5. `needs_configuration`: PluginUnitConfigRequiredError with the
 *    violations.
 */
export function assertHeldConfigSatisfiesGate(
  configSchema: PluginConfigSchemaService,
  active: PluginManifestValidationResult,
  existing: HouseholdPlugin | null,
  serverConfig: Prisma.JsonValue,
): void {
  const { manifest } = active;
  const target = { slug: manifest.slug, version: manifest.version, schema: manifest.config.schema };
  const retainedConfig = retainedConfigOf(existing);
  const activeManifest = activeManifestOf(active, configSchema);
  // No secret store yet: #581 adds the names each part holds.
  const dormancy = derivePluginUnitDormancy({
    scopeType: 'Household',
    manifest: activeManifest,
    server: { document: serverConfig, secrets: new Set<string>() },
    unit: { document: retainedConfig, secrets: new Set<string>() },
  });

  if (dormancy === 'unavailable') {
    // Built as `assertHouseholdSurface` builds it from the plugin's `scope`
    // column, so the refusal reads the same from either source.
    if (!activeManifest.householdSurface) {
      throw new PluginUnitScopeError(manifest.slug, MANIFEST_SCOPE_TO_PRISMA[manifest.scope].toLowerCase());
    }

    // With a household surface, an unusable schema or the server's document
    // is what the rule found; the server's gate throws the typed error for
    // whichever it is.
    assertServerSettingsAdmitSwitchOn(configSchema, active, serverConfig);

    // The rule judged the household's own document under a schema that
    // cannot be used; establishing it again throws the typed error with the
    // compiler's reason.
    configSchema.assertUsable(target);

    throw new PluginConfigSchemaUnusableError(manifest.slug, manifest.version, 'the config schema cannot be used');
  }

  if (existing === null && manifest.config.requiresHouseholdConfig) {
    throw new PluginUnitConfigRequiredError(manifest.slug, []);
  }

  if (dormancy === 'needs_configuration') {
    throw new PluginUnitConfigRequiredError(manifest.slug, configDocumentIssues(configSchema, target, retainedConfig));
  }

  // Every dormancy refuses above, so only null reaches here. A new dormancy
  // value fails to compile on this line until the gate decides how to refuse
  // it (#1151).
  dormancy satisfies null;
}
