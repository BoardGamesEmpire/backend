import type { DatabaseService, PluginArtifact } from '@bge/database';
import { PluginExecutionMode } from '@bge/database';
import type {
  PluginGrantAuthorityService,
  PluginInstallAssessment,
  PluginInstallerService,
  PluginUpdateAssessment,
  PluginUpdateService,
} from '@bge/plugin';
import {
  buildPluginModuleOptions,
  PluginDirectoryLayoutError,
  PluginDirectoryResolverService,
  PluginInstallAuthorityError,
  PluginInstallManifestError,
} from '@bge/plugin';
import type {
  DnsResolver,
  HttpDispatcherFactory,
  ResolvedAddress,
  SafeHttpPolicyService,
  SafeHttpPolicySnapshot,
} from '@bge/secure-http';
import {
  DnsResolutionError,
  IpPolicyService,
  NoopOutboundHttpObserver,
  RedirectToDisallowedTargetError,
  RequestTimeoutError,
  SecureHttpService,
  SsrfRejectionError,
} from '@bge/secure-http';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { PluginTarballEntry } from '@boardgamesempire/plugin-analysis';
import { buildPluginTarball } from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactDirectory } from '@boardgamesempire/plugin-contract';
import { PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Dispatcher } from 'undici';
import { MockAgent } from 'undici';
import type { AdvisoryCheckResult } from '../advisory/npm-advisory.client';
import type { PluginAdvisoryCheck } from '../advisory/plugin-advisory-check';
import {
  PluginArchiveRefusedError,
  PluginArtifactChecksumMismatchError,
  PluginArtifactDownloadFailedError,
  PluginArtifactLinkRefusedError,
  PluginArtifactNotFoundError,
  PluginArtifactTooLargeError,
} from '../artifacts.errors';
import type { PluginRegistryCatalog, ResolvedRegistryRelease } from '../registry/plugin-registry.catalog';
import {
  PluginRegistryEntryChecksumMismatchError,
  PluginRegistryEntryNotFoundError,
  PluginRegistryReleaseMismatchError,
} from '../registry/registry.errors';
import type { PluginArtifactStore, RecordReceivedArtifactInput } from '../store/plugin-artifact.store';
import { PLUGIN_ARTIFACT_TTL_MS } from '../store/plugin-artifact.store';
import { allocateIncoming } from '../workspace/incoming';
import type { PluginArtifactReceipt } from './plugin-artifact.receiver';
import {
  normalizeExpectedSha256,
  PLUGIN_ARTIFACT_DOWNLOAD_TIMEOUT_MS,
  PluginArtifactReceiver,
} from './plugin-artifact.receiver';

const ADMIN = 'admin-1';
const HOST = 'artifacts.example.test';
const BLOCKED_HOST = 'internal.example.test';
/** A hostname nobody registered: the fake resolver answers NXDOMAIN, as for a typo. */
const UNRESOLVABLE_HOST = 'typo.example.test';
const PATH = '/acme.demo-sink-1.2.0.tgz';
const LINK = `https://${HOST}${PATH}`;
const MANIFEST = { slug: 'acme.demo-sink', version: '1.2.0' };
const REGISTRY = 'bge-official';

const ENTRIES: PluginTarballEntry[] = [
  { name: 'package/manifest.json', content: JSON.stringify(MANIFEST) },
  {
    name: 'package/package.json',
    content: JSON.stringify({ name: 'acme.demo-sink', version: '1.2.0', main: 'index.js' }),
  },
  { name: 'package/index.js', content: 'module.exports = () => ({});\n' },
];

/** An archive that extracts under the rules, but whose manifest names no plugin slug. */
const NOT_A_SLUG: PluginTarballEntry[] = [
  { name: 'package/manifest.json', content: JSON.stringify({ slug: 'Not A Slug', version: '1.2.0' }) },
  { name: 'package/package.json', content: '{}' },
];

/** A public address the outbound HTTP policy allows, and a private one it refuses. */
const ADDRESSES: Readonly<Record<string, string>> = { [HOST]: '8.8.8.8', [BLOCKED_HOST]: '10.0.0.5' };

class FakeDnsResolver implements DnsResolver {
  async resolveAll(hostname: string): Promise<ResolvedAddress[]> {
    const address = ADDRESSES[hostname];
    if (address === undefined) {
      throw new DnsResolutionError(hostname, new Error('NXDOMAIN'));
    }

    return [{ address, family: 4 }];
  }
}

const POLICY: SafeHttpPolicySnapshot = {
  defaultTimeoutMs: 5_000,
  defaultMaxRedirects: 5,
  strictMode: true,
  allowedHosts: [],
  allowedCidrs: [],
  blockedHosts: [],
  blockedCidrs: [],
};

/**
 * The dispatcher factory is the service's one seam to undici, so every hop
 * goes through the MockAgent. Closing a hop's dispatcher must not close the
 * agent the next hop needs.
 */
