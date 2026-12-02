import type { PluginUnit } from '@bge/actor-context';
import type { DatabaseService, Prisma } from '@bge/database';
import { scopeCoordinatesOfUnit } from '@bge/database';

/** A plugin whose latest consent act is asked for, with the time of its current install. */
export interface LatestConsentActPlugin {
  readonly id: string;
  readonly installedAt: Date;
}

/**
 * When a consent unit last recorded a consent act for each of the given
 * plugins (#1153): the latest `decidedAt` per plugin id, read with one
 * `groupBy` so a list page costs one query, however long the page. A plugin
 * the unit never acted on is absent from the map.
 *
 * Acts are append-only and hold no foreign key to the plugin, so they outlive
 * an uninstall, but the uninstall deletes the consent decisions they made. A
 * reinstall reuses the plugin row with a new `installedAt`, so an act older
 * than the current install stands behind nothing, and the plugin is left out
 * of the map. Since that act is the latest, nothing in the current install is
 * newer. An install's own act carries the install time, so it is kept. An
 * uninstalled plugin answers with the latest act of its last install.
 *
 * The unit's coordinates come from the shared `scopeCoordinatesOfUnit`, the
 * one place that knows the Server unit is the empty-string sentinel and that
 * fails loudly on a forged consent scope.
 */
export async function latestConsentActs(
  client: DatabaseService | Prisma.TransactionClient,
  unit: PluginUnit,
  plugins: readonly LatestConsentActPlugin[],
): Promise<ReadonlyMap<string, Date>> {
  if (plugins.length === 0) {
    return new Map();
  }

  const { scopeType, scopeId } = scopeCoordinatesOfUnit(unit);
  const groups = await client.pluginConsentAct.groupBy({
    by: ['pluginId'],
    where: { pluginId: { in: plugins.map((plugin) => plugin.id) }, scopeType, scopeId },
    _max: { decidedAt: true },
  });
  const installedAtById = new Map(plugins.map((plugin) => [plugin.id, plugin.installedAt]));
  const latest = new Map<string, Date>();

  for (const group of groups) {
    const decidedAt = group._max.decidedAt;
    const installedAt = installedAtById.get(group.pluginId);

    if (decidedAt === null || installedAt === undefined || decidedAt.getTime() < installedAt.getTime()) {
      continue;
    }

    latest.set(group.pluginId, decidedAt);
  }

  return latest;
}
