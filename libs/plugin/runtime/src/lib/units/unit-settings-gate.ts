import type { Prisma } from '@bge/database';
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
 * The switch-on settings gate of a household's or a user's unit (#323, #1151,
 * #697, #228). Such a unit's dormancy is worked out when read, by the
 * dormancy rule, from the active manifest, the server's settings and the
 * settings its unit enablement holds: the document and the plugin secrets set
 * (#581). A consent act's switch-on asks the same rule about the settings it
 * would leave the unit holding, so a switch-on never leaves a unit switched
 * on in a state the read calls dormant.
 */

/** The settings part a unit's own settings are judged by: a household's, or a user's (#228). */
export type UnitSettingsPart = 'household' | 'user';

/** What a household's or user's switch-on leaves the unit holding, as the gate judges it (#581, #228). */
export interface UnitSwitchOnSettings {
  /** The unit enablement as the act's transaction read it; `null` when it has none. */
  readonly existing: { readonly config: Prisma.JsonValue } | null;

  /** The names of the plugin secrets set for the unit. */
  readonly secrets: ReadonlySet<string>;

  /**
   * The document the switch-on writes, already judged against the unit's
   * part's schema; `undefined` when it sends none, or one equal to the stored
   * document, and the unit keeps the one it holds.
   */
  readonly supplied: Record<string, unknown> | undefined;
}

/**
 * Refuses a household's or user's switch-on when the rule finds the unit it
 * would leave dormant, with the typed error for the rule's cause. Never
 * returns normally when the rule answers non-null.
 *
 * The document is the one the switch-on sends, else the unit enablement's
 * `config`, or `{}` when the unit has none. The rule judges it by `part`,
 * with the unit's set secret names (#581), and judges the server's settings,
 * `Plugin.config` with the Server unit's names, for every unit (#697). A
 * caller passes an empty set without reading where the part requires no
 * secret. Where two refusals apply, the order is:
 *
 * 1. A household unit under a manifest with no household surface:
 *    PluginUnitScopeError. A user's unit is a surface at every plugin scope
 *    (#225), so a user's switch-on is never refused for it.
 * 2. A `server` part schema that cannot be used:
 *    PluginConfigSchemaUnusableError.
 * 3. A server document that schema rejects: PluginServerSettingsRequiredError.
 *    The first three read `unavailable`, which no settings of the unit's own
 *    cure; the second and third are `assertServerSettingsAdmitSwitchOn`'s,
 *    which every switch-on path asks.
 * 4. A schema of the unit's part that cannot be used:
 *    PluginConfigSchemaUnusableError, also `unavailable`.
 * 5. A first switch-on that sends no document when the manifest requires
 *    settings (`required` on the unit's part): PluginUnitConfigRequiredError
 *    with `documentRequired` and no issues, whatever the rule says about
 *    `{}`. Secrets sent without a document don't satisfy it (#581).
 * 6. `needs_configuration`: PluginUnitConfigRequiredError with the schema's
 *    violations, then a `secret-required` issue for each required secret the
 *    unit lacks, so a form shows both at once. A document the switch-on sends
 *    has passed the schema already, so only secrets can fail it here.
 *
 * A manifest that leaves the unit's part out judges every such unit's
 * settings as conforming, so a switch-on that sends no settings passes here:
 * the unit has no settings to judge (#581).
 */
export function assertHeldSettingsSatisfyGate(
  configSchema: PluginConfigSchemaService,
  active: PluginManifestValidationResult,
  part: UnitSettingsPart,
  unit: UnitSwitchOnSettings,
  serverConfig: Prisma.JsonValue,
  serverSecrets: ReadonlySet<string>,
): void {
  const { manifest } = active;
  const { existing, secrets, supplied } = unit;
  const document: Prisma.JsonValue =
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- a sent document is JSON the request body parsed, and TypeScript can't see Record<string, unknown> as Prisma's JsonValue (#1321)
    supplied === undefined ? retainedConfigOf(existing) : (supplied as Prisma.JsonObject);
  const activeManifest = activeManifestOf(active, configSchema);
  const judged = { manifest: activeManifest, serverDocument: serverConfig, serverSecrets };
  const dormancy = pluginUnitDormancyOf(
    part === 'household'
      ? { ...judged, scopeType: 'Household', householdDocument: document, householdSecrets: secrets }
      : { ...judged, scopeType: 'User', userDocument: document, userSecrets: secrets },
  );

  if (dormancy === 'unavailable') {
    // Built as `assertHouseholdSurface` builds it from the plugin's `scope`
    // column, so the refusal reads the same from either source. The rule
    // tests the surface for a household's unit only.
    if (part === 'household' && !activeManifest.householdSurface) {
      throw new PluginUnitScopeError(manifest.slug, MANIFEST_SCOPE_TO_PRISMA[manifest.scope].toLowerCase());
    }

    // Otherwise the server's settings or one of the two parts' schemas is
    // what the rule found. The server's gate throws the typed error when it
    // is the server's part.
    assertServerSettingsAdmitSwitchOn(configSchema, active, serverConfig, serverSecrets);

    // With the server's settings admitted, the unit's part's schema is what
    // cannot be used: an unusable schema answers whatever the document is,
    // and a document the schema rejects reads needs_configuration.
    throwConfigSchemaUnusable(configSchema, active, part);
  }

  if (existing === null && supplied === undefined && manifest.config[part]?.required === true) {
    throw new PluginUnitConfigRequiredError(manifest.slug, [], true);
  }

  if (dormancy === 'needs_configuration') {
    // Only the unit's own part can reject its own settings: a part left out
    // conforms, so the target is there.
    const target = settingsSchemaTargetOf(manifest, part);
    const issues =
      target === null
        ? []
        : [
            ...configDocumentIssues(configSchema, target, document),
            ...missingSecretIssues(manifest.slug, manifest.config[part], { secrets }),
          ];

    throw new PluginUnitConfigRequiredError(manifest.slug, issues);
  }

  // Every dormancy refuses above, so only null reaches here. A new dormancy
  // value fails to compile on this line until the gate decides how to refuse
  // it (#1151).
  dormancy satisfies null;
}
