import type { PluginRegistrySource, Prisma } from '@bge/database';
import { DatabaseService, isPrismaDependentRecordNotFoundError } from '@bge/database';
import { SecureHttpService } from '@bge/secure-http';
import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import type { RegistryIndex, RegistrySkip } from '@boardgamesempire/plugin-manifest';
import { parseRegistryIndex } from '@boardgamesempire/plugin-manifest';
import { Injectable, Logger } from '@nestjs/common';
import { describeCause } from '../receive/describe-thrown';
import { outboundFailure } from '../receive/outbound-failure';
import { requestWithDeadline } from '../receive/request-with-deadline';
import { warnEach } from '../util/warn-each';
import type { PluginRegistryReadError } from './registry.errors';
import {
  isPluginRegistryReadError,
  PluginRegistryIdentityMismatchError,
  PluginRegistryIndexMalformedError,
  PluginRegistrySchemaUnsupportedError,
  PluginRegistrySourceNotFoundError,
  PluginRegistryUnreachableError,
} from './registry.errors';

/**
 * One 30-second limit for reading a registry's index, from the first request
 * to the last byte of the answer, however many redirects it follows (#1097).
 */
export const PLUGIN_REGISTRY_FETCH_TIMEOUT_MS = 30_000;

/** What `read` returns: the index, with what the reader skipped as malformed. */
interface PluginRegistryRead {
  readonly index: RegistryIndex;
  readonly skipped: RegistrySkip[];
}

/**
 * A registry's index as read, with what the reader skipped as malformed, and
 * the registry source's row as the read left it: the row the bookkeeping write
 * returned, or the row read again when that write failed.
 */
export interface PluginRegistryFetch extends PluginRegistryRead {
  readonly source: PluginRegistrySource;
}

/**
 * How one read of a registry source went. A failure the server answers for is
 * a value here, with the row as the failure write left it (or as it was read
 * again, when that write failed), so a read of every registry can report it
 * beside the others. `removed` is a source a server admin removed while its
 * index was read, whichever way the read went (#1101).
 */
export type PluginRegistryReadOutcome =
  | ({ readonly kind: 'read' } & PluginRegistryFetch)
  | { readonly kind: 'removed' }
  | { readonly error: PluginRegistryReadError; readonly kind: 'failed'; readonly source: PluginRegistrySource };

/** The largest `registrySchemaVersion` the Int column holds. */
const MAX_COLUMN_INT = 2 ** 31 - 1;

/** What the row records after a failed read: its code, and the index's version when that is a number the column can hold. */
const failureRecord = (err: PluginRegistryReadError): Prisma.PluginRegistrySourceUpdateInput => {
  if (err instanceof PluginRegistryUnreachableError) {
    return { lastFetchError: `PLUGIN_REGISTRY_UNREACHABLE:${err.reason}` };
  }

  if (err instanceof PluginRegistryIndexMalformedError) {
    return { lastFetchError: 'PLUGIN_REGISTRY_INDEX_MALFORMED' };
  }

  if (err instanceof PluginRegistryIdentityMismatchError) {
    return { lastFetchError: 'PLUGIN_REGISTRY_IDENTITY_MISMATCH' };
  }

  const { registrySchemaVersion } = err;

  return {
    lastFetchError: 'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED',
    ...(Number.isInteger(registrySchemaVersion) && Math.abs(registrySchemaVersion) <= MAX_COLUMN_INT
      ? { registrySchemaVersion }
      : {}),
  };
};

/**
 * One line for a skipped entry or release. Everything in it came from the
 * registry, so it is quoted: a registry cannot forge a log line.
 */
