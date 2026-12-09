import type { Plugin } from '@bge/database';
import type { PluginContext } from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';

/** What the loader hands a starter for one plugin, once everything about it is read and checked (#197). */
export interface PluginStartInput {
  /** The plugin's context, built for the install being loaded, with its settings and secrets primed. */
  readonly context: PluginContext;

  /** The entrypoint's real path, already proven to lie inside `rootDir`. */
  readonly entrypoint: string;

  /** The plugin's manifest, re-validated from its row. */
  readonly manifest: PluginManifest;

  readonly plugin: Plugin;

  /** The artifact directory the plugin runs from. */
  readonly rootDir: string;
}

/** A plugin a starter has run (#197). */
export interface StartedPlugin {
  /**
   * Lets go of the plugin (#1686): runs its `dispose` hook as the plugin
   * in-process, or asks its separate process to dispose of it and exit. It
   * never rejects, and a second call returns the first call's promise.
   */
  readonly dispose: () => Promise<void>;

  /**
   * What the loader checks with its category's product check and registers:
   * the factory's product in-process, or what stands for it in this process
   * when the plugin runs in a separate one.
   */
  readonly product: unknown;
}

/**
 * How the loader runs a plugin's factory in one execution mode (#197). The
 * loader picks the starter by the plugin's effective execution mode, and
 * does everything around it the same way for both: the checks before, and
 * the product check, registration and quarantine after.
 */
export interface PluginStarter {
  start(input: PluginStartInput): Promise<StartedPlugin>;
}

/** Injection token for the starter that runs a plugin in this process (#197). */
export const IN_PROCESS_PLUGIN_STARTER = Symbol('IN_PROCESS_PLUGIN_STARTER');

/** Injection token for the starter that runs a plugin in a separate process (#197). */
export const SEPARATE_PROCESS_PLUGIN_STARTER = Symbol('SEPARATE_PROCESS_PLUGIN_STARTER');
