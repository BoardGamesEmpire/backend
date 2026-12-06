import type { Prisma } from '../client';
import type { PluginScopeCoordinates, PluginUnitCoordinates } from './plugin-grant.constants';
import { scopeCoordinatesOfUnit } from './plugin-grant.constants';

/**
 * The names of the plugin secrets set for each (consent unit, plugin) pair a
 * caller asked about (#581). Answers an empty set for a pair asked about with
 * nothing set.
 */
export interface SetSecretNames {
  /**
   * The names set for the plugin in the unit. Throws a `RangeError` for a
   * unit or plugin the caller didn't ask about: an empty answer there would
   * read as "nothing set" and judge the unit's settings on names never read.
   */
  of(unit: PluginUnitCoordinates, pluginId: string): ReadonlySet<string>;
}

/** The key one consent unit's rows share: its scope type and id. */
const unitKeyOf = ({ scopeType, scopeId }: PluginScopeCoordinates): string => `${scopeType}:${scopeId}`;

/**
 * The names of the plugin secrets set for several consent units and plugins,
 * in one query that selects names and never the ciphertext (#581).
 *
 * Settings conform only when every required secret is set, so every reader
 * that judges conformance needs these names. The ability read
 * (`@bge/permissions`) and the catalog count (`@bge/permission-catalog`)
 * live outside the plugin runtime that owns the secrets and don't depend on
 * it, so the question lives here, beside the unit-enablement rule they share;
 * the runtime's own readers, such as the inventory, ask it the same way. The
 * runtime's `PluginSecretService` stays the one reader of `ciphertext`.
 *
 * Several units at once, because a reader judges lists: a household or user
 * unit's conformance needs the Server unit's names as well as its own, and
 * the catalog count judges many households for many plugins in a fixed
 * number of queries, not one per unit.
 *
 * A name the active manifest no longer declares can be in a set: the caller
 * judges by its declarations and ignores the rest. No query runs when no
 * plugin or no unit is asked about.
 */
export async function loadSetSecretNames(
  db: Pick<Prisma.TransactionClient, 'pluginSecret'>,
  input: { readonly pluginIds: readonly string[]; readonly units: readonly PluginUnitCoordinates[] },
): Promise<SetSecretNames> {
  const pluginIds = [...new Set(input.pluginIds)];
  const units = new Map(input.units.map((unit) => [unitKeyOf(scopeCoordinatesOfUnit(unit)), unit]));
  const names = new Map<string, Map<string, Set<string>>>(
    [...units.keys()].map((unitKey) => [unitKey, new Map(pluginIds.map((pluginId) => [pluginId, new Set<string>()]))]),
  );

  if (pluginIds.length > 0 && units.size > 0) {
    const rows = await db.pluginSecret.findMany({
      where: {
        pluginId: { in: pluginIds },
        OR: [...units.values()].map((unit) => scopeCoordinatesOfUnit(unit)),
      },
      select: { pluginId: true, scopeType: true, scopeId: true, name: true },
    });

    for (const row of rows) {
      names.get(unitKeyOf(row))?.get(row.pluginId)?.add(row.name);
    }
  }

  return {
    of: (unit, pluginId) => {
      const set = names.get(unitKeyOf(scopeCoordinatesOfUnit(unit)))?.get(pluginId);
      if (set === undefined) {
        throw new RangeError(
          `Plugin secret names were not loaded for plugin '${pluginId}' in unit ${JSON.stringify(unit)}`,
        );
      }

      return set;
    },
  };
}
