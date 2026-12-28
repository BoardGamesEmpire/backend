import type { DatabaseService, PluginRegistrySource, PluginReleaseChannel } from '@bge/database';
import type { PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_RELEASE_CHANNELS } from '@boardgamesempire/plugin-manifest';
import {
  MANIFEST_RELEASE_CHANNEL_TO_PRISMA,
  PRISMA_RELEASE_CHANNEL_TO_MANIFEST,
} from '../registry/plugin-release-channel.map';

/**
 * Which release channels apply to what (#1101, #1099), and the one order a set
 * of them is stored in. Channels are lowercase here, as the manifest writes
 * them, and `Stable`/`Beta`/`Dev` in the database.
 */

/** Release channels as manifest values, in `PLUGIN_RELEASE_CHANNELS` order. */
export const toManifestChannels = (channels: readonly PluginReleaseChannel[]): PluginReleaseChannelValue[] => {
  const enabled = new Set(channels.map((channel) => PRISMA_RELEASE_CHANNEL_TO_MANIFEST[channel]));

  return PLUGIN_RELEASE_CHANNELS.filter((channel) => enabled.has(channel));
};

/**
 * The release channels the server accepts, as manifest values in
 * `PLUGIN_RELEASE_CHANNELS` order. Read fresh on each call.
 */
export const readServerChannels = async (
  db: Pick<DatabaseService, 'systemSetting'>,
): Promise<PluginReleaseChannelValue[]> => {
  const { pluginReleaseChannels } = await db.systemSetting.findUniqueOrThrow({
    where: { singleton: true },
    select: { pluginReleaseChannels: true },
  });

  return toManifestChannels(pluginReleaseChannels);
};

/** A set of channels in the one order it is stored in, the more settled first, each once. */
export const inStoredOrder = (channels: readonly PluginReleaseChannel[]): PluginReleaseChannel[] =>
  PLUGIN_RELEASE_CHANNELS.map((channel) => MANIFEST_RELEASE_CHANNEL_TO_PRISMA[channel]).filter((channel) =>
    channels.includes(channel),
  );

export const sameChannels = (a: readonly PluginReleaseChannel[], b: readonly PluginReleaseChannel[]): boolean =>
  a.length === b.length && a.every((channel) => b.includes(channel));

/**
 * The release channels accepted from a registry: the source's own set in place
 * of the server's (#1101), and a plugin's extra channels on top of whichever of
 * the two applies (#1099). A source with no set of its own, stored empty,
 * follows the server's, and so does `null`, for a plugin from no registry.
 * The extras count for one plugin in the registry it follows, which the caller
 * answers for.
 */
export const channelsFor = (
  source: Pick<PluginRegistrySource, 'releaseChannels'> | null,
  serverChannels: readonly PluginReleaseChannelValue[],
  extra: readonly PluginReleaseChannel[] = [],
): PluginReleaseChannelValue[] => {
  const own = source?.releaseChannels ?? [];
  const accepted = new Set([
    ...(own.length === 0 ? serverChannels : toManifestChannels(own)),
    ...toManifestChannels(extra),
  ]);

  return PLUGIN_RELEASE_CHANNELS.filter((channel) => accepted.has(channel));
};
