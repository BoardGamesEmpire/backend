import type {
  PluginSettingsPart as DatabasePluginSettingsPart,
  PluginActiveManifest,
  PluginConfigVerdict,
  PluginHeldSettings,
  PluginRequestedPermission,
} from '@bge/database';
import { PluginScope } from '@bge/database';
import type {
  PluginConsentScopeValue,
  PluginManifestValidationResult,
  PluginSettingsPart,
  PluginSettingsPartBase,
} from '@boardgamesempire/plugin-manifest';
import { isPlainJsonObject } from '@boardgamesempire/plugin-manifest';
import type { PluginConfigIssue } from '../config/config-schema.errors';
import { PluginConfigSchemaUnusableError } from '../config/config-schema.errors';
import { missingSecretIssues } from '../config/missing-secret-issues';
import type { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import type { PluginSettingsSchemaTarget } from '../config/settings-part';
import { settingsDocumentIssues, settingsSchemaTargetOf } from '../config/settings-part';
import { CONSENT_SCOPE_TO_GRANT_SCOPE } from '../grants/consent-scope.map';
import { MANIFEST_SCOPE_TO_PRISMA } from '../install/manifest-enum.maps';

/**
 * `@bge/database` restates the manifest lib's `PluginSettingsPart` because it
 * cannot depend on that lib, and this file imports both. Each side must
 * extend the other, so a part added to either union fails to compile here
 * instead of drifting (#581).
 */
type SettingsPartsAgree = [DatabasePluginSettingsPart] extends [PluginSettingsPart]
  ? [PluginSettingsPart] extends [DatabasePluginSettingsPart]
    ? true
    : never
  : never;
export const settingsPartsAgree: SettingsPartsAgree = true;

/**
 * What one settings part says about one stored document (#1151, #581): its
 * schema's violations and the settings that name no host where the plugin
 * takes one from them (#1293), none when the document conforms. The one
 * place these steps are written, so `judgeSettings`, the switch-on gates and the loader
 * cannot judge a document differently.
 *
 * The schema's usability is established first and
 * `PluginConfigSchemaUnusableError` propagates, so an unusable schema answers
 * that whatever the document is. A document that is not a plain object
 * fails with one root issue before the schema is consulted: a Json column
 * admits arrays, `null` and scalars, and a permissive schema such as `{}`
 * would accept every one of them. A document the validator throws on is an
 * issue too (`PluginConfigSchemaService.validate`), so a stored document
 * never makes this throw.
 */
export function configDocumentIssues(
  configSchema: PluginConfigSchemaService,
  target: PluginSettingsSchemaTarget,
  document: unknown,
): readonly PluginConfigIssue[] {
  configSchema.assertUsable(target);

  if (!isPlainJsonObject(document)) {
    return [
      {
        path: '',
        keyword: 'type',
        message: 'the stored settings are not a JSON object',
        params: { types: ['object'] },
      },
    ];
  }

  return settingsDocumentIssues(configSchema, target, document);
}

/**
 * The permissions a manifest's checks request, each at the decision scope its
 * consent scope maps to: what `requestedByManifest` from `@bge/database` takes.
 * The active manifest's bound and the update comparison's risk loop both build
 * it here, so the manifest bound has one statement however it is asked (#577,
 * #1152).
 */
export function requestedPermissionsOf(
  checks: readonly { readonly canonicalSlug: string; readonly consentScope: PluginConsentScopeValue }[],
): PluginRequestedPermission[] {
  return checks.map((check) => ({
    slug: check.canonicalSlug,
    scopeType: CONSENT_SCOPE_TO_GRANT_SCOPE[check.consentScope],
  }));
}

/**
 * The runtime's half of the dormancy rule and the manifest bound (#577,
 * #1151): what `@bge/database` needs from one re-validated active manifest.
 * Built here because only the runtime can re-validate a manifest and compile
 * its settings schemas; the readers that consume it cannot import the runtime.
 *
 * `judgeSettings` is {@link configDocumentIssues} and {@link missingSecretIssues}
 * as a verdict, under the part it is asked about (#581): an unusable schema
 * answers `'schema-unusable'` whatever the settings are, since it says
 * nothing about them, and the rule reads it as `unavailable`, which outranks
 * `needs_configuration`. Otherwise a document the schema rejects, or a
 * required secret missing from the names held, is `'rejected'`. A part the
 * manifest leaves out has no settings to fail, so it answers `'conforms'`.
 */
export function activeManifestOf(
  validated: PluginManifestValidationResult,
  configSchema: PluginConfigSchemaService,
): PluginActiveManifest {
  const { manifest } = validated;
  const targets: Readonly<Record<PluginSettingsPart, PluginSettingsSchemaTarget | null>> = {
    household: settingsSchemaTargetOf(manifest, 'household'),
    server: settingsSchemaTargetOf(manifest, 'server'),
    user: settingsSchemaTargetOf(manifest, 'user'),
  };

  return {
    requested: requestedPermissionsOf(validated.permissionChecks),
    householdSurface: MANIFEST_SCOPE_TO_PRISMA[manifest.scope] !== PluginScope.Server,
    parts: {
      household: targets.household !== null,
      server: targets.server !== null,
      user: targets.user !== null,
    },
    requiresSecrets: {
      household: requiresSecret(manifest.config.household),
      server: requiresSecret(manifest.config.server),
      user: requiresSecret(manifest.config.user),
    },
    judgeSettings(part: PluginSettingsPart, held: PluginHeldSettings): PluginConfigVerdict {
      const target = targets[part];

      if (target === null) {
        return 'conforms';
      }

      try {
        // The schema's verdict first: an unusable schema outranks a missing
        // secret, since it says nothing about the settings at all.
        const documentConforms = configDocumentIssues(configSchema, target, held.document).length === 0;

        return documentConforms && missingSecretIssues(manifest.slug, manifest.config[part], held).length === 0
          ? 'conforms'
          : 'rejected';
      } catch (error) {
        if (error instanceof PluginConfigSchemaUnusableError) {
          return 'schema-unusable';
        }

        throw error;
      }
    },
  };
}

/** Whether a settings part declares a secret it requires (#581); a part left out declares none. */
function requiresSecret(settings: PluginSettingsPartBase | undefined): boolean {
  return settings?.secrets.some((secret) => secret.required) ?? false;
}
