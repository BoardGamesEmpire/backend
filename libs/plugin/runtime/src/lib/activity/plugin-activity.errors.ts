/**
 * Typed failures of the plugin activity read (#67). Domain errors, not HTTP
 * exceptions: the API filter owns the status mapping and the localized copy,
 * as it does for every other plugin error.
 */

/**
 * No `Plugin` row exists for the slug, or, on a household's or a user's view,
 * the plugin is uninstalled and none of its activity counts against them. The
 * one answer for both, so those views can't tell a plugin the server once ran
 * from one it never had (#67).
 */
export class PluginActivityNotFoundError extends Error {
  override readonly name = 'PluginActivityNotFoundError';

  constructor(readonly pluginSlug: string) {
    super(`There's no plugin '${pluginSlug}'`);
  }
}

/**
 * Why a requested range was refused (#67): its start is not before its end,
 * it ends more than a minute in the future, it starts more than 365 days ago,
 * or it spans more than 365 days. A start no older than 365 days, the Day
 * retention, means the bucket holding it has not been swept yet, so a read
 * never shows a swept period as one with no activity.
 */
export type PluginActivityRangeRefusal = 'from_after_to' | 'from_too_old' | 'span_too_long' | 'to_in_future';

/** The requested range can't be read, for {@link PluginActivityRangeRefusal} `reason`. */
export class PluginActivityRangeError extends Error {
  override readonly name = 'PluginActivityRangeError';

  constructor(readonly reason: PluginActivityRangeRefusal) {
    super(`The plugin activity range was refused: ${reason}`);
  }
}
