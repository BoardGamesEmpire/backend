import type { Prisma } from '../client';
import type { PluginActiveManifest, PluginSettingsPart } from './plugin-active-manifest-reader';
import type { PluginScopeCoordinates, PluginUnitCoordinates } from './plugin-grant.constants';
import { scopeCoordinatesOfUnit } from './plugin-grant.constants';

/**
 * The names of the plugin secrets set for each (consent unit, plugin) pair a
 * caller asked about (#581). Answers an empty set for a pair asked about with
 * nothing set.
 *
 * A caller may leave out a plugin whose active manifest requires no secret in
 * the part it judges, and then passes that plugin an empty set itself without
 * asking `of`, which would throw and fail a whole list over one plugin;
 * {@link loadJudgedSecretNames} keeps to that.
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

/** The Server unit, whose plugin secrets every unit's judgment reads. */
const SERVER_UNIT: PluginUnitCoordinates = { scopeType: 'Server' };

/** No plugin secret read: what a part that requires none is judged holding (#581). */
const NO_SECRET_NAMES: ReadonlySet<string> = new Set<string>();

/** A plugin a reader judges, with its active manifest: `null` when the stored manifest cannot be read. */
export interface JudgedPlugin {
  readonly id: string;
  readonly manifest: PluginActiveManifest | null;
}

/** The secret names `pluginUnitDormancyOf` takes for one unit of one plugin (#581). */
export interface JudgedSecretSets {
  /** The Server unit's names, judged for every unit; empty where the server part requires no secret. */
  readonly serverSecrets: ReadonlySet<string>;

  /**
   * A household's or user's own names, judged by its own part; empty for the
   * Server unit, whose names are `serverSecrets`, and where the unit's part
   * requires no secret (#228).
   */
  readonly unitSecrets: ReadonlySet<string>;
}

/** The secret names {@link loadJudgedSecretNames} read, for each unit and plugin it was given. */
export interface JudgedSecretNames {
  /**
   * The sets the dormancy builder takes for the plugin in the unit. Throws a
   * `RangeError` for a plugin it was not given, or for a unit it did not read
   * when the plugin requires a secret there.
   */
  of(unit: PluginUnitCoordinates, pluginId: string): JudgedSecretSets;
}

/**
 * The plugin secret names a reader needs to judge `units` of `plugins`, in at
 * most one query (#581).
 *
 * Settings conform only when every required secret is set, and only required
 * secrets count, so only a plugin whose active manifest requires one in a
 * part the units are judged by is read: the server part for every unit, the
 * household part for a household, the user part for a user (#228). A list of
 * plugins that require none costs no query, and every other answers an empty
 * set without one.
 */
export async function loadJudgedSecretNames(
  db: Pick<Prisma.TransactionClient, 'pluginSecret'>,
  input: { readonly plugins: readonly JudgedPlugin[]; readonly units: readonly PluginUnitCoordinates[] },
): Promise<JudgedSecretNames> {
  const manifests = new Map(input.plugins.map(({ id, manifest }) => [id, manifest]));
  const requires = (manifest: PluginActiveManifest | null, part: PluginSettingsPart): boolean =>
    manifest?.requiresSecrets[part] === true;
  const judgesHousehold = input.units.some((unit) => unit.scopeType === 'Household');
  const judgesUser = input.units.some((unit) => unit.scopeType === 'User');
  const names = await loadSetSecretNames(db, {
    pluginIds: input.plugins
      .filter(
        ({ manifest }) =>
          requires(manifest, 'server') ||
          (judgesHousehold && requires(manifest, 'household')) ||
          (judgesUser && requires(manifest, 'user')),
      )
      .map(({ id }) => id),
    units: [SERVER_UNIT, ...input.units],
  });

  return {
    of: (unit, pluginId) => {
      const manifest = manifests.get(pluginId);

      if (manifest === undefined) {
        throw new RangeError(`Plugin secret names were not loaded for plugin '${pluginId}'`);
      }

      const unitPart = unitPartOf(unit);

      return {
        serverSecrets: requires(manifest, 'server') ? names.of(SERVER_UNIT, pluginId) : NO_SECRET_NAMES,
        unitSecrets: unitPart !== null && requires(manifest, unitPart) ? names.of(unit, pluginId) : NO_SECRET_NAMES,
      };
    },
  };
}

/** The settings part a unit's own settings are judged by; `null` for the Server unit, whose settings are the server's. */
function unitPartOf(unit: PluginUnitCoordinates): Exclude<PluginSettingsPart, 'server'> | null {
  switch (unit.scopeType) {
    case 'Household':
      return 'household';

    case 'User':
      return 'user';

    default:
      return null;
  }
}
