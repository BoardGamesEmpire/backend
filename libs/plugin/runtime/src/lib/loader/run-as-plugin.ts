import type { PluginActorScope } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';

/**
 * Runs `work` as a plugin's Server-wide self. `reason` names what the server
 * was doing, for the plugin's trigger when no actor is in scope, and is all
 * that says what caused the work when it runs from a scope with nobody in it
 * (#197).
 */
export type RunAsPlugin = <T>(reason: string, work: () => T) => T;

/**
 * How the server runs the plugin `pluginId`'s code as the plugin's
 * Server-wide self, through `scope`: never with the authority of whoever set
 * it running, who is recorded as its trigger alone (#60, #197).
 */
export function runAsServerPlugin(scope: PluginActorScope, pluginId: string): RunAsPlugin {
  return (reason, work) => scope.run(pluginId, SERVER_PLUGIN_UNIT, reason, work);
}
