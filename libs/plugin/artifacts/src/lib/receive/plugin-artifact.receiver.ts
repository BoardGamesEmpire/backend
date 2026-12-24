import type { PluginArtifact, PluginExecutionMode } from '@bge/database';
import { DatabaseService } from '@bge/database';
import type { PluginInstallAssessment, PluginModuleOptions, PluginUpdateAssessment } from '@bge/plugin';
import {
  MODULE_OPTIONS_TOKEN,
  PluginDirectoryNotFoundError,
  PluginDirectoryResolverService,
  PluginGrantAuthorityService,
  PluginInstallAuthorityError,
  PluginInstallerService,
  PluginUpdateService,
} from '@bge/plugin';
import { SecureHttpService } from '@bge/secure-http';
import { extractPluginArchive } from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactDirectory, PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { PLUGIN_MANIFEST_FILENAME, PLUGIN_PACKAGE_JSON_FILENAME } from '@boardgamesempire/plugin-contract';
import type { PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import { PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { PluginAdvisoryCheck } from '../advisory/plugin-advisory-check';
import { readArtifactIdentity } from '../archive/read-artifact-identity';
import type { PluginArtifactLinkSource } from '../artifacts.errors';
import {
  PluginArtifactChecksumMismatchError,
  PluginArtifactDownloadFailedError,
  PluginArtifactLinkRefusedError,
  PluginArtifactNotFoundError,
  PluginArtifactTooLargeError,
} from '../artifacts.errors';
import { placePluginArtifact } from '../placement/place-plugin-artifact';
import { PluginRegistryCatalog } from '../registry/plugin-registry.catalog';
import {
  PluginRegistryEntryChecksumMismatchError,
  PluginRegistryReleaseMismatchError,
} from '../registry/registry.errors';
import type { StoredAdvisoryCheck } from '../store/plugin-artifact.store';
import { PluginArtifactStore, readStoredAdvisoryCheck } from '../store/plugin-artifact.store';
import type { IncomingWorkspace } from '../workspace/incoming';
import { allocateIncoming, INCOMING_DIRNAME } from '../workspace/incoming';
import { outboundFailure } from './outbound-failure';
import { parseRequestedSha256 } from './requested-sha256';

/**
 * One 15-minute limit for the whole download, counted from its start (#1094).
 * It cuts off every hop's connection and the body; the outbound HTTP policy's
 * address lookups count toward it but are bounded by the resolver's own
 * timeouts.
 */
export const PLUGIN_ARTIFACT_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * What the server knows about a received plugin artifact (#1094): its row,
 * its directory, what installing it would ask the server admin to confirm,
 * whether a plugin with its slug is installed already, what an update over
 * that plugin would do (#1096), and what the last advisory check of its
 * dependencies came to (#1095).
 */
export interface PluginArtifactReceipt {
  readonly advisoryCheck: StoredAdvisoryCheck;
  readonly artifact: PluginArtifact;
  readonly assessment: PluginInstallAssessment;
  readonly directory: PluginArtifactDirectory;

  /** The plugin row with the artifact's slug, if any; `version` is that row's. */
  readonly installedPlugin: {
    /**
     * The server admin's execution mode override on a living plugin, which an
     * update keeps (#197); null with none set, and for an uninstalled plugin,
     * whose override a reinstall clears, or no plugin at all.
     */
    readonly executionModeOverride: PluginExecutionMode | null;

    /**
     * True when the artifact comes from another registry than the installed
     * version did: two registries can list one slug (#1101). False when either
     * is not known, as for a link or an upload.
     */
    readonly registryChanged: boolean;

    /**
     * The registry a living plugin's installed version came from; null when it
     * came from none, and for an uninstalled plugin or no plugin at all.
     */
    readonly registrySlug: string | null;

    readonly state: 'none' | 'installed' | 'uninstalled';
    readonly version: string | null;
  };

  /**
   * What staging the artifact as an update of the living plugin with its slug
   * would do, or why it would be refused (#1096). Null when no living plugin
   * has the slug: nobody installed it, or it is an uninstalled plugin.
   */
  readonly update: PluginUpdateAssessment | null;
}

export interface ReceivePluginArtifactByLinkInput {
  readonly actorId: string;

  /** The checksum the server admin expects, in either case, with or without spaces around it. */
  readonly expectedSha256: string;

  readonly url: string;
}

/**
 * A registry entry to receive a release of (#1097): the registry source's
 * slug, the entry's slug and the version. The server looks the release up
 * itself, so the link and the checksum it receives are the entry's.
 */
export interface ReceivePluginArtifactFromRegistryInput {
  readonly actorId: string;

  /**
   * The release channel to take the version from, since one version can be on
   * two channels with different files (#1101). Without one, the most settled
   * enabled channel listing the version.
   */
  readonly channel?: PluginReleaseChannelValue;

  /**
   * A checksum the server admin expects, cross-checked against the entry's
   * before anything is downloaded. Without one, the entry's checksum is the
   * expected one.
   */
  readonly expectedSha256?: string;

  readonly registrySlug: string;
  readonly slug: string;
  readonly version: string;
}

export interface ReceivePluginArtifactUploadInput {
  readonly actorId: string;

  /** Where the upload storage wrote the archive. Once called, the receiver owns it and removes it. */
  readonly archivePath: string;

  readonly bytes: number;

  /** The checksum the server admin expects, in either case, with or without spaces around it. */
  readonly expectedSha256: string;

  /** The archive's checksum and size, which the upload storage counted as the bytes arrived. */
  readonly sha256: string;
}

/** The installed plugin as its row alone tells it, before the artifact is compared with it. */
type InstalledPluginRead = Omit<PluginArtifactReceipt['installedPlugin'], 'registryChanged'>;

const comparedWithRegistry = (
  installed: InstalledPluginRead,
  artifactRegistrySlug: string | null,
): PluginArtifactReceipt['installedPlugin'] => ({
  ...installed,
  registryChanged:
    installed.registrySlug !== null && artifactRegistrySlug !== null && installed.registrySlug !== artifactRegistrySlug,
});

/**
 * The checksum a server admin expects, trimmed and lowercased, so a value
 * copied in capitals or with spaces around it still compares (#1094). A value
 * that is not a checksum at all is a mismatch with nothing to compare it
 * against.
 */
export const normalizeExpectedSha256 = (raw: string): PluginArtifactSha256 => {
  const parsed = parseRequestedSha256(raw);

  if (parsed === null) {
    throw new PluginArtifactChecksumMismatchError(raw.trim().toLowerCase(), null);
  }

  return parsed;
};

/**
 * Where an artifact received from a registry entry came from (#1097): the
 * registry source's slug, recorded on the row, and the slug and version the
 * entry lists, which the artifact's manifest must carry.
 */
interface RegistryProvenance {
  readonly listed: { readonly slug: string; readonly version: string };
  readonly registrySlug: string;
}

/** Whose link and checksum they are: a registry entry's, or the server admin's own (#1097, #1864). */
const sourceOf = (provenance: RegistryProvenance | undefined): PluginArtifactLinkSource =>
  provenance === undefined ? 'given' : 'registry-entry';

/** A received archive, once its bytes are counted. */
interface ReceivedArchive {
  readonly archivePath: string;
  readonly bytes: number;
  readonly sha256: string;

  /** The link it came from; null for an upload. */
  readonly url: string | null;
}

/**
 * The plugin artifact directory `placePluginArtifact` names by slug and
 * checksum, `<root>/<slug>/<sha256>/`.
 */
const placedDirectory = (pluginsRoot: string, slug: string, sha256: PluginArtifactSha256): PluginArtifactDirectory => {
  const rootDir = join(pluginsRoot, slug, sha256);

  return {
    slug,
    sha256,
    rootDir,
    manifestPath: join(rootDir, PLUGIN_MANIFEST_FILENAME),
    packageJsonPath: join(rootDir, PLUGIN_PACKAGE_JSON_FILENAME),
  };
};

/**
 * A link with a username or password in it (`https://user:token@host/…`).
 * The link is recorded on the artifact's row, then as the installed plugin's
 * provenance, which the plugin inventory serves, and on its installed event,
 * so a secret in it would leak. A registry source's address is stored and
 * shown the same way (#1101). A link that does not parse is left to the
 * download, which refuses it as not usable.
 */
export const carriesCredentials = (link: string): boolean => {
  try {
    const url = new URL(link);
    return url.username !== '' || url.password !== '';
  } catch {
    return false;
  }
};

/**
 * The posted link as it is recorded: without its query or fragment (#1094).
 * A presigned or tokenized link (`?X-Amz-Signature=…`, `?token=…`) carries
 * its secret there, and the record is served to everyone who may read the
 * plugin inventory. Such a link expires anyway, so its query says nothing
 * lasting about where the artifact came from. The download itself uses the
 * whole link. A secret in the path cannot be told apart from the path, and
 * is recorded with it.
 */
export const recordedLink = (link: string): string => {
  const url = new URL(link);
  url.search = '';
  url.hash = '';

  return url.toString();
};

/**
 * Whether `archivePath` names a file directly in `<root>/.incoming/`, the
 * only place the upload storage writes. A comparison of resolved paths, so
 * `..` cannot step out; no file is touched to decide.
 */
const isIncomingArchive = (archivePath: string, pluginsRoot: string): boolean =>
  dirname(resolve(archivePath)) === resolve(pluginsRoot, INCOMING_DIRNAME);

/**
 * What a failed download means for a plugin artifact (#1094). A link the
 * outbound HTTP policy or URL parsing refuses is refused before anything is kept;
 * a download that fails once allowed failed at the remote end or on the way.
 * The service's own error is kept as the cause, for the operator's log. A
 * file-system error on the destination is the server's own, and propagates
 * as it is. `source` says whose link failed, for the copy (#1864).
 */
const artifactDownloadError = (err: unknown, source: PluginArtifactLinkSource): unknown => {
  const options = { cause: err, source };
  const failure = outboundFailure(err);

  switch (failure.kind) {
    case 'download-failed':
      return new PluginArtifactDownloadFailedError(failure.reason, null, options);

    case 'link-refused':
      return new PluginArtifactLinkRefusedError(failure.reason, options);

    case 'too-large':
      return new PluginArtifactTooLargeError(failure.limitBytes, { cause: err });

    case 'other':
      return err;
  }
};

/**
 * Receives a plugin artifact, by link, by upload or from a registry entry
 * (#1097), so a server admin can review what it asks for before installing it
 * by its checksum (#1094).
 *
 * Every path checks the actor's authority first, before it reads a byte of
 * input. A registry entry is looked up and then received as a link. Every
 * receive path then takes the same steps: compare the checksum
 * the server admin expects with the bytes that arrived, extract the archive
 * under the archive rules, place it at `<pluginsRoot>/<slug>/<sha256>/`,
 * confirm and assess the directory, check its locked dependencies for
 * advisories (#1095), and record the artifact with an expiry.
 * Scratch files under `<pluginsRoot>/.incoming/` are removed whatever
 * happens.
 *
 * A failure before placement keeps nothing. A failure after it leaves the
 * placed directory, with no row, for the sweep to remove once it has aged:
 * an identical post may have found the same directory already present, and
 * be about to record it.
 */
@Injectable()
export class PluginArtifactReceiver {
  private readonly logger = new Logger(PluginArtifactReceiver.name);

  constructor(
    private readonly http: SecureHttpService,
    private readonly store: PluginArtifactStore,
    private readonly installer: PluginInstallerService,
    private readonly updates: PluginUpdateService,
    private readonly directories: PluginDirectoryResolverService,
    private readonly authority: PluginGrantAuthorityService,
    private readonly catalog: PluginRegistryCatalog,
    private readonly advisories: PluginAdvisoryCheck,
    private readonly db: DatabaseService,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  /**
   * Downloads the plugin artifact through the outbound HTTP policy, under the
   * 100 MiB cap and one 15-minute limit, and receives it. A link with a
   * username or password in it is refused before anything is fetched or
   * written: the link becomes the plugin's provenance, which others read.
   * For the same reason the link is recorded without its query.
   */
  async receiveByLink(input: ReceivePluginArtifactByLinkInput): Promise<PluginArtifactReceipt> {
    await this.assertServerAdmin(input.actorId);
    const expected = normalizeExpectedSha256(input.expectedSha256);

    return this.fetchLink(input.url, expected, input.actorId);
  }

  /**
   * Receives the release a registry entry lists (#1097). The server looks the
   * entry up in the registry's index, on the release channels it has switched
   * on, and receives the release's link exactly as `receiveByLink` would, with
   * the entry's checksum as the expected one. A checksum the server admin sent
   * must be the entry's, and is compared before anything is downloaded.
   *
   * The artifact must be what the entry lists: a manifest with another slug or
   * version is refused before it is placed, and no row is written. The row records the registry
   * source's slug.
   */
  async receiveFromRegistry(input: ReceivePluginArtifactFromRegistryInput): Promise<PluginArtifactReceipt> {
    await this.assertServerAdmin(input.actorId);
    // A sent checksum that is not one is the server admin's to fix: refuse it
    // before the registry is asked for anything.
    const sent = input.expectedSha256 === undefined ? undefined : normalizeExpectedSha256(input.expectedSha256);
    const { registrySlug, slug, release } = await this.catalog.resolveRelease(
      input.registrySlug,
      input.slug,
      input.version,
      input.channel,
    );
    // The index schema lowercased and checked it; this only brands it.
    const listedSha256 = normalizeExpectedSha256(release.sha256);

    if (sent !== undefined && sent !== listedSha256) {
      throw new PluginRegistryEntryChecksumMismatchError(registrySlug, slug, release.version, sent, listedSha256);
    }

    return this.fetchLink(release.tarballUrl, listedSha256, input.actorId, {
      registrySlug,
      listed: { slug, version: release.version },
    });
  }

  /**
   * Receives an archive the upload storage has written. Once called, the
   * receiver owns that archive and removes it, whatever happens. The upload
   * interceptor's own removal is the backstop for a request that never gets
   * here.
   *
   * Only an archive directly in `<root>/.incoming/` is the receiver's: a path
   * anywhere else is a caller's bug, refused with its file neither read nor
   * removed.
   */
  async receiveUpload(input: ReceivePluginArtifactUploadInput): Promise<PluginArtifactReceipt> {
    // Decided before anything can throw, because the `finally` needs it.
    const contained = isIncomingArchive(input.archivePath, this.options.pluginsRoot);

    try {
      await this.assertServerAdmin(input.actorId);

      if (!contained) {
        throw new Error(
          `The uploaded archive ${JSON.stringify(input.archivePath)} is not in the incoming directory of the ` +
            'plugins root, so it is neither read nor removed',
        );
      }

      const expected = normalizeExpectedSha256(input.expectedSha256);

      // A cheap second line behind the upload storage's own cap.
      if (input.bytes > PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES) {
        throw new PluginArtifactTooLargeError(PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES);
      }

      return await this.withIncoming((incoming) =>
        this.accept(
          incoming.extractDir,
          { archivePath: input.archivePath, sha256: input.sha256, bytes: input.bytes, url: null },
          expected,
          input.actorId,
        ),
      );
    } finally {
      if (contained) {
        await this.cleanUp(rm(input.archivePath, { force: true }));
      }
    }
  }

  /**
   * A received artifact, read back for `GET /plugins/artifacts/:sha256`
   * (#1094). Read-only: the row's expiry does not move, and the row stays even
   * when its directory is gone. Anything but a live artifact whose directory
   * is in place answers not found, a value that is not a checksum included.
   * The checksum is taken in either case, as the post takes it.
   */
  async read(sha256: string, actorId: string): Promise<PluginArtifactReceipt> {
    await this.assertServerAdmin(actorId);
    const { artifact, directory } = await this.openArtifact(sha256);

    return this.receiptOf(artifact, directory);
  }

  /**
   * Runs the advisory check of a waiting artifact again, without the artifact
   * being posted again, and answers as `read` does (#1095). The new result
   * replaces the old one, a failed one too. An artifact that is unknown,
   * expired, or installed while the check ran answers not found.
   */
  async recheckAdvisories(sha256: string, actorId: string): Promise<PluginArtifactReceipt> {
    await this.assertServerAdmin(actorId);
    const { artifact, directory } = await this.openArtifact(sha256);

    const startedAt = new Date();
    const result = await this.advisories.run(directory);
    const checked = await this.store.recordAdvisoryCheck(directory.sha256, result, startedAt, new Date());
    if (checked === null) {
      throw new PluginArtifactNotFoundError(artifact.sha256);
    }

    return this.receiptOf(checked, directory);
  }

  /** A live artifact and its directory, or not found. */
  private async openArtifact(
    sha256: string,
  ): Promise<{ readonly artifact: PluginArtifact; readonly directory: PluginArtifactDirectory }> {
    const checksum = parseRequestedSha256(sha256);
    if (checksum === null) {
      throw new PluginArtifactNotFoundError(sha256);
    }

    const artifact = await this.store.findLive(checksum, new Date());
    if (artifact === null) {
      throw new PluginArtifactNotFoundError(checksum);
    }

    return { artifact, directory: await this.locate(artifact.slug, checksum) };
  }

  /** What `read` answers about a live artifact. */
  private async receiptOf(
    artifact: PluginArtifact,
    directory: PluginArtifactDirectory,
  ): Promise<PluginArtifactReceipt> {
    const assessment = await this.installer.assess(directory);
    // Assessed again, as the install is: the living plugin may have changed since the post (#1096).
    const update = await this.updates.assess(directory);

    return {
      artifact,
      directory,
      assessment,
      installedPlugin: comparedWithRegistry(await this.installedPlugin(artifact.slug), artifact.registrySlug),
      update,
      advisoryCheck: readStoredAdvisoryCheck(artifact),
    };
  }

  /** Before anything else, on every path: anyone but a server admin triggers no read, write or download (#1094). */
  private async assertServerAdmin(actorId: string): Promise<void> {
    if (!(await this.authority.isServerAdmin(actorId))) {
      throw new PluginInstallAuthorityError(actorId);
    }
  }

  /**
   * Downloads a link and receives what arrives: the link's own steps, shared
   * by a posted link and a registry entry's (#1097). A link with credentials
   * in it is refused before anything is fetched or written.
   */
  private async fetchLink(
    url: string,
    expected: PluginArtifactSha256,
    actorId: string,
    provenance?: RegistryProvenance,
  ): Promise<PluginArtifactReceipt> {
    const source = sourceOf(provenance);

    if (carriesCredentials(url)) {
      throw new PluginArtifactLinkRefusedError('invalid-link', { source });
    }

    return this.withIncoming(async (incoming) => {
      const written = await this.download(url, incoming.archivePath, source);

      return this.accept(
        incoming.extractDir,
        {
          archivePath: incoming.archivePath,
          sha256: written.sha256,
          bytes: written.bytes,
          // It parsed: the download succeeded.
          url: recordedLink(url),
        },
        expected,
        actorId,
        provenance,
      );
    });
  }

  /** Runs `step` with a fresh incoming workspace, and removes the workspace afterwards. */
  private async withIncoming<T>(step: (incoming: IncomingWorkspace) => Promise<T>): Promise<T> {
    const incoming = await allocateIncoming(this.options.pluginsRoot);

    try {
      return await step(incoming);
    } finally {
      await this.cleanUp(incoming.cleanup());
    }
  }

  private async download(
    url: string,
    destination: string,
    source: PluginArtifactLinkSource,
  ): Promise<{ readonly bytes: number; readonly sha256: string }> {
    const result = await this.http
      .download(url, {
        destination,
        maxBytes: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES,
        timeoutMs: PLUGIN_ARTIFACT_DOWNLOAD_TIMEOUT_MS,
      })
      .catch((err: unknown) => {
        const mapped = artifactDownloadError(err, source);
        this.logDownloadFailure(url, mapped, err);
        throw mapped;
      });

    // Any status but 2xx: the service wrote nothing.
    if (result.written === null) {
      const refused = new PluginArtifactDownloadFailedError('upstream-status', result.status, { source });
      this.logDownloadFailure(url, refused);
      throw refused;
    }

    return result.written;
  }

  /**
   * The steps every receive path shares once the archive's bytes are counted.
   * With `provenance`, the artifact must be the release its registry entry
   * lists (#1097): another slug or version is refused before placement, so the
   * refusal leaves nothing behind. A placed directory waits for the sweep, and
   * the sweep keeps every directory while the database holds no plugin row.
   */
  private async accept(
    extractDir: string,
    archive: ReceivedArchive,
    expected: PluginArtifactSha256,
    actorId: string,
    provenance?: RegistryProvenance,
  ): Promise<PluginArtifactReceipt> {
    if (archive.sha256 !== expected) {
      throw new PluginArtifactChecksumMismatchError(expected, archive.sha256, sourceOf(provenance));
    }

    await extractPluginArchive(archive.archivePath, extractDir);
    const declared = await readArtifactIdentity(extractDir);
    const { slug } = declared;

    if (provenance !== undefined && slug !== provenance.listed.slug) {
      throw new PluginRegistryReleaseMismatchError(provenance.registrySlug, 'slug', provenance.listed.slug, slug);
    }

    // A manifest with no string version is not a mismatch: the assessment
    // refuses it below, with the manifest's own copy, as for a link or upload.
    if (provenance !== undefined && declared.version !== null && declared.version !== provenance.listed.version) {
      throw new PluginRegistryReleaseMismatchError(
        provenance.registrySlug,
        'version',
        provenance.listed.version,
        declared.version,
      );
    }

    await placePluginArtifact(extractDir, this.options.pluginsRoot, slug, expected);

    // Placed: from here a failure leaves the directory for the sweep.
    const directory = await this.directories.confirm(placedDirectory(this.options.pluginsRoot, slug, expected));
    const assessment = await this.installer.assess(directory);
    const { version } = assessment.validated.manifest;

    // Every read comes before the row is written, so any failure leaves no row.
    // The install assessment above has already validated the manifest (#1096).
    const update = await this.updates.assess(directory);
    const installedPlugin = await this.installedPlugin(slug);

    // Last before the row, so a refused artifact contacts nobody (#1095). A
    // check that fails is a result like any other, and is recorded.
    const advisoryStartedAt = new Date();
    const advisoryCheck = await this.advisories.run(directory);

    const artifact = await this.store.recordReceived(
      {
        sha256: expected,
        slug,
        version,
        compressedBytes: archive.bytes,
        url: archive.url,
        registrySlug: provenance?.registrySlug ?? null,
        receivedById: actorId,
        advisoryCheck,
        advisoryStartedAt,
      },
      new Date(),
    );

    return {
      artifact,
      directory,
      assessment,
      // Against the row's registry, not this post's: a post by link or upload
      // keeps the registry the row had.
      installedPlugin: comparedWithRegistry(installedPlugin, artifact.registrySlug),
      update,
      advisoryCheck: readStoredAdvisoryCheck(artifact),
    };
  }

  /** The artifact's directory, as the resolver finds and confirms it; a missing one is not found. */
  private async locate(slug: string, sha256: PluginArtifactSha256): Promise<PluginArtifactDirectory> {
    try {
      return await this.directories.confirm(await this.directories.resolve(slug, sha256));
    } catch (err) {
      if (err instanceof PluginDirectoryNotFoundError) {
        throw new PluginArtifactNotFoundError(sha256);
      }

      throw err;
    }
  }

  /** Whether a plugin with this slug is installed, uninstalled, or has no row at all. */
  private async installedPlugin(slug: string): Promise<InstalledPluginRead> {
    const plugin = await this.db.plugin.findUnique({
      where: { slug },
      select: { version: true, uninstalledAt: true, executionModeOverride: true, registrySlug: true },
    });

    if (plugin === null) {
      return { state: 'none', version: null, executionModeOverride: null, registrySlug: null };
    }

    if (plugin.uninstalledAt !== null) {
      return { state: 'uninstalled', version: plugin.version, executionModeOverride: null, registrySlug: null };
    }

    const { version, executionModeOverride, registrySlug } = plugin;

    return { state: 'installed', version, executionModeOverride, registrySlug };
  }

  /**
   * The HTTP error carries only the reason a server admin reads, so the
   * secure-http error behind it, which says whether a TLS or DNS failure sat
   * behind `unreachable`, is logged here for the operator (#1094). Only the
   * link's host and the cause's name and code go in: the full link may carry
   * a query token. A file-system error on the destination passes through
   * unmapped and is not a download failure.
   */
  private logDownloadFailure(url: string, mapped: unknown, cause?: unknown): void {
    if (!(mapped instanceof PluginArtifactDownloadFailedError) && !(mapped instanceof PluginArtifactLinkRefusedError)) {
      return;
    }

    let host = 'an unparsable link';
    try {
      host = new URL(url).host;
    } catch {
      // The link did not parse; the refusal says so.
    }

    // Name, code and reason only. The reason is a fixed vocabulary (a DNS
    // failure reads differently from a policy block), where a message could
    // quote the link.
    const named = (value: unknown): string => {
      if (!(value instanceof Error)) {
        return 'a non-error value';
      }

      const code = 'code' in value ? value.code : undefined;
      const reason = 'reason' in value ? value.reason : undefined;
      const details = [
        typeof code === 'string' ? `code ${code}` : null,
        typeof reason === 'string' ? `reason ${reason}` : null,
      ].filter((detail) => detail !== null);
      return details.length > 0 ? `${value.name} (${details.join(', ')})` : value.name;
    };

    const inner = cause instanceof Error && cause.cause !== undefined ? `, caused by ${named(cause.cause)}` : '';
    const hasUpstreamStatus = mapped instanceof PluginArtifactDownloadFailedError && mapped.upstreamStatus !== null;
    const detail =
      cause === undefined
        ? hasUpstreamStatus
          ? `HTTP status ${mapped.upstreamStatus}`
          : ''
        : `${named(cause)}${inner}`;

    this.logger.warn(`Downloading a plugin artifact from ${host} failed as ${mapped.name}: ${detail}`);
  }

  /**
   * Waits for a removal of scratch files. One that fails is logged, not
   * thrown, so it never replaces the receipt or the error the caller should
   * see; the sweep removes what it leaves under `.incoming`.
   */
  private async cleanUp(removal: Promise<void>): Promise<void> {
    await removal.catch((err: unknown) => {
      this.logger.warn(
        `Scratch files of a received plugin artifact could not be removed; the sweep will remove them: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }
}
