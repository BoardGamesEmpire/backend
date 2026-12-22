import {
  InvalidObjectKeyError,
  PutCleanupError,
  StorageMisconfiguredError,
  StorageUnavailableError,
} from '@boardgamesempire/storage-contract';
import { runStorageDriverContract } from '@boardgamesempire/storage-contract-testing';
import type { ConfigService } from '@nestjs/config';
import { Buffer } from 'node:buffer';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { LocalDiskDriver } from './local-disk.driver.js';
import { MediaUrlSigner } from './media-url-signer.js';
import type { MediaConfig } from './media.config.js';
import type { SigningKeyService } from './signing-key.service.js';

function makeConfig(root: string): ConfigService {
  const media: MediaConfig = {
    driver: 'localdisk',
    localDiskRoot: root,
    signedUrlTtlSeconds: 300,
    baseUrl: 'https://bge.test',
    streamPath: '/media-stream',
    // Off keeps these general-behavior/contract tests identical to pre-mount-check
    // behavior; the mount-check strategies have dedicated coverage in the faults spec.
    mountCheck: 'off',
    sentinelFile: '.bge-storage-sentinel',
    probeTimeoutMs: 5000,
    probeTimeoutFatalThreshold: 3,
  };
  return { getOrThrow: jest.fn().mockReturnValue(media) } as unknown as ConfigService;
}

const signer = new MediaUrlSigner({ getSecret: jest.fn().mockResolvedValue('secret') } as unknown as SigningKeyService);

