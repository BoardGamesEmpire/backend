import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactLinkRefusal } from '../artifacts.errors';

/**
 * No plugin registry with this slug is configured on this server (#1097).
 * `registrySlug` comes from the request path, so the message quotes it.
 */
export class PluginRegistrySourceNotFoundError extends Error {
  override readonly name = 'PluginRegistrySourceNotFoundError';

  constructor(readonly registrySlug: string) {
    super(`This server has no plugin registry named ${quoteUntrustedText(registrySlug)}.`);
  }
}

/**
 * The server admin asked to install from a registry source that is switched
 * off (#1101), before its index was read for the install or while it was.
 */
export class PluginRegistrySourceDisabledError extends Error {
  override readonly name = 'PluginRegistrySourceDisabledError';

  constructor(readonly registrySlug: string) {
    super(`Plugin registry '${registrySlug}' is switched off on this server.`);
  }
}

/**
 * A source already has the slug the added index names (#1101), `bge-official`
 * included. A registry's slug passed the plugin slug pattern, so it is safe to
 * show.
 */
export class PluginRegistrySourceSlugTakenError extends Error {
  override readonly name = 'PluginRegistrySourceSlugTakenError';

  constructor(readonly registrySlug: string) {
    super(`This server already has a plugin registry named '${registrySlug}'.`);
  }
}

/**
 * The address of a registry being added is one the server won't store (#1101):
 * it has a username or password in it. The message leaves the address out.
 */
export class PluginRegistrySourceAddressError extends Error {
  override readonly name = 'PluginRegistrySourceAddressError';

  constructor(readonly reason: 'credentials') {
    super("A plugin registry's address can't have a username or password in it.");
  }
}

/** The official registry can't be removed (#1101); it can be switched off. */
export class PluginRegistrySourceOfficialError extends Error {
  override readonly name = 'PluginRegistrySourceOfficialError';

  constructor(readonly registrySlug: string) {
    super(`Plugin registry '${registrySlug}' is the official registry, which can't be removed.`);
  }
}

/** How a message names the registry: an address being added has no slug yet (#1101). */
const named = (registrySlug: string | null): string =>
  registrySlug === null ? 'The registry' : `Plugin registry '${registrySlug}'`;

/** Why the server could not read a plugin registry's index. */
export type PluginRegistryUnreachableReason =
  PluginArtifactLinkRefusal | 'timeout' | 'too-large' | 'unreachable' | 'upstream-status';

const UNREACHABLE_REASONS: Readonly<Record<PluginRegistryUnreachableReason, (status: number | null) => string>> = {
  'blocked-by-policy': () => "The server's outbound HTTP policy does not allow the registry's address.",
  'invalid-link': () => "The registry's address is not one the server can use.",
  'redirect-blocked': () => "The registry redirects to an address the server's outbound HTTP policy does not allow.",
  'redirect-insecure': () => 'The registry redirects from https to http, which the server never follows.',
  'too-large': () => "The registry's index is larger than the server reads.",
  'too-many-redirects': () => 'The registry redirects too many times.',
  timeout: () => 'The registry did not answer within the time limit.',
  unreachable: () => 'The server could not reach the registry.',
  'upstream-status': (status) => `The registry answered with HTTP status ${status} instead of its index.`,
};

/**
 * The server could not read the registry's index (#1097): the outbound HTTP
 * policy refused its address, it did not answer, or it answered with an error.
 * `upstreamStatus` is the status it answered with, for `upstream-status`, and
 * null otherwise. `registrySlug` is null for an address being added as a
 * registry source (#1101). Installing by link or upload still works.
 */
export class PluginRegistryUnreachableError extends Error {
  override readonly name = 'PluginRegistryUnreachableError';

  constructor(
    readonly registrySlug: string | null,
    readonly reason: PluginRegistryUnreachableReason,
    readonly upstreamStatus: number | null,
    options?: ErrorOptions,
  ) {
    const why = UNREACHABLE_REASONS[reason](upstreamStatus);

    // Each reason is a sentence about "the registry", so it stands alone
    // when there is no slug to name.
    super(registrySlug === null ? why : `${named(registrySlug)}: ${why}`, options);
  }
}

/**
 * The registry answered with something that is not a plugin index (#1097): an
 * HTML page from a captive portal, a JSON array, an empty body, or a document
 * with the wrong header. `issues` says what is wrong, for the operator's log;
 * the response carries only the registry's slug.
 */
export class PluginRegistryIndexMalformedError extends Error {
  override readonly name = 'PluginRegistryIndexMalformedError';

  constructor(
    readonly registrySlug: string | null,
    readonly issues: string[],
  ) {
    // An issue can carry a key the registry chose, and the message is logged.
    super(`${named(registrySlug)} sent an index the server cannot read: ${quoteUntrustedText(issues.join('; '))}.`);
  }
}

