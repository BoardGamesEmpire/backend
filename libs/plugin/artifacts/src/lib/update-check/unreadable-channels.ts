import type { PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_RELEASE_CHANNELS } from '@boardgamesempire/plugin-manifest';

/**
 * The release channels among the releases a source's answer had that couldn't
 * be read (#1099). A skip on an unknown channel names none of them.
 */
export const unreadableChannels = (skips: readonly { readonly channel: string }[]): PluginReleaseChannelValue[] =>
  PLUGIN_RELEASE_CHANNELS.filter((channel) => skips.some((skip) => skip.channel === channel));
