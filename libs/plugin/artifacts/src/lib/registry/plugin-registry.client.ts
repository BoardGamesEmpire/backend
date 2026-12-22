import type { PluginRegistrySource, Prisma } from '@bge/database';
import { DatabaseService } from '@bge/database';
import { SecureHttpService } from '@bge/secure-http';
import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import type { RegistryIndex, RegistrySkip } from '@boardgamesempire/plugin-manifest';
import { parseRegistryIndex } from '@boardgamesempire/plugin-manifest';
import { Injectable, Logger } from '@nestjs/common';
import { outboundFailure } from '../receive/outbound-failure';
import {
  PluginRegistryIdentityMismatchError,
  PluginRegistryIndexMalformedError,
  PluginRegistrySchemaUnsupportedError,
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
 * returned, or the row the caller gave when that write failed.
 */
export interface PluginRegistryFetch extends PluginRegistryRead {
  readonly source: PluginRegistrySource;
}

/** The largest `registrySchemaVersion` the Int column holds. */
const MAX_COLUMN_INT = 2 ** 31 - 1;

/** What the row records after a failed fetch: the code, and the version when it was a number the column can hold. */
const failureRecord = (code: string, registrySchemaVersion?: number) => ({
  lastFetchError: code,
  ...(registrySchemaVersion !== undefined &&
  Number.isInteger(registrySchemaVersion) &&
  Math.abs(registrySchemaVersion) <= MAX_COLUMN_INT
    ? { registrySchemaVersion }
    : {}),
});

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
 * Reads a plugin registry's index (#1097). One request per call, through the
 * outbound HTTP policy; nothing fetches at boot or on a schedule, and the
 * index is never stored: each browse and each install from an entry reads it
 * anew.
 *
 * Every call leaves its outcome on the registry source's row, so a server
 * admin can see why a registry stopped answering: `lastFetchedAt` and a null
 * `lastFetchError` after a success, the failure's code after a failure. That
 * write is bookkeeping, so a failure of it is logged and never replaces the
 * real result.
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

  async fetchIndex(source: PluginRegistrySource): Promise<PluginRegistryFetch> {
    let fetched: PluginRegistryRead;

    try {
      fetched = await this.read(source);
    } catch (err) {
      await this.recordFailure(source.slug, err);
      throw err;
    }

    for (const skip of fetched.skipped) {
      this.logger.warn(`Plugin registry ${source.slug} ${describeSkip(skip)}`);
    }

    const recorded = await this.record(source.slug, {
      lastFetchedAt: new Date(),
      lastFetchError: null,
      registrySchemaVersion: fetched.index.registrySchemaVersion,
    });

    return { ...fetched, source: recorded ?? source };
  }

  /** The request and the parse, throwing the registry errors; nothing is recorded here. */
  private async read(source: PluginRegistrySource): Promise<PluginRegistryRead> {
    // The service's timeoutMs limits each hop on its own, and its address
    // lookup does not observe the abort signal. Race the request against one
    // deadline covering the whole read while still aborting the signal to
    // cancel in-flight HTTP work. A timer rather than AbortSignal.timeout, so
    // tests can drive it (#1097).
    const deadline = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        deadline.abort();
        reject(new PluginRegistryUnreachableError(source.slug, 'timeout', null, { cause: deadline.signal.reason }));
      }, PLUGIN_REGISTRY_FETCH_TIMEOUT_MS);
    });
    const request = this.http
      .request(source.indexUrl, {
        responseType: 'json',
        timeoutMs: PLUGIN_REGISTRY_FETCH_TIMEOUT_MS,
        signal: deadline.signal,
      })
      .catch((err: unknown) => {
        // The service reports only its own per-hop timer as a timeout; an
        // abort of this deadline comes through as whatever the hop threw.
        throw deadline.signal.aborted
          ? new PluginRegistryUnreachableError(source.slug, 'timeout', null, { cause: err })
          : this.unreachable(source.slug, err);
      });
    // If the deadline wins while a DNS lookup is still pending, keep its
    // eventual rejection from becoming unhandled.
    void request.catch(() => undefined);

    const response = await Promise.race([request, timedOut]).finally(() => clearTimeout(timer));

    if (response.status < 200 || response.status >= 300) {
      throw new PluginRegistryUnreachableError(source.slug, 'upstream-status', response.status);
    }

    // The service decodes a body it cannot parse, and an empty one, as null.
    const parsed = parseRegistryIndex(response.body);

    switch (parsed.kind) {
      case 'parsed':
        // The index names its registry; one naming another is not this
        // source's, whatever the address served it (#1097).
        if (parsed.index.slug !== source.slug) {
          throw new PluginRegistryIdentityMismatchError(source.slug, parsed.index.slug);
        }

        return { index: parsed.index, skipped: parsed.skipped };

      case 'unsupported':
        throw new PluginRegistrySchemaUnsupportedError(source.slug, parsed.registrySchemaVersion);

      case 'malformed':
        throw new PluginRegistryIndexMalformedError(
          source.slug,
          response.body === null ? ['the answer is empty or is not JSON'] : parsed.issues,
        );
    }
  }

  /** The registry error for a failed request; anything that is not an outbound failure goes on as it is. */
  private unreachable(registrySlug: string, err: unknown): unknown {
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

  private async recordFailure(registrySlug: string, err: unknown): Promise<void> {
    if (err instanceof PluginRegistryUnreachableError) {
      await this.record(registrySlug, failureRecord(`PLUGIN_REGISTRY_UNREACHABLE:${err.reason}`));
    } else if (err instanceof PluginRegistryIndexMalformedError) {
      await this.record(registrySlug, failureRecord('PLUGIN_REGISTRY_INDEX_MALFORMED'));
    } else if (err instanceof PluginRegistrySchemaUnsupportedError) {
      await this.record(registrySlug, failureRecord('PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED', err.registrySchemaVersion));
    } else if (err instanceof PluginRegistryIdentityMismatchError) {
      await this.record(registrySlug, failureRecord('PLUGIN_REGISTRY_IDENTITY_MISMATCH'));
    }

    if (err instanceof PluginRegistryIndexMalformedError || err instanceof PluginRegistryIdentityMismatchError) {
      this.logger.warn(`Plugin registry ${registrySlug} sent an index the server cannot read: ${describeFailure(err)}`);
    } else if (err instanceof PluginRegistryUnreachableError) {
      this.logger.warn(`Plugin registry ${registrySlug} could not be read: ${describeFailure(err.cause ?? err)}`);
    }
  }

  /** Writes the outcome on the row and returns the row, or null when the write failed. */
  private async record(
    registrySlug: string,
    data: Prisma.PluginRegistrySourceUpdateInput,
  ): Promise<PluginRegistrySource | null> {
    try {
      return await this.db.pluginRegistrySource.update({ where: { slug: registrySlug }, data });
    } catch (err) {
      this.logger.warn(
        `The outcome of reading plugin registry ${registrySlug} could not be recorded: ${describeFailure(err)}`,
      );

      return null;
    }
  }
}
