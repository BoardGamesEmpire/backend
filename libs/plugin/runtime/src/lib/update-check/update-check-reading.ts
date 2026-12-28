import type { Plugin, PluginReleaseChannel } from '@bge/database';
import type { I18nMessage, I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { isNewerVersion } from '@boardgamesempire/plugin-manifest';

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
  /** The host the manifest's `updateCheck` address names; `null` when it names none. */
  readonly authorHost: string | null;

  /**
   * The release the last check found, while it is still newer than the
   * plugin's version; `null` when there is none to offer.
   */
  readonly available: {
    readonly channel: PluginReleaseChannel;

    /** The registry it was listed in; `null` when the plugin's author gave it. */
    readonly registrySlug: string | null;

    readonly releaseNotes: string | null;
    readonly securityAdvisory: string | null;
    readonly sha256: string;
    readonly url: string;
    readonly version: string;
  } | null;

  readonly enabled: boolean;
  readonly extraReleaseChannels: PluginReleaseChannel[];
  readonly lastCheckedAt: Date | null;
  readonly problems: readonly { readonly code: UpdateCheckProblemCode; readonly message: I18nMessage }[];
}

/** The `Plugin` columns a reading is worked out from. */
export type UpdateCheckRow = Pick<
  Plugin,
  | 'extraReleaseChannels'
  | 'lastUpdateCheckAt'
  | 'latestKnownChannel'
  | 'latestKnownRegistrySlug'
  | 'latestKnownReleaseNotes'
  | 'latestKnownSha256'
  | 'latestKnownUrl'
  | 'latestKnownVersion'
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
  latestKnownReleaseNotes: null,
  securityAdvisory: null,
  lastUpdateCheckAt: null,
  updateCheckProblems: [],
};

/** The host, with its port, the manifest's `updateCheck` address names; `null` when it names none (#1099). */
export const updateCheckHostOf = (manifest: PluginManifest): string | null =>
  manifest.updateCheck === undefined ? null : new URL(manifest.updateCheck.url).host;

/**
 * The stored release, offered only while it is newer than the plugin's version.
 * A code this server doesn't know is left out rather than failing the read.
 */
export const updateCheckReadingOf = (
  row: UpdateCheckRow,
  manifest: PluginManifest | null,
): PluginUpdateCheckReading => ({
  enabled: row.updateCheckEnabled,
  extraReleaseChannels: row.extraReleaseChannels,
  authorHost: manifest === null ? null : updateCheckHostOf(manifest),
  lastCheckedAt: row.lastUpdateCheckAt,
  problems: row.updateCheckProblems.flatMap((stored) => {
    const code = UPDATE_CHECK_PROBLEM_CODES.find((known) => known === stored);

    return code === undefined ? [] : [{ code, message: t(PROBLEM_COPY[code]) }];
  }),
  available: availableOf(row),
});

const availableOf = (row: UpdateCheckRow): PluginUpdateCheckReading['available'] => {
  const { latestKnownVersion, latestKnownChannel, latestKnownUrl, latestKnownSha256 } = row;

  // A check writes the four together; testing each narrows the types.
  if (
    latestKnownVersion === null ||
    latestKnownChannel === null ||
    latestKnownUrl === null ||
    latestKnownSha256 === null ||
    !isNewerVersion(latestKnownVersion, row.version)
  ) {
    return null;
  }

  return {
    version: latestKnownVersion,
    channel: latestKnownChannel,
    registrySlug: row.latestKnownRegistrySlug,
    url: latestKnownUrl,
    sha256: latestKnownSha256,
    releaseNotes: row.latestKnownReleaseNotes,
    securityAdvisory: row.securityAdvisory,
  };
};
