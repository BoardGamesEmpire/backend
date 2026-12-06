import type { HouseholdPlugin, Prisma } from '@bge/database';
import { pluginUnitDormancyOf, retainedConfigOf } from '@bge/database';
import type { PluginManifestValidationResult } from '@boardgamesempire/plugin-manifest';
import { missingSecretIssues } from '../config/missing-secret-issues';
import type { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { settingsSchemaTargetOf } from '../config/settings-part';
import { MANIFEST_SCOPE_TO_PRISMA } from '../install/manifest-enum.maps';
import { activeManifestOf, configDocumentIssues } from '../manifest/active-manifest';
import { assertServerSettingsAdmitSwitchOn, throwConfigSchemaUnusable } from './server-settings-gate';
import { PluginUnitConfigRequiredError, PluginUnitScopeError } from './unit.errors';

/**
 * The household settings gate (#323, #1151, #697). A household unit's
 * dormancy is worked out when read, by the dormancy rule, from the active
 * manifest, the server's settings and the settings its unit enablement holds:
 * the document and the plugin secrets set (#581). A consent act's switch-on
 * asks the same rule about the settings it would leave the unit holding, so a
 * switch-on never leaves a unit switched on in a state the read calls
 * dormant.
 */

/** What a household's switch-on leaves the unit holding, as the gate judges it (#581). */
export interface HouseholdSwitchOnSettings {
  /** The household's unit enablement as the act's transaction read it; `null` when it has none. */
  readonly existing: HouseholdPlugin | null;

  /** The names of the plugin secrets set for the household. */
  readonly secrets: ReadonlySet<string>;

  /**
   * The document the switch-on writes, already judged against the household
   * part's schema; `undefined` when it sends none, or one equal to the stored
   * document, and the unit keeps the one it holds.
   */
  readonly supplied: Record<string, unknown> | undefined;
}

/**
 * Refuses a household switch-on when the rule finds the unit it would leave
 * dormant, with the typed error for the rule's cause. Never returns normally
 * when the rule answers non-null.
 *
 * The document is the one the switch-on sends, else the unit enablement's
 * `config`, or `{}` when the household has none. The rule judges it with the
 * household's set secret names (#581), and judges the server's settings,
 * `Plugin.config` with the Server unit's names, for every unit (#697). A
 * caller passes an empty set without reading where the part requires no
 * secret. Where two refusals apply, the order is:
 *
 * 1. No household surface in the manifest: PluginUnitScopeError.
 * 2. A `server` part schema that cannot be used:
 *    PluginConfigSchemaUnusableError.
 * 3. A server document that schema rejects: PluginServerSettingsRequiredError.
 *    The first three read `unavailable`, which no household settings cure;
 *    the second and third are `assertServerSettingsAdmitSwitchOn`'s,
 *    which every switch-on path asks.
 * 4. A `household` part schema that cannot be used:
 *    PluginConfigSchemaUnusableError, also `unavailable`.
 * 5. A first switch-on that sends no document when the manifest requires
 *    settings (`config.household.required`): PluginUnitConfigRequiredError
 *    with `documentRequired` and no issues, whatever the rule says about
 *    `{}`. Secrets sent without a document don't satisfy it (#581).
 * 6. `needs_configuration`: PluginUnitConfigRequiredError with the schema's
 *    violations, then a `secret-required` issue for each required secret the
 *    household lacks, so a form shows both at once. A document the switch-on
 *    sends has passed the schema already, so only secrets can fail it here.
 *
 * A manifest with no `household` part judges every household's settings as
 * conforming, so a switch-on that sends no settings passes here: the unit has
 * no settings to judge (#581).
 */
export function assertHeldConfigSatisfiesGate(
  configSchema: PluginConfigSchemaService,
  active: PluginManifestValidationResult,
  household: HouseholdSwitchOnSettings,
  serverConfig: Prisma.JsonValue,
  serverSecrets: ReadonlySet<string>,
): void {
  const { manifest } = active;
  const { existing, secrets, supplied } = household;
  const document: Prisma.JsonValue =
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a sent document is JSON the request body parsed, and TypeScript can't see Record<string, unknown> as Prisma's JsonValue (#1321)
    supplied === undefined ? retainedConfigOf(existing) : (supplied as Prisma.JsonObject);
  const activeManifest = activeManifestOf(active, configSchema);
  const dormancy = pluginUnitDormancyOf({
    scopeType: 'Household',
    manifest: activeManifest,
    serverDocument: serverConfig,
    serverSecrets,
    householdDocument: document,
    householdSecrets: secrets,
  });

  if (dormancy === 'unavailable') {
    // Built as `assertHouseholdSurface` builds it from the plugin's `scope`
    // column, so the refusal reads the same from either source.
    if (!activeManifest.householdSurface) {
      throw new PluginUnitScopeError(manifest.slug, MANIFEST_SCOPE_TO_PRISMA[manifest.scope].toLowerCase());
    }

    // With a household surface, the server's settings or one of the two
    // parts' schemas is what the rule found. The server's gate throws the
    // typed error when it is the server's part.
    assertServerSettingsAdmitSwitchOn(configSchema, active, serverConfig, serverSecrets);

    // With the server's settings admitted, the household part's schema is
    // what cannot be used: an unusable schema answers whatever the document
    // is, and a document the schema rejects reads needs_configuration.
    throwConfigSchemaUnusable(configSchema, active, 'household');
  }

  if (existing === null && supplied === undefined && manifest.config.household?.required === true) {
    throw new PluginUnitConfigRequiredError(manifest.slug, [], true);
  }

  if (dormancy === 'needs_configuration') {
    // Only the household part can reject a household's own settings: a part
    // left out conforms, so the target is there.
    const target = settingsSchemaTargetOf(manifest, 'household');
    const issues =
      target === null
        ? []
        : [
            ...configDocumentIssues(configSchema, target, document),
            ...missingSecretIssues(manifest.slug, manifest.config.household, { secrets }),
          ];

    throw new PluginUnitConfigRequiredError(manifest.slug, issues);
  }

  // Every dormancy refuses above, so only null reaches here. A new dormancy
  // value fails to compile on this line until the gate decides how to refuse
  // it (#1151).
  dormancy satisfies null;
}
