import type { PluginRelease, PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import { isNewerVersion, newestVersion, satisfiesBgeCompat } from '@boardgamesempire/plugin-manifest';

/** A release a source offers, or one kept from a source that couldn't be read (#1099). */
export interface UpdateCandidate {
  readonly channel: PluginReleaseChannelValue;

  /** The registry that lists it; `null` when the plugin's author gave it. */
  readonly registrySlug: string | null;

  readonly release: PluginRelease;
}

export interface UpdateSelection {
  readonly found: UpdateCandidate | null;

  /** Releases that would otherwise have been offered but whose `bgeCompat` excludes this server. */
  readonly incompatible: UpdateCandidate[];
}

/**
 * The release to offer (#1099): the newest of those on an accepted release
 * channel that are newer than the plugin and run on this server. The first of
 * equal versions wins, so a list with the registry's releases first lets the
 * registry win a tie.
 */
export const selectUpdate = ({
  candidates,
  accepted,
  current,
  bgeVersion,
}: {
  accepted: ReadonlySet<PluginReleaseChannelValue>;
  bgeVersion: string;
  candidates: readonly UpdateCandidate[];
  current: string;
}): UpdateSelection => {
  const offerable = candidates.filter(
    ({ channel, release }) => accepted.has(channel) && isNewerVersion(release.version, current),
  );
  const runsHere = ({ release }: UpdateCandidate): boolean =>
    release.bgeCompat === undefined || satisfiesBgeCompat(bgeVersion, release.bgeCompat);

  return {
    found: newestVersion(offerable.filter(runsHere), ({ release }) => release.version) ?? null,
    incompatible: offerable.filter((candidate) => !runsHere(candidate)),
  };
};
