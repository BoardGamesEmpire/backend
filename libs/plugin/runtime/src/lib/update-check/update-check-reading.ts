import type { Plugin, PluginReleaseChannel } from '@bge/database';
import type { I18nMessage, I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { recordedLink } from '../recorded-link';
import type { KnownAdvisory, OfferSettings } from './release-offer';
import { distinctAdvisories, knownAdvisoriesOf, standingOf } from './release-offer';

/**
 * Why a check couldn't ask a source (#1099), as a client announces it. Stored
 * on the plugin, so a code is never renamed without a migration.
 */
export const UPDATE_CHECK_PROBLEM_CODES = [
  'PLUGIN_UPDATE_CHECK_NO_SOURCE',
  'PLUGIN_UPDATE_CHECK_MANIFEST_UNREADABLE',
  'PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE',
  'PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED',
  'PLUGIN_REGISTRY_REMOVED',
  'PLUGIN_REGISTRY_SWITCHED_OFF',
  'PLUGIN_REGISTRY_ENTRY_NOT_FOUND',
  'PLUGIN_REGISTRY_UNREACHABLE',
  'PLUGIN_REGISTRY_INDEX_MALFORMED',
  'PLUGIN_REGISTRY_IDENTITY_MISMATCH',
  'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED',
] as const;

export type UpdateCheckProblemCode = (typeof UPDATE_CHECK_PROBLEM_CODES)[number];

/** Each code's copy says what happened and what a server admin can do about it. */
const PROBLEM_COPY: Readonly<Record<UpdateCheckProblemCode, I18nPath>> = {
  PLUGIN_UPDATE_CHECK_NO_SOURCE: 'errors.plugin.update_check_problem_no_source',
  PLUGIN_UPDATE_CHECK_MANIFEST_UNREADABLE: 'errors.plugin.update_check_problem_manifest_unreadable',
  PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE: 'errors.plugin.update_check_problem_author_unreachable',
  PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED: 'errors.plugin.update_check_problem_author_malformed',
  PLUGIN_REGISTRY_REMOVED: 'errors.plugin.update_check_problem_registry_removed',
  PLUGIN_REGISTRY_SWITCHED_OFF: 'errors.plugin.update_check_problem_registry_switched_off',
  PLUGIN_REGISTRY_ENTRY_NOT_FOUND: 'errors.plugin.update_check_problem_registry_entry_not_found',
  PLUGIN_REGISTRY_UNREACHABLE: 'errors.plugin.update_check_problem_registry_unreachable',
  PLUGIN_REGISTRY_INDEX_MALFORMED: 'errors.plugin.update_check_problem_registry_index_malformed',
  PLUGIN_REGISTRY_IDENTITY_MISMATCH: 'errors.plugin.update_check_problem_registry_identity_mismatch',
  PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED: 'errors.plugin.update_check_problem_registry_schema_unsupported',
};

/** A plugin's update check as a server admin reads it (#1099). */
export interface PluginUpdateCheckReading {
  /**
   * Every release the last check found that says it fixes a security problem
   * and could be installed now, newest first: the available one, and any it is
   * newer than or that another source describes differently.
   */
  readonly advisories: readonly Omit<KnownAdvisory, 'bgeCompat'>[];

  /** The host the manifest's `updateCheck` address names; `null` when it names none. */
  readonly authorHost: string | null;

  /**
   * The release the last check found, while it is still newer than the
   * plugin's version and the server would still install it; `null` when there
   * is none to offer.
   */
  readonly available: {
    readonly channel: PluginReleaseChannel;

    /** The registry it was listed in; `null` when the plugin's author gave it. */
    readonly registrySlug: string | null;

    readonly releaseNotes: string | null;
    readonly securityAdvisory: string | null;
    readonly sha256: string;

    /**
     * The link an author gave, whole or as `recordedLink` leaves it (see
     * `ReleaseLink`); `null` for a registry's release, which is posted as that
     * registry's entry.
     */
    readonly url: string | null;

    readonly version: string;
  } | null;

  readonly enabled: boolean;
  readonly extraReleaseChannels: PluginReleaseChannel[];

  /**
   * When the last check ran; `null` when none has, when the last one failed
   * before it could save an answer, or when the release it found has been
   * withdrawn since, so that its answer says nothing about now.
   */
  readonly lastCheckedAt: Date | null;

  readonly problems: readonly { readonly code: UpdateCheckProblemCode; readonly message: I18nMessage }[];
}

/** The `Plugin` columns a reading is worked out from. */
export type UpdateCheckRow = Pick<
  Plugin,
  | 'extraReleaseChannels'
  | 'knownAdvisories'
  | 'lastUpdateCheckAt'
  | 'latestKnownBgeCompat'
  | 'latestKnownChannel'
  | 'latestKnownRegistrySlug'
  | 'latestKnownReleaseNotes'
  | 'latestKnownSha256'
  | 'latestKnownUrl'
  | 'latestKnownVersion'
  | 'registrySlug'
  | 'securityAdvisory'
  | 'updateCheckEnabled'
  | 'updateCheckProblems'
  | 'version'
>;

/**
 * Everything a check leaves on the plugin, cleared (#1099): by an uninstall and
 * a reinstall, and when the release channels the plugin accepts change, since
 * what was found may no longer be on one. A cleared plugin is due again.
 */
export const CLEARED_UPDATE_CHECK_RESULT = {
  latestKnownVersion: null,
  latestKnownChannel: null,
  latestKnownUrl: null,
  latestKnownSha256: null,
  latestKnownRegistrySlug: null,
  latestKnownBgeCompat: null,
  latestKnownReleaseNotes: null,
  securityAdvisory: null,
  knownAdvisories: [],
  lastUpdateCheckAt: null,
  updateCheckProblems: [],
};

/** The host, with its port, the manifest's `updateCheck` address names; `null` when it names none (#1099). */
export const updateCheckHostOf = (manifest: PluginManifest): string | null =>
  manifest.updateCheck === undefined ? null : new URL(manifest.updateCheck.url).host;

/**
 * How much of an author's link a reading carries: `whole` for a server admin,
 * who may post it, and `recorded`, without its query and fragment, for everyone
 * else who reads the inventory, since a token can sit there.
 */
export type ReleaseLink = 'recorded' | 'whole';

/**
 * What the last check stored, as it stands against the settings of now: a
 * release the plugin has reached isn't offered, and neither is one the server
 * would refuse to install since a release channel, the registry or the
 * server's own version changed. A code this server doesn't know is left out
 * rather than failing the read.
 */
export const updateCheckReadingOf = (
  row: UpdateCheckRow,
  manifest: PluginManifest | null,
  settings: OfferSettings,
  link: ReleaseLink,
): PluginUpdateCheckReading => {
  const stored = storedReleaseOf(row);
  const standing = stored === null ? null : standingOf(stored, row, settings);

  return {
    enabled: row.updateCheckEnabled,
    extraReleaseChannels: row.extraReleaseChannels,
    authorHost: manifest === null ? null : updateCheckHostOf(manifest),
    lastCheckedAt: standing === 'withdrawn' ? null : row.lastUpdateCheckAt,
    problems: row.updateCheckProblems.flatMap((code) => {
      const known = UPDATE_CHECK_PROBLEM_CODES.find((candidate) => candidate === code);

      return known === undefined ? [] : [{ code: known, message: t(PROBLEM_COPY[known]) }];
    }),
    available: stored === null || standing !== 'offered' ? null : availableOf(stored, link),
    advisories: distinctAdvisories(
      knownAdvisoriesOf(row).filter((advisory) => standingOf(advisory, row, settings) === 'offered'),
    ).map(({ channel, registrySlug, securityAdvisory, version }) => ({
      version,
      channel,
      registrySlug,
      securityAdvisory,
    })),
  };
};

/** The release the last check stored, or `null` when it found none. */
const storedReleaseOf = (row: UpdateCheckRow) => {
  const { latestKnownVersion, latestKnownChannel, latestKnownUrl, latestKnownSha256 } = row;

  // A check writes the four together; testing each narrows the types.
  if (
    latestKnownVersion === null ||
    latestKnownChannel === null ||
    latestKnownUrl === null ||
    latestKnownSha256 === null
  ) {
    return null;
  }

  return {
    version: latestKnownVersion,
    channel: latestKnownChannel,
    registrySlug: row.latestKnownRegistrySlug,
    bgeCompat: row.latestKnownBgeCompat,
    url: latestKnownUrl,
    sha256: latestKnownSha256,
    releaseNotes: row.latestKnownReleaseNotes,
    securityAdvisory: row.securityAdvisory,
  };
};

const availableOf = (
  stored: NonNullable<ReturnType<typeof storedReleaseOf>>,
  link: ReleaseLink,
): PluginUpdateCheckReading['available'] => ({
  version: stored.version,
  channel: stored.channel,
  registrySlug: stored.registrySlug,
  url: stored.registrySlug !== null ? null : link === 'whole' ? stored.url : recordedLink(stored.url),
  sha256: stored.sha256,
  releaseNotes: stored.releaseNotes,
  securityAdvisory: stored.securityAdvisory,
});
