import type { PluginActivityCounter } from '@bge/database';

/** What every sample carries, whatever its counter. */
interface PluginActivitySampleBase {
  /** How long it took, for the counters that time anything. Left out, it adds nothing to the duration sum. */
  readonly durationMs?: number;

  /** Whether it ended in an error. A failed sample still counts, and also counts as an error. */
  readonly failed: boolean;

  /**
   * Which install of the plugin did it: the plugin row's `installedAt` as the
   * loader read it (#1083). A reinstall keeps the row and stamps a new one,
   * so a flush can tell counts of an earlier install and leave them out (#67).
   */
  readonly installedAt: Date;

  readonly pluginId: string;
  readonly slug: string;
}

/**
 * One thing a plugin did, as a hook reports it to the recorder (#67). The
 * recorder works out which consent unit it counts against, so a hook never
 * names a household or user.
 *
 * The label is in the counter's own vocabulary: the canonical declared host,
 * the event name or the driver operation, and for a `Refusal` one of the
 * fixed {@link PluginActivityRefusal} reasons, which the compiler holds a
 * refusal to. Never a refused host.
 */
export type PluginActivitySample =
  | (PluginActivitySampleBase & {
      readonly counter: Exclude<PluginActivityCounter, typeof PluginActivityCounter.Refusal>;
      readonly label: string;
    })
  | (PluginActivitySampleBase & {
      readonly counter: typeof PluginActivityCounter.Refusal;
      readonly label: PluginActivityRefusal;
    });

/**
 * Why a plugin was refused, the only labels a `Refusal` sample carries
 * (#67). A fixed set, so a refused host never becomes a label.
 */
export type PluginActivityRefusal =
  'configured_domains' | 'outbound_http_policy' | 'undeclared_emit' | 'undeclared_host';