/**
 * The index names another registry than the registry source it was read for
 * (#1097): the source's index URL leads somewhere else, such as a fork's
 * index. Nothing of it is used, so its entries are never shown under this
 * source, badged official through it, or recorded with its slug. The index's
 * slug passed the plugin slug pattern, so it is safe to show and to log.
 */
export class PluginRegistryIdentityMismatchError extends Error {
  override readonly name = 'PluginRegistryIdentityMismatchError';

  constructor(
    readonly registrySlug: string | null,
    readonly indexSlug: string,
  ) {
    super(`${named(registrySlug)} sent the index of another registry, '${indexSlug}'.`);
  }
}

/**
 * The registry's index has a `registrySchemaVersion` this server does not read
 * (#1097), and no entry of it was read.
 */
export class PluginRegistrySchemaUnsupportedError extends Error {
  override readonly name = 'PluginRegistrySchemaUnsupportedError';

  constructor(
    readonly registrySlug: string | null,
    readonly registrySchemaVersion: number,
  ) {
    super(
      `${named(registrySlug)} uses registry schema version ${registrySchemaVersion}, which this server does not read.`,
    );
  }
}

/** The ways reading a registry's index fails that the server answers for (#1097). */
export type PluginRegistryReadError =
  | PluginRegistryIdentityMismatchError
  | PluginRegistryIndexMalformedError
  | PluginRegistrySchemaUnsupportedError
  | PluginRegistryUnreachableError;

export const isPluginRegistryReadError = (err: unknown): err is PluginRegistryReadError =>
  err instanceof PluginRegistryIdentityMismatchError ||
  err instanceof PluginRegistryIndexMalformedError ||
  err instanceof PluginRegistrySchemaUnsupportedError ||
  err instanceof PluginRegistryUnreachableError;

/** The registry's index no longer lists a plugin with this slug (#1097). */
export class PluginRegistryEntryNotFoundError extends Error {
  override readonly name = 'PluginRegistryEntryNotFoundError';

  constructor(
    readonly registrySlug: string,
    readonly slug: string,
  ) {
    super(`Plugin registry '${registrySlug}' does not list a plugin named ${quoteUntrustedText(slug)}.`);
  }
}

/**
 * The registry lists the plugin, but not this version as asked (#1097): on the
 * release channel named, or with none named on any channel enabled for the
 * registry (#1101) or among the installed plugin's extra release channels
 * (#1099). `offeredVersion` is the version it does offer on one of those
 * channels, or null when it offers none; with a channel named it can be the one
 * asked for, on another channel.
 */
export class PluginRegistryReleaseNotOfferedError extends Error {
  override readonly name = 'PluginRegistryReleaseNotOfferedError';

  constructor(
    readonly registrySlug: string,
    readonly slug: string,
    readonly version: string,
    readonly offeredVersion: string | null,
  ) {
    super(
      `Plugin registry '${registrySlug}' does not offer version ${quoteUntrustedText(version)} of ${quoteUntrustedText(slug)} on the release channel asked for, or with none asked for on any channel enabled for the registry or the plugin.`,
    );
  }
}

/**
 * The server admin sent a checksum beside a registry entry, and it is not the
 * one the entry lists (#1097). Compared before anything is downloaded, so
 * nothing was fetched or kept. Both are checksums: the receiver refuses a sent
 * value that is not one before it reads the registry.
 */
export class PluginRegistryEntryChecksumMismatchError extends Error {
  override readonly name = 'PluginRegistryEntryChecksumMismatchError';

  constructor(
    readonly registrySlug: string,
    readonly slug: string,
    readonly version: string,
    readonly sentSha256: string,
    readonly listedSha256: string,
  ) {
    super(
      `Plugin registry '${registrySlug}' lists checksum ${listedSha256} for version ${quoteUntrustedText(version)} of ${quoteUntrustedText(slug)}, not the ${sentSha256} that was sent.`,
    );
  }
}

/**
 * The plugin artifact an entry links to is not what the entry lists (#1097):
 * its manifest names another slug or version. Nothing is kept.
 */
export class PluginRegistryReleaseMismatchError extends Error {
  override readonly name = 'PluginRegistryReleaseMismatchError';

  constructor(
    readonly registrySlug: string,
    readonly field: 'slug' | 'version',
    readonly listed: string,
    readonly actual: string,
  ) {
    super(
      `Plugin registry '${registrySlug}' lists ${field} ${quoteUntrustedText(listed)}, but the artifact it links to has ${field} ${quoteUntrustedText(actual)}.`,
    );
  }
}