const mockDispatchers = (agent: MockAgent): HttpDispatcherFactory =>
  ({
    build: (): Dispatcher =>
      new Proxy(agent, {
        get(target, prop) {
          if (prop === 'close' || prop === 'destroy') {
            return async () => undefined;
          }

          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
  }) as unknown as HttpDispatcherFactory;

const sha256Of = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** What the runtime's assess() reports, read from the directory it was handed, so two answers can be compared. */
const assessmentOf = async (directory: PluginArtifactDirectory): Promise<PluginInstallAssessment> =>
  ({
    validated: { manifest: JSON.parse(await readFile(directory.manifestPath, 'utf8')), warnings: [] },
    serverChecks: [],
    corePermissions: new Map(),
    criticalSlugsToReenter: [],
    analysis: { findings: [], scannedFileCount: 1, deepScannedFileCount: 0, truncated: false },
    forbiddenImportsToAccept: [],
    dataGatewayNameConflict: null,
  }) as unknown as PluginInstallAssessment;

/** The advisory columns a result is stored as. */
const advisoryColumns = (result: AdvisoryCheckResult, now: Date) => ({
  advisoryOutcome: result.outcome,
  advisoryCheckedAt: now,
  advisoryCompletedAt: result.outcome === 'Failed' ? null : now,
  advisoryFailure: result.outcome === 'Failed' ? result.failure : null,
  advisoryUpstreamStatus: result.outcome === 'Failed' ? result.upstreamStatus : null,
  advisoryFindings: result.outcome === 'Checked' ? [...result.findings] : null,
});

const artifactRow = (input: RecordReceivedArtifactInput, now: Date): PluginArtifact => ({
  sha256: input.sha256,
  slug: input.slug,
  version: input.version,
  compressedBytes: input.compressedBytes,
  url: input.url,
  registrySlug: input.registrySlug,
  receivedById: input.receivedById,
  receivedAt: now,
  expiresAt: new Date(now.getTime() + PLUGIN_ARTIFACT_TTL_MS),
  ...advisoryColumns(input.advisoryCheck, now),
});

/** The error a call rejects with; the test fails if the call resolves. */
const failure = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (err: unknown) => err,
  );

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

describe('normalizeExpectedSha256 (#1094)', () => {
  it('trims and lowercases an expected checksum (#1094)', () => {
    expect(normalizeExpectedSha256(`  ${'AB'.repeat(32)}\t\n`)).toBe('ab'.repeat(32));
  });

  it.each(['', 'not a checksum', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), `../${'a'.repeat(61)}`])(
    'refuses %j as not a checksum, with no actual checksum (#1094)',
    (raw) => {
      const err = (() => {
        try {
          normalizeExpectedSha256(raw);
        } catch (thrown) {
          return thrown;
        }

        throw new Error('expected a refusal');
      })();

      expect(err).toBeInstanceOf(PluginArtifactChecksumMismatchError);
      expect(err).toMatchObject({ expectedSha256: raw.trim().toLowerCase(), actualSha256: null });
      expect((err as Error).message).toContain('is not a SHA-256 checksum');
    },
  );
});

describe('PluginArtifactReceiver (#1094)', () => {
  let root: string;
  let mockAgent: MockAgent;
  let http: SecureHttpService;
  let store: {
    findLive: jest.Mock;
    recordAdvisoryCheck: jest.Mock;
    recordReceived: jest.Mock;
    refreshForInstall: jest.Mock;
    remove: jest.Mock;
  };
  let advisories: { run: jest.Mock };
  let installer: { assess: jest.Mock };
  let updates: { assess: jest.Mock };
  let resolver: PluginDirectoryResolverService;
  let authority: { isServerAdmin: jest.Mock };
  let catalog: { resolveRelease: jest.Mock };
  let db: MockDatabaseService;
  let receiver: PluginArtifactReceiver;
  let bytes: Buffer;
  let sha256: string;

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

    root = await mkdtemp(join(tmpdir(), 'bge-receive-'));
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();

    http = new SecureHttpService(
      { current: () => POLICY } as unknown as SafeHttpPolicyService,
      new IpPolicyService(new FakeDnsResolver()),
      mockDispatchers(mockAgent),
      new NoopOutboundHttpObserver(),
    );
    store = {
      recordReceived: jest.fn(async (input: RecordReceivedArtifactInput, now: Date) => artifactRow(input, now)),
      findLive: jest.fn(),
      recordAdvisoryCheck: jest.fn(),
      refreshForInstall: jest.fn(),
      remove: jest.fn(),
    };
    advisories = { run: jest.fn().mockResolvedValue({ outcome: 'NoLockfile' }) };
    installer = { assess: jest.fn(assessmentOf) };
    // No living plugin has the slug, as before a first install.
    updates = { assess: jest.fn().mockResolvedValue(null) };
    // The real resolver: the placed directory must be one it confirms.
    resolver = new PluginDirectoryResolverService(buildPluginModuleOptions({ pluginsRoot: root }));
    authority = { isServerAdmin: jest.fn().mockResolvedValue(true) };
    catalog = { resolveRelease: jest.fn() };
    db = createMockDatabaseService();
    db.plugin.findUnique.mockResolvedValue(null);
    // Placement runs in a transaction of its own, under the checksum's lock (#1180).
    db.$transaction.mockImplementation((cb) => cb(db));

    receiver = new PluginArtifactReceiver(
      http,
      store as unknown as PluginArtifactStore,
      installer as unknown as PluginInstallerService,
      updates as unknown as PluginUpdateService,
      resolver,
      authority as unknown as PluginGrantAuthorityService,
      catalog as unknown as PluginRegistryCatalog,
      advisories as unknown as PluginAdvisoryCheck,
      db as unknown as DatabaseService,
      buildPluginModuleOptions({ pluginsRoot: root }),
    );

    bytes = await buildPluginTarball(ENTRIES);
    sha256 = sha256Of(bytes);
    catalog.resolveRelease.mockResolvedValue(listed());
  });

  afterEach(async () => {
    await mockAgent.close();
    await rm(root, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  const origin = () => mockAgent.get(`https://${HOST}`);

  /** The release the registry lists for acme.demo-sink 1.2.0: the served bytes, on stable. */
  const listed = (
    overrides: Partial<Pick<ResolvedRegistryRelease, 'slug'>> & Partial<ResolvedRegistryRelease['release']> = {},
  ): ResolvedRegistryRelease => {
    const { slug = 'acme.demo-sink', ...release } = overrides;

    return {
      registrySlug: REGISTRY,
      slug,
      channel: 'stable',
      release: { version: '1.2.0', tarballUrl: LINK, sha256, ...release },
    };
  };

  const serve = (): void => {
    origin().intercept({ path: PATH, method: 'GET' }).reply(200, bytes);
  };

  const byLink = (overrides: Partial<Parameters<PluginArtifactReceiver['receiveByLink']>[0]> = {}) =>
    receiver.receiveByLink({ url: LINK, expectedSha256: sha256, actorId: ADMIN, ...overrides });

  /** Puts bytes where the upload storage writes them: `<root>/.incoming/<id>.tgz`. */
  const uploaded = async (content: Buffer = bytes) => {
    const { archivePath } = await allocateIncoming(root);
    await writeFile(archivePath, content);
    return { archivePath, sha256: sha256Of(content), bytes: content.length };
  };

  const fromRegistry = (overrides: Partial<Parameters<PluginArtifactReceiver['receiveFromRegistry']>[0]> = {}) =>
    receiver.receiveFromRegistry({
      registrySlug: REGISTRY,
      slug: 'acme.demo-sink',
      version: '1.2.0',
      actorId: ADMIN,
      ...overrides,
    });

  const byUpload = async (
    overrides: Partial<Parameters<PluginArtifactReceiver['receiveUpload']>[0]> = {},
  ): Promise<PluginArtifactReceipt> =>
    receiver.receiveUpload({ ...(await uploaded()), expectedSha256: sha256, actorId: ADMIN, ...overrides });

  /** What is left under `<root>/.incoming`; none at all when it was never created. */
  const incoming = (): Promise<string[]> => readdir(join(root, '.incoming')).catch(() => []);

  const placedAt = async (): Promise<string> => join(await realpath(root), 'acme.demo-sink', sha256);

  describe('receiveByLink', () => {
    it('downloads the artifact, places it at <root>/<slug>/<sha256>, assesses it and records the link (#1094)', async () => {
      serve();
      const download = jest.spyOn(http, 'download');

      const receipt = await byLink();

      const rootDir = await placedAt();
      expect(download).toHaveBeenCalledWith(LINK, {
        destination: expect.stringContaining(join(root, '.incoming')),
        maxBytes: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES,
        timeoutMs: 15 * 60 * 1000,
      });
      expect(receipt.directory).toEqual({
        slug: 'acme.demo-sink',
        sha256,
        rootDir,
        manifestPath: join(rootDir, 'manifest.json'),
        packageJsonPath: join(rootDir, 'package.json'),
      });
      expect(JSON.parse(await readFile(join(rootDir, 'manifest.json'), 'utf8'))).toEqual(MANIFEST);
      expect(installer.assess).toHaveBeenCalledWith(receipt.directory);
      expect(receipt.assessment).toEqual(await assessmentOf(receipt.directory));
      expect(store.recordReceived).toHaveBeenCalledWith(
        {
          sha256,
          slug: 'acme.demo-sink',
          version: '1.2.0',
          compressedBytes: bytes.length,
          url: LINK,
          registrySlug: null,
          receivedById: ADMIN,
          advisoryCheck: { outcome: 'NoLockfile' },
          advisoryStartedAt: expect.any(Date),
        },
        expect.any(Date),
      );
      expect(receipt.artifact).toBe(await store.recordReceived.mock.results[0]?.value);
      expect(receipt.installedPlugin).toEqual({
        state: 'none',
        version: null,
        executionModeOverride: null,
        registrySlug: null,
        registryChanged: false,
      });
      expect(await incoming()).toEqual([]);
    });

    it('allows the whole download 15 minutes (#1094)', () => {
      expect(PLUGIN_ARTIFACT_DOWNLOAD_TIMEOUT_MS).toBe(15 * 60 * 1000);
    });

    it('a checksum mismatch by link keeps nothing and writes no row (#1094)', async () => {
      serve();
      const expected = sha256Of(Buffer.from('another plugin artifact'));

      const err = await failure(byLink({ expectedSha256: expected }));

      expect(err).toBeInstanceOf(PluginArtifactChecksumMismatchError);
      expect(err).toMatchObject({ expectedSha256: expected, actualSha256: sha256 });
      expect(await incoming()).toEqual([]);
      expect(await exists(join(root, 'acme.demo-sink'))).toBe(false);
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('accepts an expected checksum in capitals with spaces around it (#1094)', async () => {
      serve();

      const receipt = await byLink({ expectedSha256: `  ${sha256.toUpperCase()}\t\n` });

      expect(receipt.directory.sha256).toBe(sha256);
      expect(store.recordReceived).toHaveBeenCalledWith(expect.objectContaining({ sha256 }), expect.any(Date));
    });

    it('refuses anyone but a server admin before reading a byte (#1094)', async () => {
      authority.isServerAdmin.mockResolvedValue(false);
      serve();

      // An expected value that is not a checksum would be refused too: the
      // authority refusal shows the actor is checked before any input is.
      const err = await failure(byLink({ actorId: 'member-1', expectedSha256: 'not a checksum' }));

      expect(err).toBeInstanceOf(PluginInstallAuthorityError);
      expect(authority.isServerAdmin).toHaveBeenCalledWith('member-1');
      expect(mockAgent.pendingInterceptors()).toHaveLength(1);
      expect(await exists(join(root, '.incoming'))).toBe(false);
      expect(installer.assess).not.toHaveBeenCalled();
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('a link to a blocked address is refused as blocked-by-policy (#1094)', async () => {
      // No interceptor answers for the blocked host. Had the policy let the
      // request through, it would fail as unreachable instead.
      const err = await failure(byLink({ url: `https://${BLOCKED_HOST}${PATH}` }));

      expect(err).toBeInstanceOf(PluginArtifactLinkRefusedError);
      expect(err).toMatchObject({ name: 'PluginArtifactLinkRefusedError', reason: 'blocked-by-policy' });
      expect(await incoming()).toEqual([]);
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('logs a failed download for the operator with the host and the cause, never the full link (#1094)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      origin()
        .intercept({ path: `${PATH}?token=s3cret` })
        .replyWithError(new Error('connect ECONNREFUSED'));

      const err = await failure(byLink({ url: `${LINK}?token=s3cret` }));

      expect(err).toBeInstanceOf(PluginArtifactDownloadFailedError);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(HOST));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('PluginArtifactDownloadFailedError'));
      // The cause's own code, so the line is not only the mapped error's name.
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('OUTBOUND_NETWORK_ERROR'));
      const logged = warn.mock.calls.map(([line]) => String(line)).join('\n');
      expect(logged).not.toContain('s3cret');
      expect(logged).not.toContain(PATH);
    });

    it('logs the reason behind an unresolvable host, so a DNS failure does not read as a policy block (#1094)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn');

      await failure(byLink({ url: `https://${UNRESOLVABLE_HOST}${PATH}?token=s3cret` }));

      expect(warn).toHaveBeenCalledWith(expect.stringContaining(UNRESOLVABLE_HOST));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('reason dns-failure'));
      expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain('s3cret');
    });

    it('logs a link that answers with an error status, with the host and the status (#1094)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      origin()
        .intercept({ path: `${PATH}?token=s3cret` })
        .reply(404, 'gone');

      await failure(byLink({ url: `${LINK}?token=s3cret` }));

      expect(warn).toHaveBeenCalledWith(expect.stringContaining(HOST));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP status 404'));
      expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain('s3cret');
    });

    it('logs a cause that is not an error by its kind only, since it may quote the link (#1094)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      const link = `${LINK}?token=s3cret`;
      jest
        .spyOn(http, 'download')
        .mockRejectedValue(Object.assign(new RequestTimeoutError(link, 1000), { cause: `aborted ${link}` }));

      const err = await failure(byLink({ url: link }));

      expect(err).toMatchObject({ reason: 'timeout' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('code REQUEST_TIMEOUT'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('caused by a non-error value'));
      expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain('s3cret');
    });

    // The link is recorded on the row, then as the installed plugin's
    // provenance, which GET /plugins serves: a secret in it would leak.
    it.each([`https://user:token@${HOST}${PATH}`, `https://token@${HOST}${PATH}`, `https://:secret@${HOST}${PATH}`])(
      'refuses a link that carries credentials, %s, before any request (#1094)',
      async (url) => {
        serve();

        const err = await failure(byLink({ url }));

        expect(err).toBeInstanceOf(PluginArtifactLinkRefusedError);
        expect(err).toMatchObject({ reason: 'invalid-link' });
        expect(mockAgent.pendingInterceptors()).toHaveLength(1);
        expect(await exists(join(root, '.incoming'))).toBe(false);
        expect(store.recordReceived).not.toHaveBeenCalled();
      },
    );

    it('refuses anyone but a server admin for authority before it looks at the link, credentials and all (#1094)', async () => {
      authority.isServerAdmin.mockResolvedValue(false);
      serve();

      const err = await failure(byLink({ actorId: 'member-1', url: `https://user:token@${HOST}${PATH}` }));

      expect(err).toBeInstanceOf(PluginInstallAuthorityError);
      expect(mockAgent.pendingInterceptors()).toHaveLength(1);
      expect(await exists(join(root, '.incoming'))).toBe(false);
    });

    it('records the posted link, not the address a redirect led to (#1094)', async () => {
      origin()
        .intercept({ path: PATH })
        .reply(302, '', { headers: { location: `https://${HOST}/cdn${PATH}?signature=abc` } });
      origin()
        .intercept({ path: `/cdn${PATH}?signature=abc` })
        .reply(200, bytes);

      await byLink();

      mockAgent.assertNoPendingInterceptors();
      expect(store.recordReceived).toHaveBeenCalledWith(expect.objectContaining({ url: LINK }), expect.any(Date));
    });

    it('downloads from the whole link but records it without its query or fragment, where a token sits (#1094)', async () => {
      origin()
        .intercept({ path: `${PATH}?X-Amz-Signature=s3cret&token=s3cret` })
        .reply(200, bytes);

      const receipt = await byLink({ url: `${LINK}?X-Amz-Signature=s3cret&token=s3cret#also-s3cret` });

      mockAgent.assertNoPendingInterceptors();
      expect(store.recordReceived).toHaveBeenCalledWith(expect.objectContaining({ url: LINK }), expect.any(Date));
      expect(JSON.stringify(receipt.artifact)).not.toContain('s3cret');
    });

    it('a manifest whose slug is not a plugin slug keeps nothing, by link (#1094)', async () => {
      const content = await buildPluginTarball(NOT_A_SLUG);
      origin().intercept({ path: PATH }).reply(200, content);

      const err = await failure(byLink({ expectedSha256: sha256Of(content) }));

      expect(err).toBeInstanceOf(PluginArchiveRefusedError);
      expect(err).toMatchObject({ rule: 'manifest-slug' });
      expect(await readdir(root)).toEqual(['.incoming']);
      expect(await incoming()).toEqual([]);
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    describe('a download that fails keeps nothing and says why (#1094)', () => {
      it.each<[string, () => string, new (...args: never[]) => Error, Record<string, unknown>]>([
        ['a link that is not a URL', () => 'not a link', PluginArtifactLinkRefusedError, { reason: 'invalid-link' }],
        [
          'a link that is not http or https',
          () => `ftp://${HOST}${PATH}`,
          PluginArtifactLinkRefusedError,
          { reason: 'invalid-link' },
        ],
        [
          'a redirect to a blocked address',
          () => {
            origin()
              .intercept({ path: PATH })
              .reply(302, '', { headers: { location: `https://${BLOCKED_HOST}${PATH}` } });
            return LINK;
          },
          PluginArtifactLinkRefusedError,
          { reason: 'redirect-blocked' },
        ],
        [
          'a redirect from https to http, whatever the policy allows (#1331)',
          () => {
            origin()
              .intercept({ path: PATH })
              .reply(302, '', { headers: { location: `http://${HOST}${PATH}` } });
            return LINK;
          },
          PluginArtifactLinkRefusedError,
          { reason: 'redirect-insecure' },
        ],
        [
          'a link that redirects past the limit',
          () => {
            origin()
              .intercept({ path: PATH })
              .reply(302, '', { headers: { location: LINK } })
              .persist();
            return LINK;
          },
          PluginArtifactLinkRefusedError,
          { reason: 'too-many-redirects' },
        ],
        [
          'a link whose host does not resolve, which no policy refused',
          () => `https://${UNRESOLVABLE_HOST}${PATH}`,
          PluginArtifactDownloadFailedError,
          { reason: 'unreachable', upstreamStatus: null, cause: expect.any(SsrfRejectionError) },
        ],
        [
          'a redirect to a host that does not resolve',
          () => {
            origin()
              .intercept({ path: PATH })
              .reply(302, '', { headers: { location: `https://${UNRESOLVABLE_HOST}${PATH}` } });
            return LINK;
          },
          PluginArtifactDownloadFailedError,
          { reason: 'unreachable', upstreamStatus: null, cause: expect.any(RedirectToDisallowedTargetError) },
        ],
        [
          'a link that answers 404',
          () => {
            origin().intercept({ path: PATH }).reply(404, 'gone');
            return LINK;
          },
          PluginArtifactDownloadFailedError,
          { reason: 'upstream-status', upstreamStatus: 404 },
        ],
        [
          'a link the server cannot reach',
          () => {
            origin().intercept({ path: PATH }).replyWithError(new Error('connect ECONNREFUSED'));
            return LINK;
          },
          PluginArtifactDownloadFailedError,
          { reason: 'unreachable', upstreamStatus: null },
        ],
        [
          'a body that declares more than 100 MiB',
          () => {
            origin()
              .intercept({ path: PATH })
              .reply(200, bytes, { headers: { 'content-length': String(PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES + 1) } });
            return LINK;
          },
          PluginArtifactTooLargeError,
          { limitBytes: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES },
        ],
      ])('%s (#1094)', async (_label, arrange, type, fields) => {
        const err = await failure(byLink({ url: arrange() }));

        expect(err).toBeInstanceOf(type);
        expect(err).toMatchObject({ name: type.name, ...fields });
        expect(await incoming()).toEqual([]);
        expect(store.recordReceived).not.toHaveBeenCalled();
      });

      it('a download that runs out of time (#1094)', async () => {
        // The limit is 15 minutes, so the timeout itself is the service's to
        // test; here it is the answer the service gives.
        jest
          .spyOn(http, 'download')
          .mockRejectedValue(new RequestTimeoutError(LINK, PLUGIN_ARTIFACT_DOWNLOAD_TIMEOUT_MS));

        const err = await failure(byLink());

        expect(err).toBeInstanceOf(PluginArtifactDownloadFailedError);
        expect(err).toMatchObject({ reason: 'timeout', upstreamStatus: null });
        expect(await incoming()).toEqual([]);
      });

      it('a file-system failure on the destination propagates as it is (#1094)', async () => {
        const diskFull = Object.assign(new Error('ENOSPC: no space left on device, write'), {
          code: 'ENOSPC',
          syscall: 'write',
        });
        jest.spyOn(http, 'download').mockRejectedValue(diskFull);

        await expect(byLink()).rejects.toBe(diskFull);
        expect(await incoming()).toEqual([]);
      });
    });
  });

  describe('receiveUpload', () => {
    it('places an uploaded artifact, records no link, and removes the upload (#1094)', async () => {
      const upload = await uploaded();

      const receipt = await receiver.receiveUpload({ ...upload, expectedSha256: sha256, actorId: ADMIN });

      expect(receipt.directory.rootDir).toBe(await placedAt());
      expect(store.recordReceived).toHaveBeenCalledWith(
        {
          sha256,
          slug: 'acme.demo-sink',
          version: '1.2.0',
          compressedBytes: bytes.length,
          url: null,
          registrySlug: null,
          receivedById: ADMIN,
          advisoryCheck: { outcome: 'NoLockfile' },
          advisoryStartedAt: expect.any(Date),
        },
        expect.any(Date),
      );
      expect(await exists(upload.archivePath)).toBe(false);
      expect(await incoming()).toEqual([]);
    });

    it('a checksum mismatch by upload keeps nothing and writes no row (#1094)', async () => {
      const expected = sha256Of(Buffer.from('another plugin artifact'));

      const err = await failure(byUpload({ expectedSha256: expected }));

      expect(err).toBeInstanceOf(PluginArtifactChecksumMismatchError);
      expect(err).toMatchObject({ expectedSha256: expected, actualSha256: sha256 });
      expect(await incoming()).toEqual([]);
      expect(await exists(join(root, 'acme.demo-sink'))).toBe(false);
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('refuses an upload by anyone but a server admin before reading a byte, and removes the upload (#1094)', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      // Neither the bad checksum nor the size is reached.
      const err = await failure(
        byUpload({
          actorId: 'member-1',
          expectedSha256: 'not a checksum',
          bytes: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES + 1,
        }),
      );

      expect(err).toBeInstanceOf(PluginInstallAuthorityError);
      expect(await incoming()).toEqual([]);
      expect(installer.assess).not.toHaveBeenCalled();
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('logs an upload it cannot remove afterwards, and still answers with the receipt (#1094)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn');
      const upload = await uploaded();
      const fsPromises = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises');
      const realRm = fsPromises.rm;
      jest.spyOn(fsPromises, 'rm').mockImplementation(async (path, options) => {
        if (path === upload.archivePath) {
          throw new Error('EBUSY: resource busy or locked');
        }

        return realRm(path, options);
      });

      const receipt = await receiver.receiveUpload({ ...upload, expectedSha256: sha256, actorId: ADMIN });

      expect(receipt.artifact.sha256).toBe(sha256);
      expect(store.recordReceived).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('the sweep will remove them: EBUSY'));
    });

    it('refuses an upload over 100 MiB with PluginArtifactTooLargeError (#1094)', async () => {
      const err = await failure(byUpload({ bytes: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES + 1 }));

      expect(err).toBeInstanceOf(PluginArtifactTooLargeError);
      expect(err).toMatchObject({ limitBytes: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES });
      expect(await incoming()).toEqual([]);
      expect(await exists(join(root, 'acme.demo-sink'))).toBe(false);
    });

    it('accepts an upload of exactly 100 MiB (#1094)', async () => {
      // The size is the upload storage's count, which the receiver checks;
      // the file here is small.
      await byUpload({ bytes: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES });

      expect(store.recordReceived).toHaveBeenCalledWith(
        expect.objectContaining({ compressedBytes: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES }),
        expect.any(Date),
      );
    });

    it('two identical uploads at once both answer with the same assessment (#1094)', async () => {
      const uploads = [await uploaded(), await uploaded()];

      const receipts = await Promise.all(
        uploads.map((upload) => receiver.receiveUpload({ ...upload, expectedSha256: sha256, actorId: ADMIN })),
      );

      expect(receipts[1]?.assessment).toEqual(receipts[0]?.assessment);
      expect(receipts[1]?.directory).toEqual(receipts[0]?.directory);
      expect(await readdir(join(root, 'acme.demo-sink'))).toEqual([sha256]);
      expect(await incoming()).toEqual([]);
      expect(store.recordReceived).toHaveBeenCalledTimes(2);
    });

    it('a re-post of an artifact already present leaves nothing in .incoming (#1180)', async () => {
      await receiver.receiveUpload({ ...(await uploaded()), expectedSha256: sha256, actorId: ADMIN });
      await receiver.receiveUpload({ ...(await uploaded()), expectedSha256: sha256, actorId: ADMIN });

      expect(await readdir(join(root, 'acme.demo-sink'))).toEqual([sha256]);
      expect(await incoming()).toEqual([]);
      // Each placement took the lock.
      expect(db.$executeRaw).toHaveBeenCalledTimes(2);
    });

    it('an archive the rules refuse keeps nothing and writes no row (#1094)', async () => {
      const hostile = await buildPluginTarball([...ENTRIES, { name: 'package/../escape.js', content: 'x' }]);

      const err = await failure(
        receiver.receiveUpload({ ...(await uploaded(hostile)), expectedSha256: sha256Of(hostile), actorId: ADMIN }),
      );

      expect(err).toBeInstanceOf(PluginArchiveRefusedError);
      expect(await incoming()).toEqual([]);
      expect(await exists(join(root, 'acme.demo-sink'))).toBe(false);
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('a manifest whose slug is not a plugin slug keeps nothing, by upload (#1094)', async () => {
      const content = await buildPluginTarball(NOT_A_SLUG);

      const err = await failure(
        receiver.receiveUpload({ ...(await uploaded(content)), expectedSha256: sha256Of(content), actorId: ADMIN }),
      );

      expect(err).toBeInstanceOf(PluginArchiveRefusedError);
      expect(err).toMatchObject({ rule: 'manifest-slug' });
      expect(await readdir(root)).toEqual(['.incoming']);
      expect(await incoming()).toEqual([]);
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    describe('an archive path outside the incoming directory', () => {
      // The upload storage writes only `<root>/.incoming/<id>.tgz`; any other
      // path is a caller's bug, and its file is not the receiver's to touch.
      it.each<[string, () => Promise<string>]>([
        ['beside it', async () => join(root, 'elsewhere.tgz')],
        [
          'reached with ..',
          async () => {
            // The file system walks `.incoming/..` literally, so it must exist.
            await mkdir(join(root, '.incoming'), { recursive: true });
            return `${root}/.incoming/../elsewhere.tgz`;
          },
        ],
        [
          'below it',
          async () => {
            await mkdir(join(root, '.incoming', 'nested'), { recursive: true });
            return join(root, '.incoming', 'nested', 'elsewhere.tgz');
          },
        ],
      ])('is refused %s, and neither read nor removed (#1094)', async (_label, place) => {
        const archivePath = await place();
        await writeFile(archivePath, bytes);

        const err = await failure(
          receiver.receiveUpload({ archivePath, sha256, bytes: bytes.length, expectedSha256: sha256, actorId: ADMIN }),
        );

        expect(err).toBeInstanceOf(Error);
        expect((err as Error).constructor).toBe(Error);
        expect(await readFile(archivePath)).toEqual(bytes);
        expect((await incoming()).filter((entry) => entry !== 'nested')).toEqual([]);
        expect(await exists(join(root, 'acme.demo-sink'))).toBe(false);
        expect(installer.assess).not.toHaveBeenCalled();
        expect(store.recordReceived).not.toHaveBeenCalled();
      });

      it('is left alone for anyone but a server admin too, who is refused for authority first (#1094)', async () => {
        authority.isServerAdmin.mockResolvedValue(false);
        const archivePath = join(root, 'elsewhere.tgz');
        await writeFile(archivePath, bytes);

        const err = await failure(
          receiver.receiveUpload({
            archivePath,
            sha256,
            bytes: bytes.length,
            expectedSha256: sha256,
            actorId: 'member-1',
          }),
        );

        expect(err).toBeInstanceOf(PluginInstallAuthorityError);
        expect(await readFile(archivePath)).toEqual(bytes);
      });
    });
  });

  // The third source on the artifact step (#1097): the server looks the entry
  // up itself and receives its release as a link, so what it records as the
  // registry is one it consulted.
  describe('receiveFromRegistry (#1097)', () => {
    // One version can be on two channels with different files (#1101).
    it('looks the release up on the channel the server admin named (#1101)', async () => {
      serve();

      await fromRegistry({ channel: 'beta' });

      expect(catalog.resolveRelease).toHaveBeenCalledWith(REGISTRY, 'acme.demo-sink', '1.2.0', 'beta');
    });

    it('records the registry an artifact was received from (#1097)', async () => {
      serve();

      const receipt = await fromRegistry();

      expect(catalog.resolveRelease).toHaveBeenCalledWith(REGISTRY, 'acme.demo-sink', '1.2.0', undefined);
      expect(receipt.directory.rootDir).toBe(await placedAt());
      expect(store.recordReceived).toHaveBeenCalledWith(
        {
          sha256,
          slug: 'acme.demo-sink',
          version: '1.2.0',
          compressedBytes: bytes.length,
          url: LINK,
          registrySlug: REGISTRY,
          receivedById: ADMIN,
          advisoryCheck: { outcome: 'NoLockfile' },
          advisoryStartedAt: expect.any(Date),
        },
        expect.any(Date),
      );
      expect(await incoming()).toEqual([]);
    });

    it("downloads the entry's link under a link's caps and records it without its query (#1097)", async () => {
      origin()
        .intercept({ path: `${PATH}?token=s3cret` })
        .reply(200, bytes);
      catalog.resolveRelease.mockResolvedValue(listed({ tarballUrl: `${LINK}?token=s3cret` }));
      const download = jest.spyOn(http, 'download');

      await fromRegistry();

      expect(download).toHaveBeenCalledWith(`${LINK}?token=s3cret`, {
        destination: expect.stringContaining(join(root, '.incoming')),
        maxBytes: PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES,
        timeoutMs: PLUGIN_ARTIFACT_DOWNLOAD_TIMEOUT_MS,
      });
      expect(store.recordReceived).toHaveBeenCalledWith(expect.objectContaining({ url: LINK }), expect.any(Date));
    });

    it("downloads with the entry's checksum as the expected one (#1097)", async () => {
      serve();
      const entrySha256 = sha256Of(Buffer.from('another plugin artifact'));
      catalog.resolveRelease.mockResolvedValue(listed({ sha256: entrySha256 }));

      const err = await failure(fromRegistry());

      expect(err).toBeInstanceOf(PluginArtifactChecksumMismatchError);
      expect(err).toMatchObject({ expectedSha256: entrySha256, actualSha256: sha256, source: 'registry-entry' });
      expect(await exists(join(root, 'acme.demo-sink'))).toBe(false);
      expect(await incoming()).toEqual([]);
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it("accepts a sent checksum that matches the entry's, in capitals with spaces around it (#1097)", async () => {
      serve();

      const receipt = await fromRegistry({ expectedSha256: `  ${sha256.toUpperCase()}\t` });

      expect(receipt.directory.sha256).toBe(sha256);
      expect(store.recordReceived).toHaveBeenCalledWith(
        expect.objectContaining({ sha256, registrySlug: REGISTRY }),
        expect.any(Date),
      );
    });

    // Nothing was downloaded, so this is not the artifact checksum mismatch,
    // whose copy says the registry's file is wrong and whose `actualSha256`
    // names the bytes' checksum (#1097).
    it("refuses a sent checksum that differs from the entry's before downloading (#1097)", async () => {
      serve();
      const download = jest.spyOn(http, 'download');
      const sent = sha256Of(Buffer.from('another plugin artifact'));

      const err = await failure(fromRegistry({ expectedSha256: sent }));

      expect(err).toBeInstanceOf(PluginRegistryEntryChecksumMismatchError);
      expect(err).toMatchObject({
        registrySlug: REGISTRY,
        slug: 'acme.demo-sink',
        version: '1.2.0',
        sentSha256: sent,
        listedSha256: sha256,
      });
      expect(download).not.toHaveBeenCalled();
      expect(mockAgent.pendingInterceptors()).toHaveLength(1);
      expect(await exists(join(root, '.incoming'))).toBe(false);
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    // A malformed value is the server admin's own to fix, so it never reaches
    // the registry: no index is read for it (#1097).
    it('refuses a sent value that is not a checksum before the registry is contacted or anything downloaded (#1097)', async () => {
      const download = jest.spyOn(http, 'download');

      const err = await failure(fromRegistry({ expectedSha256: 'not a checksum' }));

      expect(err).toBeInstanceOf(PluginArtifactChecksumMismatchError);
      expect(err).toMatchObject({ expectedSha256: 'not a checksum', actualSha256: null, source: 'given' });
      expect(catalog.resolveRelease).not.toHaveBeenCalled();
      expect(download).not.toHaveBeenCalled();
    });

    it("refuses an artifact whose slug differs from the entry's and writes no row (#1097)", async () => {
      serve();
      catalog.resolveRelease.mockResolvedValue(listed({ slug: 'other-sink' }));

      const err = await failure(fromRegistry({ slug: 'other-sink' }));

      expect(err).toBeInstanceOf(PluginRegistryReleaseMismatchError);
      expect(err).toMatchObject({
        registrySlug: REGISTRY,
        field: 'slug',
        listed: 'other-sink',
        actual: 'acme.demo-sink',
      });
      // Refused before placement: nothing under either slug, and the scratch files are gone.
      expect(await readdir(root)).toEqual(['.incoming']);
      expect(await incoming()).toEqual([]);
      expect(installer.assess).not.toHaveBeenCalled();
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it("refuses an artifact whose version differs from the entry's and writes no row (#1097)", async () => {
      serve();
      catalog.resolveRelease.mockResolvedValue(listed({ version: '1.3.0' }));

      const err = await failure(fromRegistry({ version: '1.3.0' }));

      expect(err).toBeInstanceOf(PluginRegistryReleaseMismatchError);
      expect(err).toMatchObject({ registrySlug: REGISTRY, field: 'version', listed: '1.3.0', actual: '1.2.0' });
      // Refused before placement, like a slug: a server with no plugin row never
      // sweeps a placed directory, so a refused release must leave none (#1097).
      expect(await readdir(root)).toEqual(['.incoming']);
      expect(await incoming()).toEqual([]);
      expect(installer.assess).not.toHaveBeenCalled();
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    // A manifest with no string version is not the registry's mismatch: it goes
    // on to the assessment, which refuses it with the manifest's own copy, as a
    // link or an upload would be (#1097).
    it('leaves a manifest with no version to the assessment rather than calling it a version mismatch (#1097)', async () => {
      const versionless = await buildPluginTarball([
        { name: 'package/manifest.json', content: JSON.stringify({ slug: 'acme.demo-sink' }) },
        { name: 'package/package.json', content: '{}' },
      ]);
      origin().intercept({ path: PATH, method: 'GET' }).reply(200, versionless);
      catalog.resolveRelease.mockResolvedValue(listed({ sha256: sha256Of(versionless) }));
      installer.assess.mockRejectedValueOnce(new Error('manifest has no version'));

      const err = await failure(fromRegistry());

      expect(err).not.toBeInstanceOf(PluginRegistryReleaseMismatchError);
      expect(installer.assess).toHaveBeenCalled();
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('refuses anyone but a server admin before the registry is consulted (#1097)', async () => {
      authority.isServerAdmin.mockResolvedValue(false);
      serve();

      const err = await failure(fromRegistry({ actorId: 'member-1', expectedSha256: 'not a checksum' }));

      expect(err).toBeInstanceOf(PluginInstallAuthorityError);
      expect(catalog.resolveRelease).not.toHaveBeenCalled();
      expect(mockAgent.pendingInterceptors()).toHaveLength(1);
      expect(await exists(join(root, '.incoming'))).toBe(false);
    });

    it('an entry the registry no longer lists downloads nothing (#1097)', async () => {
      const gone = new PluginRegistryEntryNotFoundError(REGISTRY, 'acme.demo-sink');
      catalog.resolveRelease.mockRejectedValue(gone);
      const download = jest.spyOn(http, 'download');

      await expect(fromRegistry()).rejects.toBe(gone);

      expect(download).not.toHaveBeenCalled();
      expect(await exists(join(root, '.incoming'))).toBe(false);
    });

    it("refuses an entry's link that carries credentials before any request (#1097)", async () => {
      serve();
      catalog.resolveRelease.mockResolvedValue(listed({ tarballUrl: `https://user:token@${HOST}${PATH}` }));

      const err = await failure(fromRegistry());

      expect(err).toBeInstanceOf(PluginArtifactLinkRefusedError);
      expect(err).toMatchObject({ reason: 'invalid-link' });
      expect(mockAgent.pendingInterceptors()).toHaveLength(1);
      expect(await exists(join(root, '.incoming'))).toBe(false);
    });

    // The source picks the copy a server admin reads: a link they typed is
    // theirs to correct, and the registry entry's is not (#1864).
    describe.each([
      ['a posted link', 'given', (url: string) => byLink({ url })],
      [
        "a registry entry's link",
        'registry-entry',
        (url: string) => {
          catalog.resolveRelease.mockResolvedValue(listed({ tarballUrl: url }));
          return fromRegistry();
        },
      ],
    ] as const)('%s that delivers nothing fails with the source %s (#1864)', (_label, source, receive) => {
      it.each<[string, () => string, new (...args: never[]) => Error, string]>([
        [
          'it carries credentials',
          () => `https://user:token@${HOST}${PATH}`,
          PluginArtifactLinkRefusedError,
          'invalid-link',
        ],
        [
          'the outbound HTTP policy refuses it',
          () => `https://${BLOCKED_HOST}${PATH}`,
          PluginArtifactLinkRefusedError,
          'blocked-by-policy',
        ],
        [
          'it answers 404',
          () => {
            origin().intercept({ path: PATH }).reply(404, 'gone');
            return LINK;
          },
          PluginArtifactDownloadFailedError,
          'upstream-status',
        ],
        [
          'it runs out of time',
          () => {
            jest
              .spyOn(http, 'download')
              .mockRejectedValue(new RequestTimeoutError(LINK, PLUGIN_ARTIFACT_DOWNLOAD_TIMEOUT_MS));
            return LINK;
          },
          PluginArtifactDownloadFailedError,
          'timeout',
        ],
      ])('when %s (#1864)', async (_when, arrange, type, reason) => {
        const err = await failure(receive(arrange()));

        expect(err).toBeInstanceOf(type);
        expect(err).toMatchObject({ reason, source });
      });
    });

    it('a link or an upload still records no registry (#1097)', async () => {
      serve();

      await byLink();
      await byUpload();

      expect(store.recordReceived).toHaveBeenCalledTimes(2);
      for (const [input] of store.recordReceived.mock.calls) {
        expect(input).toMatchObject({ registrySlug: null });
      }

      expect(catalog.resolveRelease).not.toHaveBeenCalled();
    });
  });

  describe('after placement', () => {
    it('a manifest that fails validation leaves its placed directory for the sweep and no row (#1094)', async () => {
      installer.assess.mockRejectedValue(
        new PluginInstallManifestError('acme.demo-sink', 'manifest validation failed'),
      );

      const err = await failure(byUpload());

      expect(err).toBeInstanceOf(PluginInstallManifestError);
      expect(await exists(join(await placedAt(), 'manifest.json'))).toBe(true);
      expect(store.recordReceived).not.toHaveBeenCalled();
      expect(await incoming()).toEqual([]);
    });

    it('a directory the resolver refuses is left for the sweep, unassessed and with no row (#1094)', async () => {
      const refusal = new PluginDirectoryLayoutError('acme.demo-sink', 'refused for the test');
      jest.spyOn(resolver, 'confirm').mockRejectedValue(refusal);

      await expect(byUpload()).rejects.toBe(refusal);

      expect(await exists(join(await placedAt(), 'manifest.json'))).toBe(true);
      expect(installer.assess).not.toHaveBeenCalled();
      expect(store.recordReceived).not.toHaveBeenCalled();
    });
  });

  describe('read', () => {
    it('reads a received artifact back, neither refreshing nor removing its row (#1094)', async () => {
      const received = await byUpload();
      store.findLive.mockResolvedValue(received.artifact);
      installer.assess.mockClear();

      const receipt = await receiver.read(sha256, ADMIN);

      expect(store.findLive).toHaveBeenCalledWith(sha256, expect.any(Date));
      expect(installer.assess).toHaveBeenCalledWith(received.directory);
      expect(receipt).toEqual(received);
      expect(store.refreshForInstall).not.toHaveBeenCalled();
      expect(store.remove).not.toHaveBeenCalled();
    });

    it('takes the checksum in either case, as the post does (#1094)', async () => {
      const received = await byUpload();
      store.findLive.mockResolvedValue(received.artifact);

      const receipt = await receiver.read(` ${sha256.toUpperCase()}\t`, ADMIN);

      expect(store.findLive).toHaveBeenCalledWith(sha256, expect.any(Date));
      expect(receipt).toEqual(received);
    });

    it('checks authority before it reads anything (#1094)', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      const err = await failure(receiver.read('not a checksum', 'member-1'));

      expect(err).toBeInstanceOf(PluginInstallAuthorityError);
      expect(store.findLive).not.toHaveBeenCalled();
    });

    it.each(['not a checksum', `../../${'a'.repeat(58)}`, 'a'.repeat(63)])(
      'a value that is not a checksum, %j, answers not found without a query (#1094)',
      async (value) => {
        const err = await failure(receiver.read(value, ADMIN));

        expect(err).toBeInstanceOf(PluginArtifactNotFoundError);
        expect(err).toMatchObject({ sha256: value });
        expect(store.findLive).not.toHaveBeenCalled();
      },
    );

    it('an artifact with no live row answers not found (#1094)', async () => {
      store.findLive.mockResolvedValue(null);

      const err = await failure(receiver.read(sha256, ADMIN));

      expect(err).toBeInstanceOf(PluginArtifactNotFoundError);
      expect(err).toMatchObject({ sha256 });
      expect(installer.assess).not.toHaveBeenCalled();
    });

    it('a directory the resolver cannot read for another reason propagates as it is (#1094)', async () => {
      const received = await byUpload();
      store.findLive.mockResolvedValue(received.artifact);
      installer.assess.mockClear();
      const denied = new Error('EACCES: permission denied');
      jest.spyOn(resolver, 'resolve').mockRejectedValue(denied);

      await expect(receiver.read(sha256, ADMIN)).rejects.toBe(denied);
      expect(installer.assess).not.toHaveBeenCalled();
    });

    it('an artifact whose directory is gone answers not found and keeps its row (#1094)', async () => {
      const now = new Date();
      store.findLive.mockResolvedValue(
        artifactRow(
          {
            sha256: sha256 as RecordReceivedArtifactInput['sha256'],
            slug: 'acme.demo-sink',
            version: '1.2.0',
            compressedBytes: bytes.length,
            url: LINK,
            registrySlug: null,
            receivedById: ADMIN,
            advisoryCheck: { outcome: 'NoLockfile' },
            advisoryStartedAt: now,
          },
          now,
        ),
      );

      const err = await failure(receiver.read(sha256, ADMIN));

      expect(err).toBeInstanceOf(PluginArtifactNotFoundError);
      expect(installer.assess).not.toHaveBeenCalled();
      expect(store.remove).not.toHaveBeenCalled();
    });
  });

  describe('the installed plugin a receipt reports', () => {
    // The override a living plugin keeps through an update decides what the
    // update will run; a reinstall clears an uninstalled row's (#197).
    it.each<
      [
        string,
        {
          executionModeOverride: PluginExecutionMode | null;
          registrySlug?: string | null;
          uninstalledAt: Date | null;
          version: string;
        } | null,
        PluginArtifactReceipt['installedPlugin'],
      ]
    >([
      [
        'none, with no plugin row',
        null,
        { state: 'none', version: null, executionModeOverride: null, registrySlug: null, registryChanged: false },
      ],
      [
        'installed, while the row is live',
        {
          version: '1.1.0',
          uninstalledAt: null,
          executionModeOverride: PluginExecutionMode.InProcess,
          registrySlug: null,
        },
        {
          state: 'installed',
          version: '1.1.0',
          executionModeOverride: PluginExecutionMode.InProcess,
          registrySlug: null,
          registryChanged: false,
        },
      ],
      [
        'uninstalled, once the row is marked so',
        {
          version: '1.0.0',
          uninstalledAt: new Date('2026-11-01T00:00:00.000Z'),
          executionModeOverride: PluginExecutionMode.SeparateProcess,
          registrySlug: null,
        },
        {
          state: 'uninstalled',
          version: '1.0.0',
          executionModeOverride: null,
          registrySlug: null,
          registryChanged: false,
        },
      ],
    ])('%s (#1094, #197)', async (_label, row, expected) => {
      db.plugin.findUnique.mockResolvedValue(row as never);

      const receipt = await byUpload();

      expect(receipt.installedPlugin).toEqual(expected);
      expect(db.plugin.findUnique).toHaveBeenCalledWith({
        where: { slug: 'acme.demo-sink' },
        select: { version: true, uninstalledAt: true, executionModeOverride: true, registrySlug: true },
      });
    });

    // Two registries can list one slug, so one could offer an update to a
    // plugin installed from the other (#1101). The artifact's registry is the
    // stored row's: a post by link keeps the registry the row had.
    it.each([
      ['another registry', 'a', 'b', null, { registrySlug: 'a', registryChanged: true }],
      ['the same registry', 'a', 'a', null, { registrySlug: 'a', registryChanged: false }],
      ['a plugin installed from no registry', null, 'b', null, { registrySlug: null, registryChanged: false }],
      ['an artifact from no registry', 'a', null, null, { registrySlug: 'a', registryChanged: true }],
      // An uninstalled plugin's kept settings go to whatever is reinstalled
      // under its slug, so its registry still counts (#1102).
      [
        'an uninstalled plugin, from another registry',
        'a',
        'b',
        new Date(0),
        { registrySlug: 'a', registryChanged: true },
      ],
      [
        'an uninstalled plugin, from the same registry',
        'a',
        'a',
        new Date(0),
        { registrySlug: 'a', registryChanged: false },
      ],
      ['an uninstalled plugin, from no registry', 'a', null, new Date(0), { registrySlug: 'a', registryChanged: true }],
    ])('compares the registries for %s (#1101)', async (_, installed, stored, uninstalledAt, expected) => {
      db.plugin.findUnique.mockResolvedValue({
        version: '1.1.0',
        uninstalledAt,
        executionModeOverride: null,
        registrySlug: installed,
      } as never);
      store.recordReceived.mockImplementation(async (input: RecordReceivedArtifactInput, now: Date) => ({
        ...artifactRow(input, now),
        registrySlug: stored,
      }));

      const receipt = await byUpload();

      expect(receipt.installedPlugin).toMatchObject(expected);
    });

    it('compares the registries again when the artifact is read back (#1101)', async () => {
      db.plugin.findUnique.mockResolvedValue({
        version: '1.1.0',
        uninstalledAt: null,
        executionModeOverride: null,
        registrySlug: 'a',
      } as never);
      store.recordReceived.mockImplementation(async (input: RecordReceivedArtifactInput, now: Date) => ({
        ...artifactRow(input, now),
        registrySlug: 'b',
      }));
      const received = await byUpload();
      store.findLive.mockResolvedValue(received.artifact);

      const receipt = await receiver.read(sha256, ADMIN);

      expect(receipt.installedPlugin).toMatchObject({ registrySlug: 'a', registryChanged: true });
    });

    it('is read before the row is written, so a failure to read it leaves no row (#1094)', async () => {
      const lost = new Error('connection lost');
      db.plugin.findUnique.mockRejectedValue(lost);

      await expect(byUpload()).rejects.toBe(lost);

      expect(store.recordReceived).not.toHaveBeenCalled();
    });
  });

  describe('a DataGateway name the install would find taken (#1083)', () => {
    const conflicted = async (directory: PluginArtifactDirectory): Promise<PluginInstallAssessment> => ({
      ...(await assessmentOf(directory)),
      dataGatewayNameConflict: 'Demo Gateway',
    });

    it('the artifact step reports it ahead of the install, and still records the artifact (#1083)', async () => {
      installer.assess.mockImplementation(conflicted);

      const receipt = await byUpload();

      expect(receipt.assessment.dataGatewayNameConflict).toBe('Demo Gateway');
      expect(store.recordReceived).toHaveBeenCalled();
    });

    it('reading the artifact back reports it too (#1083)', async () => {
      const received = await byUpload();
      store.findLive.mockResolvedValue(received.artifact);
      installer.assess.mockImplementation(conflicted);

      const receipt = await receiver.read(sha256, ADMIN);

      expect(receipt.assessment.dataGatewayNameConflict).toBe('Demo Gateway');
    });
  });

  describe('what an update over the living plugin would do (#1096)', () => {
    const update = {
      activeVersion: '1.1.0',
      refusal: null,
      changes: null,
    } as unknown as PluginUpdateAssessment;

    it("a receipt for a living plugin's slug carries the update assessment (#1096)", async () => {
      updates.assess.mockResolvedValue(update);

      const receipt = await byUpload();

      expect(updates.assess).toHaveBeenCalledWith(receipt.directory);
      expect(receipt.update).toBe(update);
      // Read before the row is written, so a failure to read it leaves no row.
      expect(store.recordReceived.mock.invocationCallOrder[0]).toBeGreaterThan(
        updates.assess.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
      expect(updates.assess.mock.invocationCallOrder[0]).toBeGreaterThan(
        installer.assess.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
    });

    it('a receipt for a slug nobody installed carries none', async () => {
      const receipt = await byUpload();

      expect(receipt.update).toBeNull();
    });

    it('a failure to assess the update leaves no row (#1096)', async () => {
      const lost = new Error('connection lost');
      updates.assess.mockRejectedValue(lost);

      await expect(byUpload()).rejects.toBe(lost);

      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('reading an artifact back assesses the update again', async () => {
      const received = await byUpload();
      store.findLive.mockResolvedValue(received.artifact);
      updates.assess.mockClear();
      updates.assess.mockResolvedValue(update);

      const receipt = await receiver.read(sha256, ADMIN);

      expect(updates.assess).toHaveBeenCalledWith(received.directory);
      expect(receipt.update).toBe(update);
    });
  });

  describe('the advisory check (#1095)', () => {
    const finding = {
      advisoryUrl: 'https://github.com/advisories/GHSA-x',
      packageName: 'lodash',
      severity: 'high' as const,
      title: 'T',
      version: '4.17.15',
    };
    const timedOut: AdvisoryCheckResult = { outcome: 'Failed', failure: 'Timeout', upstreamStatus: null };
    const checked: AdvisoryCheckResult = { outcome: 'Checked', findings: [finding] };

    /** A received artifact whose check failed, ready to be checked again. */
    const waiting = async (): Promise<PluginArtifactReceipt> => {
      advisories.run.mockResolvedValueOnce(timedOut);
      const received = await byUpload();
      store.findLive.mockResolvedValue(received.artifact);
      advisories.run.mockClear();
      return received;
    };

    const STARTED = new Date('2026-12-21T12:00:00.000Z');
    const ANSWERED = new Date('2026-12-21T12:00:30.000Z');

    /** Only the clock is faked: the archive and the files are real, and need real timers. */
    const fakeClock = (): void => {
      jest.useFakeTimers({
        doNotFake: [
          'clearImmediate',
          'clearInterval',
          'clearTimeout',
          'hrtime',
          'nextTick',
          'performance',
          'queueMicrotask',
          'setImmediate',
          'setInterval',
          'setTimeout',
        ],
        now: STARTED,
      });
    };

    /** A check that takes 30 seconds by the clock. */
    const slowly = (result: AdvisoryCheckResult) => async (): Promise<AdvisoryCheckResult> => {
      jest.setSystemTime(ANSWERED);

      return result;
    };

    afterEach(() => {
      jest.useRealTimers();
    });

    it('checks the placed directory and records the result with the artifact (#1095)', async () => {
      fakeClock();
      advisories.run.mockImplementation(slowly(checked));

      const receipt = await byUpload();

      expect(advisories.run).toHaveBeenCalledWith(receipt.directory);
      const [input, now] = store.recordReceived.mock.calls[0] as [RecordReceivedArtifactInput, Date];
      expect(input.advisoryCheck).toEqual(checked);
      // When the check began, not when it answered: a result written in between is newer.
      expect(input.advisoryStartedAt).toEqual(STARTED);
      expect(now).toEqual(ANSWERED);
      expect(receipt.advisoryCheck).toEqual({
        checkedAt: now,
        failure: null,
        findings: [finding],
        outcome: 'Checked',
        upstreamStatus: null,
      });
    });

    it('checks advisories last, so a refused artifact contacts nobody (#1095)', async () => {
      const refusal = new Error('the assessment refused it');
      installer.assess.mockRejectedValueOnce(refusal);
      await expect(byUpload()).rejects.toBe(refusal);

      updates.assess.mockRejectedValueOnce(refusal);
      await expect(byUpload()).rejects.toBe(refusal);

      db.plugin.findUnique.mockRejectedValueOnce(refusal);
      await expect(byUpload()).rejects.toBe(refusal);

      await expect(byUpload({ expectedSha256: 'f'.repeat(64) })).rejects.toBeInstanceOf(
        PluginArtifactChecksumMismatchError,
      );

      expect(advisories.run).not.toHaveBeenCalled();
      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('a failed check still answers, and is stored (#1095)', async () => {
      advisories.run.mockResolvedValue(timedOut);

      const receipt = await byUpload();

      expect(store.recordReceived).toHaveBeenCalledWith(
        expect.objectContaining({ advisoryCheck: timedOut }),
        expect.any(Date),
      );
      expect(receipt.advisoryCheck).toMatchObject({ outcome: 'Failed', failure: 'Timeout', findings: null });
    });

    it('reading back does not ask npm (#1095)', async () => {
      const received = await waiting();

      const receipt = await receiver.read(sha256, ADMIN);

      expect(advisories.run).not.toHaveBeenCalled();
      expect(receipt.advisoryCheck).toEqual(received.advisoryCheck);
    });

    it('running the check again replaces the result (#1095)', async () => {
      const received = await waiting();
      fakeClock();
      advisories.run.mockImplementation(slowly(checked));
      store.recordAdvisoryCheck.mockImplementation(
        async (_sha256: string, result: AdvisoryCheckResult, _startedAt: Date, now: Date) => ({
          ...received.artifact,
          ...advisoryColumns(result, now),
        }),
      );

      const receipt = await receiver.recheckAdvisories(` ${sha256.toUpperCase()}`, ADMIN);

      expect(advisories.run).toHaveBeenCalledWith(received.directory);
      expect(store.recordAdvisoryCheck).toHaveBeenCalledWith(sha256, checked, STARTED, ANSWERED);
      expect(receipt).toMatchObject({
        directory: received.directory,
        installedPlugin: received.installedPlugin,
        advisoryCheck: { outcome: 'Checked', findings: [finding] },
      });
    });

    it.each(['not a checksum', 'b'.repeat(64)])(
      'running it on %j, which names no live artifact, is not found and asks nobody (#1095)',
      async (value) => {
        store.findLive.mockResolvedValue(null);

        await expect(receiver.recheckAdvisories(value, ADMIN)).rejects.toBeInstanceOf(PluginArtifactNotFoundError);

        expect(advisories.run).not.toHaveBeenCalled();
        expect(store.recordAdvisoryCheck).not.toHaveBeenCalled();
      },
    );

    it('an artifact installed or expired while the check ran is not found, and nothing is created (#1095)', async () => {
      await waiting();
      store.recordReceived.mockClear();
      store.recordAdvisoryCheck.mockResolvedValue(null);

      await expect(receiver.recheckAdvisories(sha256, ADMIN)).rejects.toBeInstanceOf(PluginArtifactNotFoundError);

      expect(store.recordReceived).not.toHaveBeenCalled();
    });

    it('only a server admin can run the check again (#1095)', async () => {
      authority.isServerAdmin.mockResolvedValue(false);

      await expect(receiver.recheckAdvisories(sha256, 'member-1')).rejects.toBeInstanceOf(PluginInstallAuthorityError);

      expect(store.findLive).not.toHaveBeenCalled();
      expect(advisories.run).not.toHaveBeenCalled();
    });
  });
});