const describeSkip = (skip: RegistrySkip): string => {
  switch (skip.kind) {
    case 'entry':
      return `skipped entry ${skip.position}${skip.slug === null ? '' : ` (${quoteUntrustedText(skip.slug)})`}: ${quoteUntrustedText(skip.issues.join('; '))}`;

    case 'release':
      return `skipped the ${quoteUntrustedText(skip.channel)} release of ${quoteUntrustedText(skip.slug)}: ${skip.reason}`;

    case 'duplicate':
      return `skipped entry ${skip.position}: duplicate slug ${quoteUntrustedText(skip.slug)}`;
  }
};

const describeFailure = (err: unknown): string => (err instanceof Error ? `${err.name}: ${err.message}` : String(err));

/**
 * A failed read for the log: the read error's own message, which holds no
 * address, and what caused it by class and code, since a cause's message
 * quotes the whole address (#1101).
 */
const describeReadFailure = (err: PluginRegistryReadError): string =>
  err.cause === undefined ? describeFailure(err) : `${describeFailure(err)} (${describeCause(err.cause)})`;

/**
 * Reads a plugin registry's index (#1097). One request per call, through the
 * outbound HTTP policy, and the index is never stored: each browse and each
 * install from an entry reads it anew. So does an update check, which a server
 * admin asks for or, for a plugin whose check is on, the server runs at boot
 * and hourly (#1099).
 *
 * Every read of a registry source leaves its outcome on the registry source's row, so a server
 * admin can see why a registry stopped answering: `lastFetchedAt` and a null
 * `lastFetchError` after a success, the failure's code after a failure. That
 * write is bookkeeping, so a failure of it is logged and never replaces the
 * real result. The row is then read again, because the caller judges the
 * source on it, and a failure of that read is thrown (#1101).
 *
 * A registry is a convenience, not a gate: its failures are refusals with
 * stable codes, and each says installing by link or upload still works.
 */
@Injectable()
export class PluginRegistryClient {
  private readonly logger = new Logger(PluginRegistryClient.name);

  constructor(
    private readonly http: SecureHttpService,
    private readonly db: DatabaseService,
  ) {}

  /** `readSource`, throwing the failure instead of answering it. A source removed meanwhile is not found. */
  async fetchIndex(source: PluginRegistrySource): Promise<PluginRegistryFetch> {
    const outcome = await this.readSource(source);

    if (outcome.kind === 'removed') {
      throw new PluginRegistrySourceNotFoundError(source.slug);
    }

    if (outcome.kind === 'failed') {
      throw outcome.error;
    }

    return { index: outcome.index, skipped: outcome.skipped, source: outcome.source };
  }

  /** Reads a source's index and records the outcome on its row. Anything but a read error throws. */
  async readSource(source: PluginRegistrySource): Promise<PluginRegistryReadOutcome> {
    let fetched: PluginRegistryRead;

    try {
      fetched = await this.read(source.indexUrl, source.slug);
    } catch (err) {
      if (!isPluginRegistryReadError(err)) {
        throw err;
      }

      const recorded = await this.recordFailure(source, err);

      return recorded === null ? { kind: 'removed' } : { kind: 'failed', source: recorded, error: err };
    }

    warnEach(
      this.logger,
      fetched.skipped,
      (skip) => `Plugin registry ${source.slug} ${describeSkip(skip)}`,
      (count) => `Plugin registry ${source.slug} skipped ${count} more entries or releases`,
    );

    const recorded = await this.record(source, {
      lastFetchedAt: new Date(),
      lastFetchError: null,
      registrySchemaVersion: fetched.index.registrySchemaVersion,
    });

    return recorded === null ? { kind: 'removed' } : { kind: 'read', ...fetched, source: recorded };
  }

  /**
   * Reads an address no registry source has yet, to add one (#1101). The index
   * says who it is, so no slug is expected of it, and there is no row to record
   * on. The errors name no registry.
   */
  async readAddress(indexUrl: string): Promise<RegistryIndex> {
    try {
      const { index } = await this.read(indexUrl, null);

      return index;
    } catch (err) {
      if (isPluginRegistryReadError(err)) {
        this.logger.warn(`A plugin registry could not be added: ${describeReadFailure(err)}`);
      }

      throw err;
    }
  }

