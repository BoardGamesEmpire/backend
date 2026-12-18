import { PluginReleaseChannel } from '@bge/database';
import type { PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';

/**
 * Manifest release channel (lowercase, the `@boardgamesempire/plugin-manifest`
 * source of truth) → generated Prisma `PluginReleaseChannel` enum
 * (PascalCase). Like the category map, this is the ONE place the two
 * vocabularies are bridged, and its spec asserts it is total and injective in
 * both directions, so a channel added to one side without the other fails CI
 * rather than drifting silently (#1097).
 */
export const MANIFEST_RELEASE_CHANNEL_TO_PRISMA: Readonly<Record<PluginReleaseChannelValue, PluginReleaseChannel>> = {
  stable: PluginReleaseChannel.Stable,
  beta: PluginReleaseChannel.Beta,
  dev: PluginReleaseChannel.Dev,
};

/** Reverse lookup for surfacing a stored release channel back to its wire form. */
// eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Object.fromEntries types its keys as string; the bijection spec, not the compiler, proves the inverse covers every PluginReleaseChannel (#1321)
export const PRISMA_RELEASE_CHANNEL_TO_MANIFEST = Object.fromEntries(
  Object.entries(MANIFEST_RELEASE_CHANNEL_TO_PRISMA).map(([manifestValue, prismaValue]) => [
    prismaValue,
    manifestValue,
  ]),
) as Readonly<Record<PluginReleaseChannel, PluginReleaseChannelValue>>;
