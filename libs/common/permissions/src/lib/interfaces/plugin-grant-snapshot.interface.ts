import type { PluginUnit } from '@bge/actor-context';
import type { Permission } from '@bge/database';

/**
 * Everything `AbilityFactory.createForPlugin` needs, resolved by
 * `PermissionsService.getPluginGrantSnapshot` (#60): the plugin's
 * identity coordinates for the condition-template render context, whether
 * the operating unit is currently served at all, and the granted set split by
 * origin (core catalog rows vs. own-namespace canonical slugs).
 *
 * The read path has already applied both consumption guards when this
 * shape exists: `Denied`/absent grants never appear, grants whose
 * `decidedRiskLevel` no longer covers the permission's current risk are
 * excluded (`riskCovers`, the C3 "a Granted row is not consent" invariant),
 * and `servable: false` means the factory must produce a no-rule ability
 * regardless of what was granted.
 */
export interface PluginGrantSnapshot {
  /** Core `Permission` rows whose grants survived the guards, in full (conditions/fields/inverted). */
  readonly corePermissions: Permission[];

  /** Canonical `plugin|<slug>|<bare>` slugs of surviving own-namespace grants. */
  readonly ownGrantSlugs: string[];

  readonly plugin: {
    readonly id: string;
    readonly slug: string;
  };

  /**
   * The serving predicate at resolution time: the plugin is enabled and not
   * uninstalled, AND the unit's enablement (Household/User scopes) exists and
   * is switched on, AND the dormancy rule (`derivePluginUnitDormancy`, #1151)
   * finds no dormancy in the unit, worked out from the active manifest and the
   * server's settings (`Plugin.config`, judged for every unit, #697), and for
   * a Household unit the household's retained document too. A Server unit
   * has no unit enablement, so the switch half is the plugin's own. Consent
   * is not part of it (#1149): a unit still owing a required permission stays
   * servable, and `corePermissions` simply omits the slug it has not granted.
   */
  readonly servable: boolean;

  readonly unit: PluginUnit;
}
