import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import type { AdvisoryConfirmationProblem } from './advisory/advisory-confirmation';

export { PluginArchiveRefusedError } from '@boardgamesempire/plugin-analysis';

/** Where the expected checksum came from: the server admin, or the plugin registry entry's listing (#1097). */
export type PluginArtifactChecksumSource = 'given' | 'registry-entry';

/** Where the link came from: the server admin, or the plugin registry entry's listing (#1864). */
export type PluginArtifactLinkSource = PluginArtifactChecksumSource;

interface PluginArtifactLinkErrorOptions extends ErrorOptions {
  /** `given` when left out. */
  readonly source?: PluginArtifactLinkSource;
}

/**
 * The plugin artifact's bytes do not have the checksum the server admin
 * expected (#1094), and nothing of them is kept. `actualSha256` is null when
 * the expected value is not a checksum at all, so there was nothing to
 * compare. `source` says whose checksum was expected: one the server admin
 * gave, or the one a registry entry lists (#1097), which a server admin cannot
 * fix by choosing another link or file.
 */
export class PluginArtifactChecksumMismatchError extends Error {
  override readonly name = 'PluginArtifactChecksumMismatchError';

  constructor(
    readonly expectedSha256: string,
    readonly actualSha256: string | null,
    readonly source: PluginArtifactChecksumSource = 'given',
  ) {
    super(
      actualSha256 === null
        ? `The expected checksum ${quoteUntrustedText(expectedSha256)} is not a SHA-256 checksum: it must be 64 hexadecimal characters.`
        : `The plugin artifact's checksum is ${actualSha256}, not the expected ${expectedSha256}.`,
    );
  }
}

/** The plugin artifact is larger than a plugin artifact may be (#1094), and nothing of it is kept. */
export class PluginArtifactTooLargeError extends Error {
  override readonly name = 'PluginArtifactTooLargeError';

  constructor(
    readonly limitBytes: number,
    options?: ErrorOptions,
  ) {
    super(`The plugin artifact is larger than the limit of ${limitBytes} bytes.`, options);
  }
}

/** Why the server would not fetch a link. */
export type PluginArtifactLinkRefusal =
  'invalid-link' | 'blocked-by-policy' | 'redirect-blocked' | 'redirect-insecure' | 'too-many-redirects';

const LINK_REFUSALS: Readonly<Record<PluginArtifactLinkRefusal, string>> = {
  'invalid-link':
    'The link is not one the server can use: it must be an http or https address, with no username or password in it.',
  'blocked-by-policy': "The server's outbound HTTP policy does not allow the link's address.",
  'redirect-blocked': "The link redirects to an address the server's outbound HTTP policy does not allow.",
  'redirect-insecure': 'The link redirects from https to http, which the server never follows.',
  'too-many-redirects': 'The link redirects too many times.',
};

/**
 * The server will not fetch the link (#1094): it is not a usable address, or
 * it leads somewhere the outbound HTTP policy refuses. Nothing is kept.
 * `source` says whose link it is: a server admin can correct one they gave,
 * but not the one a registry entry lists (#1864).
 */
export class PluginArtifactLinkRefusedError extends Error {
  override readonly name = 'PluginArtifactLinkRefusedError';
  readonly source: PluginArtifactLinkSource;

  constructor(
    readonly reason: PluginArtifactLinkRefusal,
    options?: PluginArtifactLinkErrorOptions,
  ) {
    super(LINK_REFUSALS[reason], options);
    this.source = options?.source ?? 'given';
  }
}

/** Why a link the server was allowed to fetch did not deliver a plugin artifact. */
export type PluginArtifactDownloadFailure = 'upstream-status' | 'unreachable' | 'timeout';

const DOWNLOAD_FAILURES: Readonly<Record<PluginArtifactDownloadFailure, (status: number | null) => string>> = {
  'upstream-status': (status) => `The link answered with HTTP status ${status} instead of the plugin artifact.`,
  unreachable: () => 'The server could not reach the link.',
  timeout: () => 'The download did not finish within the time limit.',
};

/**
 * The download of a plugin artifact failed (#1094), and nothing is kept.
 * `upstreamStatus` is the status the link answered with, for
 * `upstream-status`, and null otherwise. `source` says whose link it is, as
 * on a refused link (#1864).
 */
export class PluginArtifactDownloadFailedError extends Error {
  override readonly name = 'PluginArtifactDownloadFailedError';
  readonly source: PluginArtifactLinkSource;

  constructor(
    readonly reason: PluginArtifactDownloadFailure,
    readonly upstreamStatus: number | null,
    options?: PluginArtifactLinkErrorOptions,
  ) {
    super(DOWNLOAD_FAILURES[reason](upstreamStatus), options);
    this.source = options?.source ?? 'given';
  }
}

/**
 * No plugin artifact with this checksum is waiting on this server (#1094): it
 * was never received, it expired, it was installed or staged as an update, or
 * its directory is gone. Install and update staging both refuse with it, so
 * its message names neither (#1096).
 */
export class PluginArtifactNotFoundError extends Error {
  override readonly name = 'PluginArtifactNotFoundError';

  constructor(readonly sha256: string) {
    super(`No plugin artifact with the checksum ${quoteUntrustedText(sha256)} is waiting on this server.`);
  }
}

/**
 * The plugin artifact named for a staged update of plugin `slug` is for
 * another plugin, `artifactSlug` (#1096). Nothing is staged, and the
 * artifact's row is kept for the plugin it is for.
 */
export class PluginArtifactBelongsToAnotherPluginError extends Error {
  override readonly name = 'PluginArtifactBelongsToAnotherPluginError';

  constructor(
    readonly slug: string,
    readonly artifactSlug: string,
    readonly sha256: string,
  ) {
    super(`The plugin artifact ${sha256} is for plugin '${artifactSlug}', not '${slug}'.`);
  }
}

const CONFIRMATION_PROBLEMS: Readonly<Record<AdvisoryConfirmationProblem, string>> = {
  packages: 'the packages retyped are not the ones with a High or Critical advisory',
  'skip-required': 'the check failed, and going on without it was not confirmed',
  'skip-not-needed': 'there is no failed check to go on without',
};

/**
 * What the server admin confirmed does not match the advisory check the server
 * holds for the artifact (#1095). Nothing is installed or staged, and the
 * artifact's row is kept. `expectedPackages` and `receivedPackages` are sorted.
 */
export class PluginAdvisoryConfirmationError extends Error {
  override readonly name = 'PluginAdvisoryConfirmationError';

  constructor(
    readonly slug: string,
    readonly problem: AdvisoryConfirmationProblem,
    readonly expectedPackages: readonly string[],
    readonly receivedPackages: readonly string[],
  ) {
    super(`The advisory check of plugin '${slug}' is not confirmed: ${CONFIRMATION_PROBLEMS[problem]}.`);
  }
}
