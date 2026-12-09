import type { PluginCategory, PluginExecutionMode } from '@bge/database';

/**
 * The categories whose plugins can run in a separate process (#197).
 * Empty until the DataGateway driver proxy ships; the policy reads it through
 * `SEPARATE_PROCESS_CATEGORIES_TOKEN`, so a spec can name a category without
 * the shipped set changing (#579).
 */
export const SEPARATE_PROCESS_CATEGORIES: ReadonlySet<PluginCategory> = new Set<PluginCategory>();

/** Injection token for the categories that can run apart; the default is `SEPARATE_PROCESS_CATEGORIES`. */
export const SEPARATE_PROCESS_CATEGORIES_TOKEN = Symbol('SEPARATE_PROCESS_CATEGORIES_TOKEN');

/**
 * What the policy knows about one plugin's execution mode (#197). `effective`
 * is the mode the server runs it in and is never stored. `requested` is the
 * author's wish from the manifest, `null` when the manifest is silent.
 * `override` is the server admin's choice, `null` when none is set.
 */
export interface ExecutionModeReading {
  readonly effective: PluginExecutionMode;
  readonly override: PluginExecutionMode | null;
  readonly requested: PluginExecutionMode | null;
}