  /**
   * The request and the parse, throwing the registry errors; nothing is
   * recorded here. `registrySlug` is the source's, which the index has to name,
   * or null for an address being added.
   */
  private async read(indexUrl: string, registrySlug: string | null): Promise<PluginRegistryRead> {
    const response = await requestWithDeadline(
      this.http,
      indexUrl,
      { responseType: 'json' },
      PLUGIN_REGISTRY_FETCH_TIMEOUT_MS,
    ).catch((err: unknown) => {
      throw this.unreachable(registrySlug, err);
    });

    if (response.status < 200 || response.status >= 300) {
      throw new PluginRegistryUnreachableError(registrySlug, 'upstream-status', response.status);
    }

    // The service decodes a body it cannot parse, and an empty one, as null.
    const parsed = parseRegistryIndex(response.body);

    switch (parsed.kind) {
      case 'parsed':
        // The index names its registry; one naming another is not this
        // source's, whatever the address served it (#1097).
        if (registrySlug !== null && parsed.index.slug !== registrySlug) {
          throw new PluginRegistryIdentityMismatchError(registrySlug, parsed.index.slug);
        }

        return { index: parsed.index, skipped: parsed.skipped };

      case 'unsupported':
        throw new PluginRegistrySchemaUnsupportedError(registrySlug, parsed.registrySchemaVersion);

      case 'malformed':
        throw new PluginRegistryIndexMalformedError(
          registrySlug,
          response.body === null ? ['the answer is empty or is not JSON'] : parsed.issues,
        );
    }
  }

  /** The registry error for a failed request; anything that is not an outbound failure goes on as it is. */
  private unreachable(registrySlug: string | null, err: unknown): unknown {
    const failure = outboundFailure(err);
    const options = { cause: err };

    switch (failure.kind) {
      case 'download-failed':
      case 'link-refused':
        return new PluginRegistryUnreachableError(registrySlug, failure.reason, null, options);

      case 'too-large':
        return new PluginRegistryUnreachableError(registrySlug, 'too-large', null, options);

      case 'other':
        return err;
    }
  }

  /** Logs and records a failed read. Returns what `record` does. */
  private recordFailure(
    source: PluginRegistrySource,
    err: PluginRegistryReadError,
  ): Promise<PluginRegistrySource | null> {
    if (err instanceof PluginRegistryIndexMalformedError || err instanceof PluginRegistryIdentityMismatchError) {
      this.logger.warn(`Plugin registry ${source.slug} sent an index the server cannot read: ${describeFailure(err)}`);
    } else if (err instanceof PluginRegistryUnreachableError) {
      this.logger.warn(`Plugin registry ${source.slug} could not be read: ${describeReadFailure(err)}`);
    }

    return this.record(source, failureRecord(err));
  }

  /**
   * Writes the outcome on the source's row and returns the row, or null when
   * the source is gone. Any other failure of the write is logged, and the row
   * is read again: a server admin may have switched the source off or changed
   * its channels since the caller read it, so that row can't be answered. When
   * the row can't be read either, that failure is thrown (#1101).
   *
   * By id, not by slug: a source removed during a slow read may have been added
   * again under the same slug, at another address, and this outcome is not that
   * one's (#1101).
   */
  private async record(
    source: PluginRegistrySource,
    data: Prisma.PluginRegistrySourceUpdateInput,
  ): Promise<PluginRegistrySource | null> {
    try {
      return await this.db.pluginRegistrySource.update({ where: { id: source.id }, data });
    } catch (err) {
      if (isPrismaDependentRecordNotFoundError(err)) {
        return null;
      }

      this.logger.warn(
        `The outcome of reading plugin registry ${source.slug} could not be recorded: ${describeFailure(err)}`,
      );

      return this.db.pluginRegistrySource.findUnique({ where: { id: source.id } });
    }
  }
}
