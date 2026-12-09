import type { PluginActorView } from './plugin-actor-view.js';
import type { PluginHttp } from './plugin-http.js';

/**
 * The capability surface the host hands a plugin factory (#59). Plugins
 * receive ONLY this — never host DI, never raw infrastructure services.
 * The separate-process execution mode (#197) implements the same interface
 * with host-side RPC shims, so nothing here may assume in-process identity.
 *
 * Deliberately narrow: logger, settings, plugin secrets, namespaced event
 * emission, read-only actor access, and outbound HTTP — the
 * capabilities with concrete server machinery behind them today. The HTTP
 * client arrived with its first consumer, data-gateway plugins (#1083): it
 * is held to the plugin manifest's `outboundDomains` on every hop. A
 * `Response` can't cross a process boundary, so the separate-process mode's shim
 * rebuilds it on the plugin's side (#197). Category context wrappers join the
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
 * host logger class) is what lets the separate-process shim forward log calls over
 * RPC without pretending to be pino.
 */
export interface PluginLogger {
  debug(message: string): void;
  error(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}

/**
 * Read access to the plugin's settings (#581).
 */
export interface PluginConfigAccessor {
  /**
   * The server's settings (`Plugin.config`). Snapshots are hot-reloaded
   * across processes via the settings reload channel; `current()` always
   * returns the latest complete snapshot, never a mid-refresh view.
   */
  current(): Readonly<Record<string, unknown>>;

  /**
   * The settings of the consent unit the plugin is acting for: a
   * household's or a user's own document, read from the database on every
   * call, so a settings write is seen on the next one (#581, #228). For the
   * Server unit it answers what `current()` does. A unit whose kind the
   * manifest's `config` has no part for has no settings, and answers `{}`.
   *
   * Rejects with `PluginUnitNotServedError` when that unit is not served
   * (switched off, dormant, or never switched on), and outside the plugin's
   * own actor scope: never `{}` in place of a refusal (#390).
   */
  unit(): Promise<Readonly<Record<string, unknown>>>;
}

/**
 * Read access to the plugin secrets (#581): each secret the active manifest
 * declares in a settings part and someone has set, name to value, decrypted
 * in the process that loads the plugin, as a frozen record.
 *
 * Check that a secret is there before using it, even one the manifest
 * declares `required`. A secret that no longer decrypts (the server's
 * encryption key changed) is left out and logged for the operator, never
 * thrown into plugin code.
 */
export interface PluginSecretAccessor {
  /**
   * The server's secrets, from `config.server.secrets`, which a server admin
   * sets. They are refreshed on the same reload channel as the settings
   * snapshot, and `current()` always returns the latest complete record. A
   * plugin whose secrets could not be read as it loaded starts with none
   * until the next reload.
   */
  current(): Readonly<Record<string, string>>;

  /**
   * The secrets of the consent unit the plugin is acting for: a household's
   * or a user's own, from its part's `secrets`, read and decrypted on every
   * call, so a rotation is seen on the next one (#581, #228). For the Server
   * unit it answers what `current()` does.
   *
   * Rejects with `PluginUnitNotServedError` when that unit is not served,
   * and outside the plugin's own actor scope, as `config.unit()` does.
   */
  unit(): Promise<Readonly<Record<string, string>>>;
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
