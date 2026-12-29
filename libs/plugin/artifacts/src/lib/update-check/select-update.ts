import type { KnownAdvisory, OfferTerms } from '@bge/plugin';
import {
  distinctAdvisoryCopies,
  isUpdateFor,
  MANIFEST_RELEASE_CHANNEL_TO_PRISMA,
  PRISMA_RELEASE_CHANNEL_TO_MANIFEST,
  runsOnServer,
} from '@bge/plugin';
import type { PluginRelease, PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import { newestVersion } from '@boardgamesempire/plugin-manifest';

/** A release a source offers, or one kept from a source that couldn't be read (#1099). */
export interface UpdateCandidate {
  readonly channel: PluginReleaseChannelValue;

  /** The registry that lists it; `null` when the plugin's author gave it. */
  readonly registrySlug: string | null;

  readonly release: PluginRelease;
}

export interface UpdateSelection {
  /**
   * Every release that could be offered and says it fixes a security problem,
   * newest first. A newer release without an advisory, or a source that wins a
   * tie without one, doesn't hide it. One that two sources give is here from
   * each, since either source's copy can be withdrawn later without the other's.
   */
  readonly advisories: KnownAdvisory[];

  readonly found: UpdateCandidate | null;

  /** Releases that would otherwise have been offered but whose `bgeCompat` excludes this server. */
  readonly incompatible: UpdateCandidate[];
}

const advisoryOf = ({ channel, registrySlug, release }: UpdateCandidate): KnownAdvisory[] =>
  release.securityAdvisory === undefined
    ? []
    : [
        {
          version: release.version,
          channel: MANIFEST_RELEASE_CHANNEL_TO_PRISMA[channel],
          registrySlug,
          bgeCompat: release.bgeCompat ?? null,
          securityAdvisory: release.securityAdvisory,
        },
      ];

/**
 * The release to offer (#1099): the newest of those on an accepted release
 * channel that are newer than the plugin and run on this server. The first of
 * equal versions wins, so a list with the registry's releases first lets the
 * registry win a tie. `keptAdvisories` are those stored from a source that
 * couldn't be read, judged as the candidates' own are.
 */
export const selectUpdate = ({
  candidates,
  keptAdvisories = [],
  ...terms
}: OfferTerms & {
  readonly candidates: readonly UpdateCandidate[];
  readonly keptAdvisories?: readonly KnownAdvisory[];
}): UpdateSelection => {
  const newer = candidates.filter(({ channel, release }) => isUpdateFor({ channel, version: release.version }, terms));
  const runsHere = ({ release }: UpdateCandidate): boolean => runsOnServer(release.bgeCompat, terms);
  const offerable = newer.filter(runsHere);
  const kept = keptAdvisories.filter(
    ({ bgeCompat, channel, version }) =>
      isUpdateFor({ channel: PRISMA_RELEASE_CHANNEL_TO_MANIFEST[channel], version }, terms) &&
      runsOnServer(bgeCompat, terms),
  );

  return {
    found: newestVersion(offerable, ({ release }) => release.version) ?? null,
    advisories: distinctAdvisoryCopies([...offerable.flatMap(advisoryOf), ...kept]),
    incompatible: newer.filter((candidate) => !runsHere(candidate)),
  };
};