describe('LocalDiskDriver', () => {
  // Behavioral contract: a fresh temp root per test.
  runStorageDriverContract(async () => {
    const root = await mkdtemp(join(tmpdir(), 'bge-localdisk-'));
    return {
      driver: new LocalDiskDriver(makeConfig(root), signer),
      teardown: () => rm(root, { recursive: true, force: true }),
    };
  });

  describe('LocalDisk specifics', () => {
    let root: string;
    let driver: LocalDiskDriver;

    beforeEach(async () => {
      root = await mkdtemp(join(tmpdir(), 'bge-localdisk-'));
      driver = new LocalDiskDriver(makeConfig(root), signer);
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it('refuses to sign a non-canonical key', async () => {
      await expect(driver.signedUrl('a/../escape.txt', 'get', { ttlSeconds: 300 })).rejects.toBeInstanceOf(
        InvalidObjectKeyError,
      );
    });

    it.each([Infinity, NaN, 0, -5])('refuses to sign with a non-positive/non-finite ttl %p', async (ttl) => {
      await driver.put('media/a.png', Buffer.from('x'), { contentType: 'image/png' });
      await expect(driver.signedUrl('media/a.png', 'get', { ttlSeconds: ttl })).rejects.toBeInstanceOf(RangeError);
    });

    it('accepts a dot-dot-prefixed segment that is not a traversal', async () => {
      const stored = await driver.put('..thumbnails/cat.jpg', Buffer.from('x'), { contentType: 'image/jpeg' });
      expect(stored.key).toBe('..thumbnails/cat.jpg');
      await expect(driver.head('..thumbnails/cat.jpg')).resolves.toMatchObject({ key: '..thumbnails/cat.jpg' });
    });

    it.each(['a/..', '..', 'a/../b', 'a//b', 'a\\b'])('rejects a non-canonical list prefix %p', async (prefix) => {
      await expect(driver.list(prefix)).rejects.toBeInstanceOf(InvalidObjectKeyError);
    });

    it('accepts an empty prefix (list all) and a trailing-slash prefix', async () => {
      await driver.put('media/a.png', Buffer.from('x'), { contentType: 'image/png' });
      await expect(driver.list('')).resolves.toMatchObject({ objects: expect.any(Array) });
      await expect(driver.list('media/')).resolves.toMatchObject({ objects: expect.any(Array) });
    });

    it('mints a signed GET URL the signer accepts, with no owner/mime in the query', async () => {
      await driver.put('media/a.png', Buffer.from('x'), { contentType: 'image/png' });
      const signed = await driver.signedUrl('media/a.png', 'get', {
        ttlSeconds: 300,
        contentType: 'image/png',
        bindings: { ownerId: 'u1' },
      });

      expect(signed.url).toContain('https://bge.test/media-stream?');
      const url = new URL(signed.url);
      expect(url.searchParams.get('slug')).toBe('localdisk');
      expect(url.searchParams.get('op')).toBe('get');
      expect(url.searchParams.get('ct')).toBeNull();
      expect(url.searchParams.get('ownerId')).toBeNull();

      const exp = Number(url.searchParams.get('exp'));
      await expect(
        signer.verify(
          {
            slug: 'localdisk',
            key: 'media/a.png',
            op: 'get',
            expiresAt: exp,
            contentType: 'image/png',
            bindings: { ownerId: 'u1' },
          },
          url.searchParams.get('sig') ?? '',
        ),
      ).resolves.toBeUndefined();
    });

    it('rejects path-traversal keys', async () => {
      await expect(driver.put('../escape.txt', Buffer.from('x'), { contentType: 'text/plain' })).rejects.toBeInstanceOf(
        InvalidObjectKeyError,
      );
    });

    it('persists content type via the sidecar', async () => {
      await driver.put('media/b.json', Buffer.from('{}'), { contentType: 'application/json' });
      const head = await driver.head('media/b.json');
      expect(head.contentType).toBe('application/json');
      expect(head.checksum).toMatch(/^[0-9a-f]{64}$/);
    });

    // The sidecar is a file on disk, outside the process, so a hand-edited or
    // half-restored one is parsed rather than trusted; a bad one is a storage
    // fault that names the file to fix, not a stray TypeError (#1322).
    it.each([
      ['fails the schema', '{"contentType":1}'],
      ['is not JSON', '{not json'],
    ])('reports a malformed sidecar as unavailable, naming the file (#1322): sidecar %s', async (_case, sidecar) => {
      await driver.put('media/c.png', Buffer.from('x'), { contentType: 'image/png' });
      await writeFile(join(root, 'media/c.png.meta.json'), sidecar, 'utf8');

      const error = await driver.head('media/c.png').then(
        () => undefined,
        (rejection: unknown) => rejection,
      );

      expect(error).toBeInstanceOf(StorageUnavailableError);
      expect((error as StorageUnavailableError).retryable).toBe(false);
      expect((error as StorageUnavailableError).message).toContain('media/c.png.meta.json');
    });

    it.each(['../escape.txt', 'a/../escape.txt', 'a/./b.txt', 'a//b.txt', 'a\\..\\b.txt', '/abs.txt', ''])(
      'rejects non-canonical or traversal key %p',
      async (key) => {
        await expect(driver.put(key, Buffer.from('x'), { contentType: 'text/plain' })).rejects.toBeInstanceOf(
          InvalidObjectKeyError,
        );
      },
    );

    // Uploads in progress are staged in `.uploads` under the same root (#62).
    // No key may reach that folder: an object stored there could be taken for
    // a staged file and swept, and a staged file must never be served,
    // listed or deleted as an object.
    // `.UPLOADS/x` names the staging folder on a case-insensitive filesystem
    // (macOS, Windows, a bind mount from either), so case doesn't matter.
    it.each(['.uploads', '.uploads/x', '.uploads/a/b', '.UPLOADS/x', '.Uploads/x'])(
      'refuses the staging folder as a key (#62): %p',
      async (key) => {
        await expect(driver.put(key, Buffer.from('x'), { contentType: 'text/plain' })).rejects.toBeInstanceOf(
          InvalidObjectKeyError,
        );
        await expect(driver.head(key)).rejects.toBeInstanceOf(InvalidObjectKeyError);
        await expect(driver.delete(key)).rejects.toBeInstanceOf(InvalidObjectKeyError);
        await expect(driver.signedUrl(key, 'get', { ttlSeconds: 300 })).rejects.toBeInstanceOf(InvalidObjectKeyError);
      },
    );

    it.each(['.uploads', '.uploads/', '.uploads/a', '.UPLOADS/x', '.Uploads/'])(
      'refuses a list prefix inside the staging folder (#62): %p',
      async (prefix) => {
        await expect(driver.list(prefix)).rejects.toBeInstanceOf(InvalidObjectKeyError);
      },
    );

    it('keeps a key that only starts like the staging folder (#62)', async () => {
      await expect(driver.put('.uploadsx/a', Buffer.from('x'), { contentType: 'text/plain' })).resolves.toMatchObject({
        key: '.uploadsx/a',
      });
      await expect(
        driver.put('media/.uploads/a', Buffer.from('x'), { contentType: 'text/plain' }),
      ).resolves.toMatchObject({ key: 'media/.uploads/a' });
    });

    it('never lists a staged file as an object (#62)', async () => {
      await driver.put('media/a.png', Buffer.from('x'), { contentType: 'image/png' });
      await mkdir(join(root, '.uploads'), { recursive: true });
      await writeFile(join(root, '.uploads', 'staged'), 'partial');

      const everything = await driver.list('');
      const dotted = await driver.list('.u');

      expect(everything.objects.map((object) => object.key)).toEqual(['media/a.png']);
      expect(dotted.objects).toEqual([]);
    });

    // On a real filesystem: the folder turns read-only after the file opened,
    // so the write's failure can't be cleaned up (#62). Root ignores modes.
    (process.getuid?.() === 0 ? it.skip : it)(
      'says that bytes may remain when a failed put could not remove them (#62)',
      async () => {
        const folder = join(root, 'media');
        async function* failing() {
          yield Buffer.from('partial');
          while ((await readFile(join(folder, 'a.png'), 'utf8').catch(() => '')) !== 'partial') {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }

          await chmod(folder, 0o500);
          throw new Error('source failed');
        }

        try {
          const error = await driver
            .put('media/a.png', Readable.from(failing()), { contentType: 'image/png' })
            .catch((e: unknown) => e);

          expect(error).toBeInstanceOf(PutCleanupError);
          expect(error).toMatchObject({ key: 'media/a.png', cause: { message: 'source failed' } });
        } finally {
          await chmod(folder, 0o700);
        }
      },
    );

    it('refuses to construct when the configured root does not exist', () => {
      const missing = join(tmpdir(), `bge-localdisk-missing-${Date.now()}`);
      expect(() => new LocalDiskDriver(makeConfig(missing), signer)).toThrow(StorageMisconfiguredError);
    });

    it('refuses to construct when the configured root is not a directory', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'bge-localdisk-'));
      const filePath = join(dir, 'not-a-dir');
      await writeFile(filePath, 'x');
      expect(() => new LocalDiskDriver(makeConfig(filePath), signer)).toThrow(StorageMisconfiguredError);
      await rm(dir, { recursive: true, force: true });
    });
  });
});
