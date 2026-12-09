import type { PluginNotLoadedReason, PrismaClient } from '../client';
import { freshLoadHeartbeat } from './plugin-load';

/** One process role's account of a plugin it is not running (#197). */
export interface PluginNotRunningInRole {
  readonly processRole: string;
  readonly reason: PluginNotLoadedReason;
}

/**
 * Which process roles have skipped each of these installs, and why (#197): a
 * plugin load record that names the install's `installedAt` and a reason, with
 * a heartbeat the artifact sweep still honours. One entry per (slug, process
 * role), ordered by process role, however many processes of that role wrote
 * one. A plugin no process skipped is left out of the map.
 *
 * One query for the whole list, and none when it is empty, so a page asks once.
 * A record from an earlier install or a process that died without cleaning up
 * says nothing about the plugin now, so neither is read. The caller passes only
 * the plugins it reports this for (the inventory: those switched on), since a
 * process writes the record before anyone switches the plugin off and keeps it
 * until it shuts down.
 */
export async function listNotRunning(
  db: Pick<PrismaClient, 'pluginProcessLoad'>,
  plugins: readonly { readonly installedAt: Date; readonly slug: string }[],
  now: Date = new Date(),
): Promise<ReadonlyMap<string, readonly PluginNotRunningInRole[]>> {
  const notRunning = new Map<string, PluginNotRunningInRole[]>();

  if (plugins.length === 0) {
    return notRunning;
  }

  const records = await db.pluginProcessLoad.findMany({
    where: {
      OR: plugins.map(({ slug, installedAt }) => ({ slug, installedAt })),
      notLoadedReason: { not: null },
      heartbeatAt: freshLoadHeartbeat(now),
    },
    select: { slug: true, processRole: true, notLoadedReason: true },
    orderBy: [{ slug: 'asc' }, { processRole: 'asc' }],
  });

  for (const { slug, processRole, notLoadedReason } of records) {
    const roles = notRunning.get(slug) ?? [];

    if (notLoadedReason === null || roles.some((entry) => entry.processRole === processRole)) {
      continue;
    }

    roles.push({ processRole, reason: notLoadedReason });
    notRunning.set(slug, roles);
  }

  return notRunning;
}
