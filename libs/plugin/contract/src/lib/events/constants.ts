/**
 * Lifecycle event names for the plugin subsystem (#59). Values are the
 * EventEmitter2 routing keys; classes in runtime carry them as
 * `static readonly eventName` per the emit-site convention (#57).
 *
 * NOTE: `plugin.config_updated` is intentionally shared by THREE classes —
 * `PluginConfigUpdatedEvent` (server-scope `Plugin.config`),
 * `HouseholdPluginConfigUpdatedEvent` (per-household `HouseholdPlugin.config`)
 * and `UserPluginConfigUpdatedEvent` (per-user `UserPlugin.config`, #228).
 * Listeners that care about the distinction discriminate on `instanceof`
 * (or `subject`), not on the routing key.
 *
 * `plugin.re_consent_requested` is likewise shared by a household and a user
 * class (#1149): it announces that an activation left a unit owing consent
 * under the new manifest, whichever update first asked for it (#1153), and
 * changes no unit enablement. `plugin.updated` is shared the same way (#1153): the activation
 * left a switched-on unit owing nothing, and a unit gets one of the two,
 * never both.
 *
 * Every consent act leaves one lifecycle event naming it (#1153). Install's
 * act rides `plugin.installed` and update approval's `plugin.update_approved`;
 * a switch-on, toggle or review, whichever consent unit it was made for, is
 * `plugin.unit_switched_on` when the act
 * switched the unit on, otherwise `plugin.consent_refused` when it refused
 * any permission, otherwise `plugin.consent_given`. A switch no act caused
 * is `plugin.unit_switched_on` or `plugin.unit_switched_off`, at every scope,
 * the server's included; the scope rides the event, not the routing key.
 *
 * Every kind records a cause, never a stored state (#1153). No kind
 * announces a consent decision on its own: a decision rides the act that
 * made it, an update approval's changed decisions ride `plugin.update_approved`,
 * and the pre-consents a rejected staged update deleted ride
 * `plugin.update_rejected`.
 *
 * `plugin.execution_mode_changed` records a server admin setting or clearing
 * the plugin's execution mode override (#197, #579); the mode itself is worked
 * out when read and never stored, so the override is what changed.
 *
 * No event announces dormancy. Whether a household's unit can run is worked
 * out when read, from the active manifest's scope and the unit's retained
 * configuration (#1151), so there is no stored transition to announce.
 */
export enum PluginEvent {
  Installed = 'plugin.installed',
  Uninstalled = 'plugin.uninstalled',
  ConfigUpdated = 'plugin.config_updated',
  UpdateCheckCompleted = 'plugin.update_check_completed',
  UpdatePending = 'plugin.update_pending',
  UpdateApproved = 'plugin.update_approved',
  UpdateRejected = 'plugin.update_rejected',
  LoadFailed = 'plugin.load_failed',
  ReconsentRequested = 'plugin.re_consent_requested',
  ConsentGiven = 'plugin.consent_given',
  ConsentRefused = 'plugin.consent_refused',
  UnitSwitchedOn = 'plugin.unit_switched_on',
  UnitSwitchedOff = 'plugin.unit_switched_off',
  Updated = 'plugin.updated',
  ExecutionModeChanged = 'plugin.execution_mode_changed',
}

/**
 * Wildcard for the Phase B lifecycle listener (dedicated
 * `plugin_lifecycle_events` writes). Also matches plugin-EMITTED
 * domain events (`plugin.<slug>.*`, #59 events.emits namespace), so the
 * listener must filter on `instanceof MutationEvent` subclasses from runtime
 * rather than trusting the routing key alone.
 */
export const PLUGIN_EVENT_WILDCARD = 'plugin.**' as const;
