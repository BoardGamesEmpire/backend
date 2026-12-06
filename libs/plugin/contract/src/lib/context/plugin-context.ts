import type { PluginActorView } from './plugin-actor-view.js';
import type { PluginHttp } from './plugin-http.js';

/**
 * The capability surface the host hands a plugin factory (#59). Plugins
 * receive ONLY this — never host DI, never raw infrastructure services.
 * Worker mode (#197) implements the same interface with host-side RPC
 * shims, so nothing here may assume in-process identity.
 *
 * Deliberately narrow: logger, config, the server's plugin secrets,
 * namespaced event emission, read-only actor access, and outbound HTTP — the
 * capabilities with concrete server machinery behind them today. The HTTP
 * client arrived with its first consumer, data-gateway plugins (#1083): it
 * is held to the plugin manifest's `outboundDomains` on every hop. A
 * `Response` can't cross a process boundary, so worker mode's shim rebuilds
 * it on the plugin's side (#197). Category context wrappers join the
 * interface with their first consumers (#61 storage drivers) per the
 * concrete-first rule — an untestable speculative binding helps nobody.
 */
export interface PluginContext {
  readonly actor: PluginActorAccessor;
  readonly config: PluginConfigAccessor;
  readonly events: PluginEventPublisher;
  readonly http: PluginHttp;
  readonly logger: PluginLogger;
  readonly pluginId: string;

  /**
   * The plugin secrets (#581), held apart from `config`: a credential never
   * sits in the settings document, so a plugin that logs its settings spills
   * none.
   */
  readonly secrets: PluginSecretAccessor;

  readonly slug: string;
}

/**
 * Structural logging surface. The in-process implementation wraps the host
 * logger with a `plugin:<slug>` context so every line a plugin writes is
 * attributable; keeping the interface structural (rather than exposing the
 * host logger class) is what lets the worker shim forward log calls over
 * RPC without pretending to be pino.
 */
export interface PluginLogger {
  debug(message: string): void;
  error(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

/**
 * Read access to the plugin's SERVER-scope configuration (`Plugin.config`).
 * Snapshots are hot-reloaded across processes via the config pub/sub
 * channel; `current()` always returns the latest complete snapshot, never a
 * mid-refresh view. Household-scope configuration is a per-request concern
 * and arrives with the category context wrappers, not here.
 */
export interface PluginConfigAccessor {
  current(): Readonly<Record<string, unknown>>;
}

/**
 * Read access to the server's plugin secrets (#581): each secret the active
 * manifest's `config.server.secrets` declares and a server admin has set,
 * name to value, decrypted in the process that loads the plugin. They are
 * refreshed on the same reload channel as the settings snapshot, and
 * `current()` always returns the latest complete, frozen record.
 *
 * Check that a secret is there before using it, even one the manifest
 * declares `required`. A secret that no longer decrypts (the server's
 * encryption key changed) is left out and logged for the operator, never
 * thrown into plugin code, and a plugin whose secrets could not be read as
 * it loaded starts with none until the next reload.
 */
export interface PluginSecretAccessor {
  current(): Readonly<Record<string, string>>;
}

/**
 * Emission into the host event bus, restricted to the events the manifest
 * DECLARED (`events.emits`, all under `plugin.<slug>.*`). Undeclared names
 * throw — consent surfaces showed admins the declared list at install time,
 * so emitting outside it is a contract violation, not a soft warning.
 */
export interface PluginEventPublisher {
  emit(eventName: string, payload: unknown): void;
}

/**
 * Read-only view of the CLS actor. Plugins can inspect who triggered the
 * current execution but can never set or forge it — population happens only
 * through the host's sanctioned scope openers.
 */
export interface PluginActorAccessor {
  current(): PluginActorView | null;
}
