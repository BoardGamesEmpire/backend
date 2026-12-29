import type { Plugin } from '@bge/database';
import type { PluginModuleOptions } from '@bge/plugin';
import { revalidateStoredManifest } from '@bge/plugin';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';

/** A plugin's stored manifest, or `null` when it can no longer be read (#1099). */
export const storedManifestOf = (plugin: Plugin, options: PluginModuleOptions): PluginManifest | null => {
  class UnreadableManifest extends Error {}

  try {
    return revalidateStoredManifest(plugin, options, () => new UnreadableManifest()).manifest;
  } catch (err) {
    if (err instanceof UnreadableManifest) {
      return null;
    }

    throw err;
  }
};
