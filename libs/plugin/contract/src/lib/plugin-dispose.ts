/**
 * A plugin's optional hook for letting go of what it holds: open handles,
 * timers, connections. The server calls it whenever it drops its copy of the
 * plugin (an uninstall, a product the server refused, a quarantine, a
 * shutdown) and, for a plugin running in its own process, before it ends that
 * process (#1686, #197).
 *
 * A category's product carries it where that category's product can: an
 * object product has a `dispose` method, and a data-gateway plugin, whose
 * product is a driver-factory function, sets `dispose` on that function. The
 * server finds it on either; a `dispose` that is not a function is ignored.
 *
 * The hook runs as the plugin, so it may use the plugin's own context but
 * never an authority borrowed from whoever caused the drop. It gets
 * `PLUGIN_DISPOSE_TIMEOUT_MS` to settle: one that throws or never settles is
 * logged, and the plugin is dropped regardless. In a separate process the
 * server waits that long and a 2 s margin, 12 s in all, for the process's
 * whole stop: its drivers' disposes, then this hook, get 4 s each, so a hook
 * that fits in 4 s fits in both modes.
 */
export interface PluginDisposable {
  dispose?(): void | Promise<void>;
}

/** How long the server waits for a plugin's `dispose` to settle before dropping the plugin anyway (#1686). */
export const PLUGIN_DISPOSE_TIMEOUT_MS = 10_000;
