import type { PluginUnitView } from './plugin-actor-view.js';

/** The kinds of consent unit a plugin can act for, as the actor view names them. */
export type PluginUnitScopeType = PluginUnitView['scopeType'];

/**
 * Thrown into plugin code by `context.config.unit()` and
 * `context.secrets.unit()` when the consent unit the plugin is acting for is
 * not served: the plugin or the unit is switched off, the unit is dormant
 * (its settings, or the server's, do not conform), the household or user has
 * not switched the plugin on, or the plugin is uninstalled (#390, #581).
 * Plugin code reading settings it is not served for gets this, never `{}`,
 * so it cannot mistake "not served" for "nothing set".
 *
 * It is thrown too when the call runs outside the plugin's own actor scope,
 * where there is no unit to read: `scopeType` is then `null`.
 *
 * It carries the plugin's slug and the unit's scope type only, never a
 * household or user id and never a setting or secret, so a plugin that logs
 * it spills nothing. `code` is stable, for a plugin to recognise it without
 * importing anything from the server.
 */
export class PluginUnitNotServedError extends Error {
  override readonly name = 'PluginUnitNotServedError';
  readonly code = 'PLUGIN_UNIT_NOT_SERVED' as const;

  constructor(
    readonly pluginSlug: string,
    readonly scopeType: PluginUnitScopeType | null,
  ) {
    super(
      scopeType === null
        ? `Plugin '${pluginSlug}' is not acting for a consent unit of its own, so it has no unit settings to read`
        : `Plugin '${pluginSlug}' is not served for the ${scopeType} consent unit it is acting for`,
    );
  }
}
