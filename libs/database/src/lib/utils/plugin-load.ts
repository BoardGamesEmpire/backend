import type { PrismaClient } from '../client';
import { PluginCategory } from '../client';

/**
 * A load record whose heartbeat is older than this no longer protects its
 * artifact directory from the sweep (#1094): the process that wrote it died
 * without cleaning up. Five missed heartbeats, so a slow database or a
 * paused process does not unprotect code it still runs.
 */
export const PLUGIN_LOAD_STALE_MS = 5 * 60_000;

/**
 * The heartbeat filter of a load record the artifact sweep still honours at
 * `now`, which every reader of the records uses (#1083, #197). `gt`, because
 * {@link staleLoadHeartbeat}, the sweep's filter, takes the bound itself: the
 * two meet without a gap or an overlap.
 */
export function freshLoadHeartbeat(now: Date): { gt: Date } {
  return { gt: staleLoadBound(now) };
}

/**
 * The heartbeat filter of a load record the artifact sweep deletes at `now`:
 * at the bound or older (#1094, #197). The complement of
 * {@link freshLoadHeartbeat}, from the same bound.
 */
export function staleLoadHeartbeat(now: Date): { lte: Date } {
  return { lte: staleLoadBound(now) };
}

function staleLoadBound(now: Date): Date {
  return new Date(now.getTime() - PLUGIN_LOAD_STALE_MS);
}

/**
 * The process roles that load plugins (#1096). The names are the ones the
 * launcher gives those processes, so they are not translated.
 */
export const PLUGIN_PROCESS_ROLES = ['api', 'coordinator'] as const;
export type PluginProcessRole = (typeof PLUGIN_PROCESS_ROLES)[number];

/**
 * Whether `value` names a process role that loads plugins (#197). A load
 * record's process role is a plain string column, so a reader parses it
 * before typing it as one.
 */
export function isPluginProcessRole(value: string): value is PluginProcessRole {
  return PLUGIN_PROCESS_ROLES.some((role) => role === value);
}

/**
 * The process role that loads plugins of this category (#1083): the
 * coordinator runs data-gateway plugins, and the api runs every other
 * category. The one place that is decided: each app takes its
 * `loadCategories` from {@link categoriesLoadedBy}, and a process that
 * doesn't load a plugin asks this which process role's load records to read.
 */
export function roleLoading(category: PluginCategory): PluginProcessRole {
  return category === PluginCategory.DataGateway ? 'coordinator' : 'api';
}

/**
 * The plugin categories a process of `processRole` loads: those
 * {@link roleLoading} gives it (#1083). Each category goes to exactly one
 * process role, so a category added later loads in the process role
 * `roleLoading` names, and nowhere else.
 */
export function categoriesLoadedBy(processRole: string): PluginCategory[] {
  return Object.values(PluginCategory).filter((category) => roleLoading(category) === processRole);
}

/**
 * Whether a running process of `processRole` has loaded this install of the
 * plugin (#1083): one of its load records names the install's `installedAt`,
 * says the load completed, and has a heartbeat the artifact sweep still
 * honours. The process role matters because an update can move a plugin
 * into another category without a reinstall: until the process of the old
 * process role restarts, its fresh record names the same install although
 * the process role that now loads it has not.
 *
 * One query and no cache, since the gateway worker asks on every call it
 * routes: a cached answer would outlive a clean shutdown, which deletes the
 * records so the next ask sees the plugin is no longer loaded.
 */
export async function hasLivePluginLoad(
  db: Pick<PrismaClient, 'pluginProcessLoad'>,
  plugin: { readonly installedAt: Date; readonly slug: string },
  processRole: string,
  now: Date = new Date(),
): Promise<boolean> {
  const record = await db.pluginProcessLoad.findFirst({
    where: {
      slug: plugin.slug,
      processRole,
      installedAt: plugin.installedAt,
      ready: true,
      heartbeatAt: freshLoadHeartbeat(now),
    },
    select: { slug: true },
  });

  return record !== null;
}

/**
 * Which of these plugins a running process has loaded (#1325):
 * {@link hasLivePluginLoad}'s rule, each plugin asked for in the process role
 * {@link roleLoading} gives its category, as one query for the whole list and
 * none when it is empty. Answers their slugs. No cache, for the same reason
 * as there.
 */
export async function listLivePluginLoads(
  db: Pick<PrismaClient, 'pluginProcessLoad'>,
  plugins: readonly { readonly category: PluginCategory; readonly installedAt: Date; readonly slug: string }[],
  now: Date = new Date(),
): Promise<ReadonlySet<string>> {
  if (plugins.length === 0) {
    return new Set();
  }

  const records = await db.pluginProcessLoad.findMany({
    where: {
      OR: plugins.map(({ category, installedAt, slug }) => ({ slug, installedAt, processRole: roleLoading(category) })),
      ready: true,
      heartbeatAt: freshLoadHeartbeat(now),
    },
    select: { slug: true },
  });

  return new Set(records.map(({ slug }) => slug));
}
