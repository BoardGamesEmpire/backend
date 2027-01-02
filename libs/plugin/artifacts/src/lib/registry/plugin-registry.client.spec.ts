import type { PluginRegistrySource } from '@bge/database';
import { Prisma } from '@bge/database';
import type { SafeHttpResponse, SecureHttpService } from '@bge/secure-http';
import {
  OutboundNetworkError,
  RedirectToDisallowedTargetError,
  RequestTimeoutError,
  ResponseTooLargeError,
  SsrfRejectionError,
} from '@bge/secure-http';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import { Logger } from '@nestjs/common';
import { WARN_EACH_LIMIT } from '../util/warn-each';
import { PLUGIN_REGISTRY_FETCH_TIMEOUT_MS, PluginRegistryClient } from './plugin-registry.client';
import {
  PluginRegistryIdentityMismatchError,
  PluginRegistryIndexMalformedError,
  PluginRegistrySchemaUnsupportedError,
  PluginRegistrySourceNotFoundError,
  PluginRegistryUnreachableError,
} from './registry.errors';

const NOW = new Date('2026-12-17T12:00:00.000Z');

const SOURCE: PluginRegistrySource = {
  id: 'src-1',
  slug: 'bge-official',
  name: 'Board Games Empire official registry',
  indexUrl: 'https://registry.example.test/registry/index.json',
  official: true,
  enabled: true,
  releaseChannels: [],
  addedById: null,
  registrySchemaVersion: null,
  lastFetchedAt: null,
  lastFetchError: 'PLUGIN_REGISTRY_INDEX_MALFORMED',
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

/** The row as the bookkeeping write leaves it after a good read. */
const RECORDED: PluginRegistrySource = {
  ...SOURCE,
  lastFetchedAt: NOW,
  lastFetchError: null,
  registrySchemaVersion: 1,
};

const SHA = 'a'.repeat(64);

const entry = (slug: string, overrides: Record<string, unknown> = {}) => ({
  slug,
  displayName: { en: 'Digest' },
  description: { en: 'Sends a digest.' },
  author: { name: 'Someone' },
  category: 'notification-channel',
  official: true,
  releases: { stable: { version: '1.2.0', tarballUrl: `https://registry.example.test/${slug}.tgz`, sha256: SHA } },
  ...overrides,
});

const index = (plugins: unknown[] = [entry('acme.digest')]) => ({
  registrySchemaVersion: 1,
  slug: 'bge-official',
  name: 'Official',
  plugins,
});

const answer = (body: unknown, status = 200): SafeHttpResponse =>
  ({ body, status, raw: '', headers: {}, finalUrl: SOURCE.indexUrl, redirectCount: 0, setCookie: [] }) as never;

describe('PluginRegistryClient (#1097)', () => {
  let db: MockDatabaseService;
  let http: { request: jest.Mock };
  let client: PluginRegistryClient;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });
    db = createMockDatabaseService();
    http = { request: jest.fn() };
    client = new PluginRegistryClient(http as unknown as SecureHttpService, db as never);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    db.pluginRegistrySource.update.mockResolvedValue(RECORDED as never);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const failure = async (): Promise<unknown> =>
    client.fetchIndex(SOURCE).then(
      () => null,
      (err: unknown) => err,
    );

  it('reads the index with one request for JSON and returns it with what it skipped', async () => {
    http.request.mockResolvedValue(answer(index([entry('acme.digest'), { slug: 'acme.broken' }])));

    const result = await client.fetchIndex(SOURCE);

    expect(http.request).toHaveBeenCalledTimes(1);
    expect(http.request).toHaveBeenCalledWith(SOURCE.indexUrl, expect.objectContaining({ responseType: 'json' }));
    expect(result.index.entries.map((e) => e.slug)).toEqual(['acme.digest']);
    expect(result.skipped).toEqual([expect.objectContaining({ kind: 'entry', position: 1, slug: 'acme.broken' })]);
  });

  describe('a request the outbound HTTP policy or the network refuses', () => {
    const toUnreachable = (reason: string, upstreamStatus: number | null = null) =>
      expect.objectContaining({
        name: 'PluginRegistryUnreachableError',
        registrySlug: 'bge-official',
        reason,
        upstreamStatus,
      });

    it('maps a policy refusal to unreachable: blocked-by-policy (#1097)', async () => {
      http.request.mockRejectedValue(new SsrfRejectionError('registry.example.test', 'private-range', '10.0.0.5'));

      expect(await failure()).toEqual(toUnreachable('blocked-by-policy'));
      expect(db.pluginRegistrySource.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'src-1' },
          data: expect.objectContaining({ lastFetchError: 'PLUGIN_REGISTRY_UNREACHABLE:blocked-by-policy' }),
        }),
      );
    });

    it('maps a redirect the policy refuses', async () => {
      http.request.mockRejectedValue(
        new RedirectToDisallowedTargetError(
          'https://a.test/',
          'https://10.0.0.5/',
          new SsrfRejectionError('10.0.0.5', 'private-range'),
        ),
      );

      expect(await failure()).toEqual(toUnreachable('redirect-blocked'));
    });

    it('maps a timeout', async () => {
      http.request.mockRejectedValue(new RequestTimeoutError(SOURCE.indexUrl, 30_000));

      expect(await failure()).toEqual(toUnreachable('timeout'));
    });

    // The service's timeoutMs limits each hop on its own, so a registry that
    // redirects and stalls on every hop would hold the request open for the
    // limit times the redirect cap. One deadline covers the whole read (#1097).
    it('gives up on the whole read after one limit, however many hops it takes (#1097)', async () => {
      http.request.mockImplementation(
        (_url: string, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason));
          }),
      );

      const pending = failure();
      await jest.advanceTimersByTimeAsync(PLUGIN_REGISTRY_FETCH_TIMEOUT_MS);

      expect(await pending).toEqual(toUnreachable('timeout'));
      expect(db.pluginRegistrySource.update).toHaveBeenCalledWith({
        where: { id: 'src-1' },
        data: { lastFetchError: 'PLUGIN_REGISTRY_UNREACHABLE:timeout' },
      });
    });

    // `node:dns/promises.lookup` does not accept an AbortSignal, so a stalled
    // lookup leaves `http.request` pending past abort. The deadline race must
    // still settle at the timeout, abort the signal, and absorb a later failure.
    it('gives up at the deadline even when the request does not observe the abort signal (#1097)', async () => {
      let seenSignal: AbortSignal | undefined;
      let rejectLater!: (err: unknown) => void;
      http.request.mockImplementation((_url: string, options: { signal: AbortSignal }) => {
        seenSignal = options.signal;
        return new Promise((_resolve, reject) => {
          rejectLater = reject;
        });
      });

      const pending = failure();
      await jest.advanceTimersByTimeAsync(PLUGIN_REGISTRY_FETCH_TIMEOUT_MS);

      expect(await pending).toEqual(toUnreachable('timeout'));
      expect(seenSignal?.aborted).toBe(true);
      expect(jest.getTimerCount()).toBe(0);

      rejectLater(new Error('DNS lookup timed out later'));
      await Promise.resolve();
    });

    it('leaves no deadline timer behind after a read (#1097)', async () => {
      http.request.mockResolvedValue(answer(index()));

      await client.fetchIndex(SOURCE);

      expect(http.request).toHaveBeenCalledWith(
        SOURCE.indexUrl,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(jest.getTimerCount()).toBe(0);
    });

    it('maps a network failure to unreachable', async () => {
      http.request.mockRejectedValue(new OutboundNetworkError(SOURCE.indexUrl, new Error('ECONNRESET')));

      expect(await failure()).toEqual(toUnreachable('unreachable'));
    });

    it('maps an index over the size the server reads to too-large', async () => {
      http.request.mockRejectedValue(new ResponseTooLargeError(SOURCE.indexUrl, 10 * 1024 * 1024));

      expect(await failure()).toEqual(toUnreachable('too-large'));
    });

    it('maps a 500 to upstream-status with its status', async () => {
      http.request.mockResolvedValue(answer(null, 500));

      expect(await failure()).toEqual(toUnreachable('upstream-status', 500));
    });

    it('treats a 304 or a 404 as upstream-status too, never as an index', async () => {
      http.request.mockResolvedValue(answer(index(), 404));

      expect(await failure()).toEqual(toUnreachable('upstream-status', 404));
    });

    it('lets an error that is not an outbound failure propagate, and records nothing', async () => {
      const bug = new TypeError('a bug');
      http.request.mockRejectedValue(bug);

      expect(await failure()).toBe(bug);
      expect(db.pluginRegistrySource.update).not.toHaveBeenCalled();
    });
  });

  // Review focus: HTML from a captive portal, a JSON array and an empty body
  // are not indexes, and must be refused as such, never a 500 (#1097).
  it.each([
    ['an empty or non-JSON body (null)', null],
    ['a JSON array', []],
    ['a string', '<html>sign in to the wifi</html>'],
    ['a number', 7],
    ['an object with no schema version', { plugins: [] }],
  ])('maps %s to an index-malformed refusal (#1097)', async (_label, body) => {
    http.request.mockResolvedValue(answer(body));

    const err = await failure();

    expect(err).toBeInstanceOf(PluginRegistryIndexMalformedError);
    expect(err).toMatchObject({ registrySlug: 'bge-official', issues: expect.any(Array) });
    expect(db.pluginRegistrySource.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastFetchError: 'PLUGIN_REGISTRY_INDEX_MALFORMED' }) }),
    );
  });

  // The index names its own registry. One that names another is not the
  // source's: its entries must not be shown, badged official or recorded with
  // this source's provenance (#1097).
  it("refuses an index that names another registry than the source's, and records why", async () => {
    http.request.mockResolvedValue(answer({ ...index(), slug: 'someone-else' }));

    const err = await failure();

    expect(err).toBeInstanceOf(PluginRegistryIdentityMismatchError);
    expect(err).toMatchObject({ registrySlug: 'bge-official', indexSlug: 'someone-else' });
    expect(db.pluginRegistrySource.update).toHaveBeenCalledWith({
      where: { id: 'src-1' },
      data: { lastFetchError: 'PLUGIN_REGISTRY_IDENTITY_MISMATCH' },
    });
  });

  it('reports an unsupported schema version and records it on the row', async () => {
    http.request.mockResolvedValue(answer({ registrySchemaVersion: 2, plugins: [] }));

    const err = await failure();

    expect(err).toBeInstanceOf(PluginRegistrySchemaUnsupportedError);
    expect(err).toMatchObject({ registrySlug: 'bge-official', registrySchemaVersion: 2 });
    expect(db.pluginRegistrySource.update).toHaveBeenCalledWith({
      where: { id: 'src-1' },
      data: { lastFetchError: 'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED', registrySchemaVersion: 2 },
    });
  });

  it('does not record a schema version that no integer column can hold', async () => {
    http.request.mockResolvedValue(answer({ registrySchemaVersion: 1e12, plugins: [] }));

    expect(await failure()).toBeInstanceOf(PluginRegistrySchemaUnsupportedError);
    expect(db.pluginRegistrySource.update).toHaveBeenCalledWith({
      where: { id: 'src-1' },
      data: { lastFetchError: 'PLUGIN_REGISTRY_SCHEMA_UNSUPPORTED' },
    });
  });

  it('records lastFetchedAt and clears lastFetchError after a success', async () => {
    http.request.mockResolvedValue(answer(index()));

    await client.fetchIndex(SOURCE);

    expect(db.pluginRegistrySource.update).toHaveBeenCalledWith({
      where: { id: 'src-1' },
      data: { lastFetchedAt: NOW, lastFetchError: null, registrySchemaVersion: 1 },
    });
  });

  // The browse answer shows the row as the read left it. Handing it back here
  // saves the catalog a second read, and the row it was given would still show
  // the last attempt's failure (#1097).
  it('hands back the row the bookkeeping write returned', async () => {
    http.request.mockResolvedValue(answer(index()));

    const result = await client.fetchIndex(SOURCE);

    expect(result.source).toEqual(RECORDED);
  });

  // The caller judges the source on this row, so one read before the fetch
  // would let a source switched off meanwhile still serve an install.
  describe('when the bookkeeping write fails (#1101)', () => {
    const SWITCHED_OFF: PluginRegistrySource = { ...SOURCE, enabled: false };

    beforeEach(() => {
      db.pluginRegistrySource.update.mockRejectedValue(new Error('the write timed out'));
      http.request.mockResolvedValue(answer(index()));
    });

    it('hands back the row as it is now, not as it was given', async () => {
      db.pluginRegistrySource.findUnique.mockResolvedValue(SWITCHED_OFF as never);

      const result = await client.fetchIndex(SOURCE);

      expect(result.source).toEqual(SWITCHED_OFF);
      expect(db.pluginRegistrySource.findUnique).toHaveBeenCalledWith({ where: { id: 'src-1' } });
    });

    it('says the source is removed when its row is gone', async () => {
      db.pluginRegistrySource.findUnique.mockResolvedValue(null);

      await expect(client.readSource(SOURCE)).resolves.toEqual({ kind: 'removed' });
    });

    it('fails when the row cannot be read either, rather than answer from the old one', async () => {
      const down = new Error('the database is down');
      db.pluginRegistrySource.findUnique.mockRejectedValue(down);

      await expect(client.readSource(SOURCE)).rejects.toBe(down);
    });
  });

  it('records the failure code after a failure and keeps lastFetchedAt', async () => {
    http.request.mockRejectedValue(new RequestTimeoutError(SOURCE.indexUrl, 30_000));

    await failure();

    const [{ data }] = db.pluginRegistrySource.update.mock.calls[0];
    expect(data).toEqual({ lastFetchError: 'PLUGIN_REGISTRY_UNREACHABLE:timeout' });
    expect(data).not.toHaveProperty('lastFetchedAt');
  });

  it('logs each skipped entry and release with the registry slug', async () => {
    http.request.mockResolvedValue(
      answer(
        index([
          entry('acme.digest', {
            releases: {
              stable: { version: 'v1.0.0', tarballUrl: 'https://registry.example.test/a.tgz', sha256: SHA },
              operator: { version: '1.0.0', tarballUrl: 'https://registry.example.test/a.tgz', sha256: SHA },
            },
          }),
          { slug: 'acme.broken' },
          entry('acme.digest'),
        ]),
      ),
    );

    await client.fetchIndex(SOURCE);

    const lines = warn.mock.calls.map(([line]) => String(line));
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      expect(line).toContain('bge-official');
    }

    expect(lines.join('\n')).toMatch(/version-not-canonical/);
    expect(lines.join('\n')).toMatch(/unknown-channel/);
    expect(lines.join('\n')).toMatch(/broken/);
    expect(lines.join('\n')).toMatch(/duplicate/);
  });

  // The registry decides how many entries it lists, and an update check reads it on a schedule (#1099).
  it('logs a bounded number of lines however many entries it skipped (#1099)', async () => {
    http.request.mockResolvedValue(answer(index(Array.from({ length: 500 }, () => ({ slug: 'acme.broken' })))));

    await client.fetchIndex(SOURCE);

    expect(warn).toHaveBeenCalledTimes(WARN_EACH_LIMIT + 1);
    expect(String(warn.mock.lastCall?.[0])).toContain(`skipped ${500 - WARN_EACH_LIMIT} more`);
  });

  it('logs the issues with an index it cannot read quoted', async () => {
    http.request.mockResolvedValue(answer({ registrySchemaVersion: 1, plugins: 'x', 'evil\nforged line': 1 }));

    const err = await failure();

    expect(err).toBeInstanceOf(PluginRegistryIndexMalformedError);
    const [line] = warn.mock.calls.map(([text]) => String(text));
    expect(line).toContain('sent an index the server cannot read');
    expect(line).not.toMatch(/\n/);
    expect(line).toContain(quoteUntrustedText((err as PluginRegistryIndexMalformedError).issues.join('; ')));
  });

  it('keeps a registry-supplied issue from forging a log line (#1097)', () => {
    const err = new PluginRegistryIndexMalformedError('bge-official', ['plugins.0: bad\nWARN forged line']);

    expect(err.message).not.toMatch(/\n/);
    expect(err.message).toContain(quoteUntrustedText('plugins.0: bad\nWARN forged line'));
  });

  it('lets a failure of the bookkeeping write be logged, never thrown over the real result (#1097)', async () => {
    db.pluginRegistrySource.update.mockRejectedValue(new Error('the write timed out'));
    db.pluginRegistrySource.findUnique.mockResolvedValue(SOURCE as never);
    http.request.mockResolvedValue(answer(index()));

    await expect(client.fetchIndex(SOURCE)).resolves.toMatchObject({ index: { slug: 'bge-official' } });
    expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).toMatch(/the write timed out/);

    http.request.mockRejectedValue(new RequestTimeoutError(SOURCE.indexUrl, 30_000));

    expect(await failure()).toBeInstanceOf(PluginRegistryUnreachableError);
  });

  // The outcome is written by the row's id. By slug, a slow read of a removed
  // source would land on another registry added since under the same slug.
  describe('a source removed while its index was read (#1101)', () => {
    beforeEach(() => {
      db.pluginRegistrySource.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record was found for an update', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );
    });

    it.each([
      ['a good read', () => http.request.mockResolvedValue(answer(index()))],
      ['a failed read', () => http.request.mockRejectedValue(new RequestTimeoutError(SOURCE.indexUrl, 30_000))],
    ])('says so after %s', async (_label, serve) => {
      serve();

      await expect(client.readSource(SOURCE)).resolves.toEqual({ kind: 'removed' });
      expect(await failure()).toEqual(new PluginRegistrySourceNotFoundError('bge-official'));
      expect(db.pluginRegistrySource.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'src-1' } }));
    });
  });

  // The read of every registry reports a failed one beside the others, so it
  // takes the failure as a value, with the row as the failure write left it
  // (#1101).
  describe('readSource (#1101)', () => {
    const FAILED: PluginRegistrySource = { ...SOURCE, lastFetchError: 'PLUGIN_REGISTRY_UNREACHABLE:timeout' };

    it.each([
      [
        'unreachable',
        () => http.request.mockRejectedValue(new RequestTimeoutError(SOURCE.indexUrl, 30_000)),
        PluginRegistryUnreachableError,
      ],
      ['not an index', () => http.request.mockResolvedValue(answer([])), PluginRegistryIndexMalformedError],
      [
        'a newer format',
        () => http.request.mockResolvedValue(answer({ registrySchemaVersion: 2, plugins: [] })),
        PluginRegistrySchemaUnsupportedError,
      ],
      [
        'another registry',
        () => http.request.mockResolvedValue(answer({ ...index(), slug: 'someone-else' })),
        PluginRegistryIdentityMismatchError,
      ],
    ])(
      'answers a registry that is %s as a failure, with the row the failure write returned',
      async (_, serve, error) => {
        db.pluginRegistrySource.update.mockResolvedValue(FAILED as never);
        serve();

        const outcome = await client.readSource(SOURCE);

        expect(outcome).toEqual({ kind: 'failed', source: FAILED, error: expect.any(error) });
      },
    );

    it('answers the row as it is now when the failure cannot be recorded', async () => {
      const current: PluginRegistrySource = { ...SOURCE, releaseChannels: ['Beta'] };
      db.pluginRegistrySource.update.mockRejectedValue(new Error('the write timed out'));
      db.pluginRegistrySource.findUnique.mockResolvedValue(current as never);
      http.request.mockResolvedValue(answer([]));

      const outcome = await client.readSource(SOURCE);

      expect(outcome).toEqual({
        kind: 'failed',
        source: current,
        error: expect.any(PluginRegistryIndexMalformedError),
      });
    });

    it('answers a good read with the index and the row the success write returned', async () => {
      http.request.mockResolvedValue(answer(index()));

      const outcome = await client.readSource(SOURCE);

      expect(outcome).toMatchObject({ kind: 'read', source: RECORDED, skipped: [] });
      expect(outcome.kind === 'read' && outcome.index.slug).toBe('bge-official');
    });

    it('lets an error that is not a read error through', async () => {
      const bug = new TypeError('a bug');
      http.request.mockRejectedValue(bug);

      await expect(client.readSource(SOURCE)).rejects.toBe(bug);
    });
  });

  // An address may carry a token in its query, as may a redirect's target, and
  // the outbound errors quote both in their messages (#1101).
  describe('what a failed request leaves in the log (#1101)', () => {
    const ADDRESS = 'https://registry.example.test/index.json?token=secret';

    const refused = () => Object.assign(new Error('connect ECONNREFUSED 203.0.113.5:443'), { code: 'ECONNREFUSED' });

    const logged = () => warn.mock.calls.map(([line]) => String(line)).join('\n');

    it.each([
      [
        'a network failure',
        () => new OutboundNetworkError(ADDRESS, refused()),
        ['could not reach the registry', 'OutboundNetworkError', 'OUTBOUND_NETWORK_ERROR', 'ECONNREFUSED'],
      ],
      [
        'a timeout',
        () => new RequestTimeoutError(ADDRESS, 30_000),
        ['did not answer within the time limit', 'RequestTimeoutError', 'REQUEST_TIMEOUT'],
      ],
      [
        'a redirect the policy refuses',
        () =>
          new RedirectToDisallowedTargetError(
            ADDRESS,
            'https://10.0.0.5/index.json?signature=secret',
            new SsrfRejectionError('10.0.0.5', 'private-range'),
          ),
        ['RedirectToDisallowedTargetError', 'REDIRECT_DENIED', 'SSRF_REJECTION', 'private-range'],
      ],
    ])('names %s by its class and code, never its message', async (_, thrown, expected) => {
      http.request.mockRejectedValue(thrown());

      await client.readSource({ ...SOURCE, indexUrl: ADDRESS });

      expect(logged()).not.toContain('secret');
      for (const part of expected) {
        expect(logged()).toContain(part);
      }

      await expect(client.readAddress(ADDRESS)).rejects.toBeInstanceOf(PluginRegistryUnreachableError);
      expect(logged()).not.toContain('secret');
      expect(warn.mock.calls.at(-1)?.[0]).toContain(expected.at(-1));
    });
  });

  describe('readAddress (#1101)', () => {
    const ADDRESS = 'https://other.example.test/index.json?token=secret';

    const failureOf = () =>
      client.readAddress(ADDRESS).then(
        () => null,
        (err: unknown) => err,
      );

    it('answers the index, whatever slug it names, and records nothing', async () => {
      http.request.mockResolvedValue(answer({ ...index(), slug: 'someone-else' }));

      const read = await client.readAddress(ADDRESS);

      expect(read).toMatchObject({ slug: 'someone-else', name: 'Official' });
      expect(http.request).toHaveBeenCalledWith(ADDRESS, expect.objectContaining({ responseType: 'json' }));
      expect(db.pluginRegistrySource.update).not.toHaveBeenCalled();
    });

    it.each([
      ['unreachable', () => http.request.mockRejectedValue(new RequestTimeoutError(ADDRESS, 30_000))],
      ['not an index', () => http.request.mockResolvedValue(answer([]))],
      ['a newer format', () => http.request.mockResolvedValue(answer({ registrySchemaVersion: 2, plugins: [] }))],
    ])('refuses an address that is %s with no registry slug, and records nothing', async (_, serve) => {
      serve();

      const err = await failureOf();

      expect(err).toMatchObject({ registrySlug: null });
      expect((err as Error).message).not.toContain('null');
      expect(db.pluginRegistrySource.update).not.toHaveBeenCalled();
      // A token in the address stays out of the log.
      expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain('secret');
    });
  });
});
