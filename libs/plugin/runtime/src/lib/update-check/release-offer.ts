import type { DatabaseService, Plugin, PluginRegistrySource } from '@bge/database';
import { PluginReleaseChannel } from '@bge/database';
import type { PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import { compareVersions, isNewerVersion, satisfiesBgeCompat } from '@boardgamesempire/plugin-manifest';
import { z } from 'zod';
import { PRISMA_RELEASE_CHANNEL_TO_MANIFEST } from '../registry/plugin-release-channel.map';
import { channelsFor, readServerChannels } from './accepted-channels';

/**
 * A release an update check found that says it fixes a security problem
 * (#1099), as the plugin's row keeps it. Its link isn't kept: a link can hold a
 * token, and the release that is offered has its own column for it.
 */
export interface KnownAdvisory {
  /** The BGE versions the release runs on; `null` when it names none. */
  readonly bgeCompat: string | null;

  readonly channel: PluginReleaseChannel;

  /** The registry that lists it; `null` when the plugin's author gave it. */
  readonly registrySlug: string | null;

  readonly securityAdvisory: string;
  readonly version: string;
}

const knownAdvisorySchema = z.object({
  bgeCompat: z.string().nullable(),
  channel: z.enum(PluginReleaseChannel),
  registrySlug: z.string().nullable(),
  securityAdvisory: z.string(),
  version: z.string(),
});

/** The stored advisories. One this server can't read is left out rather than failing the read. */
export const knownAdvisoriesOf = ({ knownAdvisories }: Pick<Plugin, 'knownAdvisories'>): KnownAdvisory[] =>
  Array.isArray(knownAdvisories)
    ? knownAdvisories.flatMap((stored) => {
        const read = knownAdvisorySchema.safeParse(stored);

        return read.success ? [read.data] : [];
      })
    : [];

/** Newest release first, and of those that agree on every one of `columns` the first. */
const newestDistinctBy = (
  advisories: readonly KnownAdvisory[],
  columns: readonly (keyof KnownAdvisory)[],
): KnownAdvisory[] =>
  advisories
    .filter(
      (advisory, position) =>
        advisories.findIndex((other) => columns.every((column) => other[column] === advisory[column])) === position,
    )
    .sort((a, b) => compareVersions(b.version, a.version));

/**
 * Advisories newest release first, each release's text once, as a person reads
 * them. The first of equals stays, so a list with the registry's first keeps
 * the registry's.
 */
export const distinctAdvisories = (advisories: readonly KnownAdvisory[]): KnownAdvisory[] =>
  newestDistinctBy(advisories, ['version', 'securityAdvisory']);

/**
 * Advisories newest release first, as a check stores them: one that differs
 * only in its source, release channel or BGE range is kept too, since those
 * decide whether each copy still stands when it is read.
 */
export const distinctAdvisoryCopies = (advisories: readonly KnownAdvisory[]): KnownAdvisory[] =>
  newestDistinctBy(advisories, ['version', 'securityAdvisory', 'registrySlug', 'channel', 'bgeCompat']);

/** What a release is judged against: the plugin's version, the channels it accepts and this server's version. */
export interface OfferTerms {
  readonly accepted: ReadonlySet<PluginReleaseChannelValue>;
  readonly bgeVersion: string;
  readonly current: string;
}

/** Newer than the plugin, and on a release channel it accepts. */
export const isUpdateFor = (
  { channel, version }: { readonly channel: PluginReleaseChannelValue; readonly version: string },
  { accepted, current }: OfferTerms,
): boolean => accepted.has(channel) && isNewerVersion(version, current);

/** Whether a release's `bgeCompat` includes this server; one that names no range runs everywhere. */
export const runsOnServer = (
  bgeCompat: string | null | undefined,
  { bgeVersion }: Pick<OfferTerms, 'bgeVersion'>,
): boolean => bgeCompat === null || bgeCompat === undefined || satisfiesBgeCompat(bgeVersion, bgeCompat);

/** The server's settings that decide which stored releases still stand, read once for any number of plugins. */
export interface OfferSettings {
  readonly bgeVersion: string;
  readonly serverChannels: readonly PluginReleaseChannelValue[];
  readonly sources: ReadonlyMap<string, Pick<PluginRegistrySource, 'enabled' | 'releaseChannels' | 'slug'>>;
}

export const readOfferSettings = async (
  db: Pick<DatabaseService, 'pluginRegistrySource' | 'systemSetting'>,
  bgeVersion: string,
): Promise<OfferSettings> => {
  const [serverChannels, sources] = await Promise.all([
    readServerChannels(db),
    db.pluginRegistrySource.findMany({ select: { slug: true, enabled: true, releaseChannels: true } }),
  ]);

  return { bgeVersion, serverChannels, sources: new Map(sources.map((source) => [source.slug, source])) };
};

/** A stored release, with what decides whether it can still be offered. */
type StoredRelease = Pick<KnownAdvisory, 'bgeCompat' | 'channel' | 'registrySlug' | 'version'>;

/**
 * How a stored release stands now (#1099): `offered`; `installed`, when the
 * plugin has reached its version; or `withdrawn`, when the settings or this
 * server changed since the check, so the server would refuse to install it. A
 * registry's release counts only while the plugin follows that registry and it
 * is switched on.
 */
export const standingOf = (
  { bgeCompat, channel, registrySlug, version }: StoredRelease,
  plugin: Pick<Plugin, 'extraReleaseChannels' | 'registrySlug' | 'version'>,
  { bgeVersion, serverChannels, sources }: OfferSettings,
): 'installed' | 'offered' | 'withdrawn' => {
  if (!isNewerVersion(version, plugin.version)) {
    return 'installed';
  }

  const source = plugin.registrySlug === null ? undefined : sources.get(plugin.registrySlug);
  const accepted = channelsFor(source ?? null, serverChannels, plugin.extraReleaseChannels);
  const listed = registrySlug === null || (registrySlug === plugin.registrySlug && source?.enabled === true);

  return listed &&
    accepted.includes(PRISMA_RELEASE_CHANNEL_TO_MANIFEST[channel]) &&
    runsOnServer(bgeCompat, { bgeVersion })
    ? 'offered'
    : 'withdrawn';
};
