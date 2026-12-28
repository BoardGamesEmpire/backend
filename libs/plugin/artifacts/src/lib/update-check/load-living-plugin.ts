import type { DatabaseService, Plugin } from '@bge/database';
import { PluginLifecycleNotFoundError, PluginLifecycleTombstonedError } from '@bge/plugin';
import { PLUGIN_SLUG_PATTERN } from '@boardgamesempire/plugin-manifest';

/**
 * The installed plugin with this slug, for a server admin's action on its
 * updates (#1099). An unknown slug is not found, an uninstalled plugin is
 * tombstoned.
 */
export const loadLivingPlugin = async (db: Pick<DatabaseService, 'plugin'>, slug: string): Promise<Plugin> => {
  // A slug no plugin can have is not asked about: a caller outside HTTP could
  // send Postgres a NUL byte, which it refuses in text.
  const plugin = PLUGIN_SLUG_PATTERN.test(slug) ? await db.plugin.findUnique({ where: { slug } }) : null;

  if (plugin === null) {
    throw new PluginLifecycleNotFoundError(slug);
  }

  if (plugin.uninstalledAt !== null) {
    throw new PluginLifecycleTombstonedError(plugin.slug, plugin.uninstalledAt);
  }

  return plugin;
};
