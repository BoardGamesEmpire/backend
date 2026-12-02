import { Action, ResourceType } from '@bge/database';
import type { AppAbility, ScopeComposer } from '@bge/permissions';
import { Unscoped } from '@bge/permissions';
import type { PluginServerInventoryCeiling } from '@bge/plugin';

/**
 * The column only the server's own plugin reads serve. Their gate asks about
 * it, and the server list and the plugin activity snapshot build their
 * ceiling from the rules that read it.
 */
export const SERVER_PLUGIN_COLUMN = 'installedAt';

/**
 * The set the server's plugin-wide reads cover: the server list and the
 * plugin activity snapshot (#67). It is every installed plugin, so it names
 * no scope of its own. The reason is a claim about the permission catalog,
 * checked beside the plugins controller's spec: a reach that is neither of
 * these two would make it false.
 *
 * Their ceiling is built from the rules that read {@link SERVER_PLUGIN_COLUMN},
 * the column their gate asks about. A caller can pass the gate on one rule
 * and hold `read:plugin:installed` beside it: a key with `read:plugin` pinned
 * to one plugin, say. Built from every rule, the ceiling would admit every
 * plugin's server columns, or its activity, through the grant the gate
 * refuses.
 */
export const SERVER_PLUGIN_LIST_SCOPE = Unscoped(
  'every installed plugin, for the server list and the plugin activity snapshot: the roles past the column ' +
    "gate read every row, and the one fixed filter, read:plugin:installed, is every user's and leaves out the " +
    'column the gate and the ceiling ask about',
);

/**
 * The ceiling of the server's plugin-wide reads, the server list and the
 * plugin activity snapshot (#67): {@link SERVER_PLUGIN_LIST_SCOPE}, composed
 * from the caller's rules that read {@link SERVER_PLUGIN_COLUMN} when the read
 * runs. One place, so the two reads can't come to bound different sets.
 */
export const serverPluginCeiling =
  (scopeComposer: ScopeComposer): PluginServerInventoryCeiling =>
  () =>
    scopeComposer.compose(ResourceType.Plugin, Action.read, SERVER_PLUGIN_LIST_SCOPE, SERVER_PLUGIN_COLUMN);

/**
 * The gate on the server's own plugin reads: the server list, the detail
 * read, the server consent surface, the staged update, the server feature
 * state and the plugin activity reads (#67). They serve provenance, install
 * history, consent topology and what each plugin did.
 *
 * A bare `can(read, Plugin)` would not keep users out. A type check passes on
 * any rule whatever its conditions, and every user holds
 * `read:plugin:installed`, the ceiling the unit lists compose against. That
 * grant is limited to the identity columns, so asking about a column it leaves
 * out is what tells it apart. `installedAt` is one: only the server reads
 * serve it. `read:plugin` and staff's wildcard carry no field list and pass,
 * and so does an API key's `read:plugin` pinned to one plugin's id.
 *
 * An API key's rule keeps its grant's field list, and PoliciesGuard asks the
 * key and its owner both. So a key passes only on a slug that reads every
 * column, and only when its owner passes too: a key holding
 * `read:plugin:installed` is refused whoever owns it.
 *
 * The check is type-level, so a key whose `read:plugin` is pinned to one
 * plugin passes it on every slug. The routes that address one plugin then
 * resolve their slug under the actor's ceiling, and answer a slug outside
 * it as not installed (#789).
 */
export const canReadServerPlugins = (ability: AppAbility): boolean =>
  ability.can(Action.read, ResourceType.Plugin, SERVER_PLUGIN_COLUMN);
