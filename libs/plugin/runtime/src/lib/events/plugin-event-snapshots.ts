import type { HouseholdPlugin, UserPlugin } from '@bge/database';

/**
 * What a lifecycle event carries of the unit enablement it is about, one copy
 * of each shape (#1150). A consent act, the unit lifecycle and an update all
 * announce switches, and a field added to one writer's snapshot and not
 * another's would make the same transition read differently depending on who
 * wrote it.
 */

/** A household's unit enablement, as its switch events and the re-consent announcement carry it. */
export function householdSwitchSnapshot(row: HouseholdPlugin) {
  const { id, householdId, pluginId, enabled } = row;

  return { id, householdId, pluginId, enabled };
}

/** A user's unit enablement, as its switch events and the re-consent announcement carry it. */
export function userSwitchSnapshot(row: UserPlugin) {
  const { id, userId, pluginId, enabled } = row;

  return { id, userId, pluginId, enabled };
}
