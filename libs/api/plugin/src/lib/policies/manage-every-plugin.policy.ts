import { Action, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { accessExtent } from '@bge/permissions';

/**
 * The gate on changing the server's registry sources (#1101): managing every
 * plugin, with no condition.
 *
 * A bare `can(manage, Plugin)` passes on a rule limited to one plugin. A
 * registry source belongs to no plugin, so there is no record a later check
 * could hold such a rule to, and removing one lists every plugin installed
 * from it. No API key can be limited that way today (`acceptsPin`); this gate
 * doesn't rely on it.
 */
export const canManageEveryPlugin = (ability: AppAbility): boolean =>
  accessExtent([ability], Action.manage, ResourceType.Plugin) === 'all';
