import { PluginArchiveRefusedError, PluginArtifactTooLargeError } from '@bge/plugin-artifacts';
import { Logger } from '@nestjs/common';
import multer from 'multer';
import { createHash } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { PluginArtifactUploadedFile } from './plugin-artifact-upload.storage';
import {
  isUploadStorageFailure,
  markUploadStorageFailure,
  PluginArtifactUploadStorage,
} from './plugin-artifact-upload.storage';

// The real write stream, behind a mock a test can swap for one that fails.
jest.mock('node:fs', () => {
  const actual = jest.requireActual('node:fs');
  return { ...actual, createWriteStream: jest.fn(actual.createWriteStream) };
});

const actualFs = jest.requireActual<typeof import('node:fs')>('node:fs');

const GZIP_HEAD = Buffer.from([0x1f, 0x8b, 0x08, 0x00]);

const diskFull = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });

/** The next file is written through these calls in place of the real ones. */
const writeThrough = (calls: Record<string, unknown>) => {
  const { close, open, write } = actualFs;
  jest
    .mocked(createWriteStream)
    .mockImplementationOnce((path) =>
      actualFs.createWriteStream(path, { fs: { close, open, write, ...calls } as never }),
    );
};

const until = async (met: () => boolean) => {
  const deadline = Date.now() + 2000;
  while (!met()) {
    if (Date.now() > deadline) {
      throw new Error('waited too long');
    }

    await new Promise((r) => setTimeout(r, 1));
  }
};

const handle = (storage: PluginArtifactUploadStorage, stream: Readable, mimetype = 'application/gzip') =>
  new Promise<PluginArtifactUploadedFile>((done, fail) => {
    const file = { fieldname: 'file', originalname: 'a.tgz', mimetype, stream } as Express.Multer.File;
    let calls = 0;
    storage._handleFile({} as never, file, (error, info) => {
      calls += 1;
      if (calls > 1) {
        fail(new Error('the callback ran twice'));
        return;
      }

      if (error) {
        fail(error);
      } else {
        done(info as PluginArtifactUploadedFile);
      }
    });
  });

describe('PluginArtifactUploadStorage (#1094)', () => {
  let root: string;
  const incoming = () => join(root, '.incoming');
  const leftovers = () => (existsSync(incoming()) ? readdirSync(incoming()) : []);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bge-upload-'));
  });
  afterEach(() => {
    jest.mocked(createWriteStream).mockReset().mockImplementation(actualFs.createWriteStream);
    rmSync(root, { recursive: true, force: true });
  });

  it('streams to the plugins volume and reports the checksum (#1094)', async () => {
    const body = Buffer.concat([GZIP_HEAD, Buffer.from('the rest of the artifact')]);
    const storage = new PluginArtifactUploadStorage(root);

    const info = await handle(storage, Readable.from([body.subarray(0, 7), body.subarray(7)]));

    expect(resolve(info.path, '..')).toBe(resolve(root, '.incoming'));
    expect(info.path.endsWith('.tgz')).toBe(true);
    expect(info.size).toBe(body.length);
    expect(info.sha256).toBe(createHash('sha256').update(body).digest('hex'));
    expect(readFileSync(info.path).equals(body)).toBe(true);
  });

  it('accepts a file of exactly the limit and refuses one a byte over (#1094)', async () => {
    const storage = new PluginArtifactUploadStorage(root, 1024);
    const atLimit = Buffer.concat([GZIP_HEAD, Buffer.alloc(1024 - GZIP_HEAD.length)]);

    const info = await handle(storage, Readable.from([atLimit]));
    expect(info.size).toBe(1024);

    await expect(handle(storage, Readable.from([Buffer.concat([atLimit, Buffer.from([0])])]))).rejects.toThrow(
      PluginArtifactTooLargeError,
    );
  });

  it('refuses a file over a 1 KiB limit with PluginArtifactTooLargeError and removes it (#1094)', async () => {
    const storage = new PluginArtifactUploadStorage(root, 1024);
    const chunks = [GZIP_HEAD, Buffer.alloc(600), Buffer.alloc(600)];

    const error = await handle(storage, Readable.from(chunks)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PluginArtifactTooLargeError);
    expect((error as PluginArtifactTooLargeError).limitBytes).toBe(1024);
    expect(leftovers()).toEqual([]);
  });

  it('refuses bytes that are not gzip whatever the declared type (#1094)', async () => {
    const storage = new PluginArtifactUploadStorage(root);

    const error = await handle(storage, Readable.from([Buffer.from('PK\x03\x04rest')]), 'application/gzip').catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(PluginArchiveRefusedError);
    expect((error as PluginArchiveRefusedError).rule).toBe('not-gzip');
    expect(leftovers()).toEqual([]);
  });

  it('waits for the second byte when the first chunk holds one (#1094)', async () => {
    const storage = new PluginArtifactUploadStorage(root);

    const info = await handle(storage, Readable.from([Buffer.from([0x1f]), Buffer.from([0x8b, 0x08])]));

    expect(info.size).toBe(3);
  });

  it('refuses a file shorter than two bytes, and an empty one (#1094)', async () => {
    const storage = new PluginArtifactUploadStorage(root);

    await expect(handle(storage, Readable.from([Buffer.from([0x1f])]))).rejects.toMatchObject({ rule: 'not-gzip' });
    await expect(handle(storage, Readable.from([]))).rejects.toMatchObject({ rule: 'not-gzip' });
    expect(leftovers()).toEqual([]);
  });

  it('removes the partial file when the client goes away mid-upload (#1094)', async () => {
    const storage = new PluginArtifactUploadStorage(root);
    const source = new PassThrough();
    const pending = handle(storage, source);
    source.write(Buffer.concat([GZIP_HEAD, Buffer.alloc(100)]));
    // The partial file exists only once the storage is reading the source.
    await until(() => leftovers().length > 0);

    source.destroy(new Error('aborted'));

    await expect(pending).rejects.toThrow('aborted');
    expect(leftovers()).toEqual([]);
  });

  it('removes the partial file when the stream closes before it ends (#1094)', async () => {
    const storage = new PluginArtifactUploadStorage(root);
    const source = new PassThrough();
    const pending = handle(storage, source);
    source.write(Buffer.concat([GZIP_HEAD, Buffer.alloc(100)]));
    // The partial file exists only once the storage is reading the source.
    await until(() => leftovers().length > 0);

    source.destroy();

    await expect(pending).rejects.toThrow();
    expect(leftovers()).toEqual([]);
  });

  it('writes under a plugins root that is itself a symlink, keeping the root as configured (#1094)', async () => {
    const real = mkdtempSync(join(tmpdir(), 'bge-upload-real-'));
    const link = join(root, 'link');
    symlinkSync(real, link);
    const storage = new PluginArtifactUploadStorage(link);

    try {
      const info = await handle(storage, Readable.from([GZIP_HEAD]));

      expect(resolve(info.path, '..')).toBe(resolve(link, '.incoming'));
      expect(existsSync(join(real, '.incoming', info.path.split('/').pop() as string))).toBe(true);
    } finally {
      rmSync(real, { recursive: true, force: true });
    }
  });

  it('removes the file on _removeFile, and a missing file is fine (#1094)', async () => {
    const storage = new PluginArtifactUploadStorage(root);
    const info = await handle(storage, Readable.from([GZIP_HEAD]));
    const remove = () =>
      new Promise<void>((done, fail) =>
        storage._removeFile({} as never, info, (error) => (error ? fail(error) : done())),
      );

    await remove();
    expect(existsSync(info.path)).toBe(false);
    await expect(remove()).resolves.toBeUndefined();
  });

  it('logs a path _removeFile cannot remove, and hands multer the error (#1174)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const storage = new PluginArtifactUploadStorage(root);
    // rm refuses a directory without `recursive`, even as root.
    const directory = join(root, 'not-a-file');
    mkdirSync(join(directory, 'child'), { recursive: true });

    const error = await new Promise<unknown>((done) =>
      storage._removeFile({} as never, { path: directory } as Express.Multer.File, done),
    );

    expect(error).toMatchObject({ code: 'ERR_FS_EISDIR' });
    expect(existsSync(directory)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(directory));
    warn.mockRestore();
  });

  describe("telling its own failures from the source's (#1174)", () => {
    const failureOf = (source: Readable, limitBytes?: number) =>
      handle(new PluginArtifactUploadStorage(root, limitBytes), source).then(
        () => {
          throw new Error('the upload was stored');
        },
        (error: unknown) => error,
      );

    /** A source that has sent some of its file and stays open. */
    const openSource = (sent = Buffer.concat([GZIP_HEAD, Buffer.alloc(100)])) => {
      const source = new PassThrough();
      source.write(sent);
      return source;
    };

    it.each<[string, () => Promise<unknown>, object]>([
      ['a file that is not gzip', () => failureOf(openSource(Buffer.from('PK\x03\x04rest'))), { rule: 'not-gzip' }],
      ['a file too short to be gzip', () => failureOf(Readable.from([Buffer.from([0x1f])])), { rule: 'not-gzip' }],
      [
        'a file over the limit',
        () => failureOf(openSource(Buffer.concat([GZIP_HEAD, Buffer.alloc(1024)])), 1024),
        { limitBytes: 1024 },
      ],
      [
        'no place to write',
        () => {
          writeFileSync(incoming(), 'not a directory');
          return failureOf(Readable.from([GZIP_HEAD]));
        },
        { code: 'EEXIST' },
      ],
      [
        'a write stream that cannot open',
        () => {
          const missing = join(root, 'missing', 'a.tgz');
          jest.mocked(createWriteStream).mockImplementationOnce(() => actualFs.createWriteStream(missing));
          return failureOf(openSource());
        },
        { code: 'ENOENT' },
      ],
      [
        'a disk that fills while the file is still arriving',
        async () => {
          writeThrough({
            write: (...args: unknown[]) => setImmediate(args.at(-1) as (error: Error) => void, diskFull()),
          });
          const source = openSource();
          const failure = await failureOf(source);
          expect(source.readableEnded).toBe(false);
          return failure;
        },
        { code: 'ENOSPC' },
      ],
      [
        'a write stream that fails after the whole file has arrived',
        async () => {
          writeThrough({
            close: (fd: number, closed: (error: Error) => void) => actualFs.close(fd, () => closed(diskFull())),
          });
          const source = Readable.from([GZIP_HEAD]);
          const failure = await failureOf(source);
          expect(source.readableEnded).toBe(true);
          return failure;
        },
        { code: 'ENOSPC' },
      ],
      [
        'a partial file it cannot remove',
        async () => {
          // rm refuses a directory without `recursive`, even as root.
          jest.mocked(createWriteStream).mockImplementationOnce((path) => {
            mkdirSync(path as string);
            return actualFs.createWriteStream(join(root, 'elsewhere.tgz'));
          });
          const source = openSource();
          const pending = failureOf(source);
          await until(() => existsSync(join(root, 'elsewhere.tgz')));
          source.destroy(new Error('Unexpected end of form'));
          return pending;
        },
        { code: 'ERR_FS_EISDIR' },
      ],
    ])('marks its own failure: %s (#1174)', async (_name, fail, expected) => {
      const error = await fail();

      expect(error).toMatchObject(expected);
      expect(isUploadStorageFailure(error)).toBe(true);
    });

    it.each<[string, (source: PassThrough) => void, object]>([
      [
        'it fails',
        (source) => source.destroy(new Error('Unexpected end of form')),
        { message: 'Unexpected end of form' },
      ],
      ['it closes without an error', (source) => source.destroy(), { code: 'ERR_STREAM_PREMATURE_CLOSE' }],
    ])("does not mark the source's failure: %s mid-file (#1174)", async (_name, stop, expected) => {
      const source = openSource();
      const pending = failureOf(source);
      await until(() => leftovers().length > 0);

      stop(source);

      const error = await pending;
      expect(error).toMatchObject(expected);
      expect(isUploadStorageFailure(error)).toBe(false);
      expect(leftovers()).toEqual([]);
    });

    it("does not mark the source's failure: it failed before the storage could read it (#1174)", async () => {
      const source = openSource();
      source.on('error', () => undefined);
      const pending = failureOf(source);

      source.destroy(new Error('Unexpected end of form'));

      const error = await pending;
      expect(error).toMatchObject({ message: 'Unexpected end of form' });
      expect(isUploadStorageFailure(error)).toBe(false);
      expect(leftovers()).toEqual([]);
    });

    // A file stream of multer's own parser, whose end the parser decides.
    it.each<[string, (request: PassThrough) => void, string]>([
      ['the form is cut off', (request) => request.end(), 'Unexpected end of form'],
      ['the request closes', (request) => request.destroy(), 'Request closed'],
      ['the request fails', (request) => request.destroy(new Error('aborted')), 'aborted'],
    ])("does not mark the source's failure under multer: %s mid-file (#1174)", async (_name, stop, message) => {
      const storage = new PluginArtifactUploadStorage(root);
      const handleFile = storage._handleFile.bind(storage);
      const request = Object.assign(new PassThrough(), {
        headers: { 'content-type': 'multipart/form-data; boundary=BGE', 'transfer-encoding': 'chunked' },
      });
      const reported = new Promise<unknown>((report) => {
        jest.spyOn(storage, '_handleFile').mockImplementation((req, file, callback) =>
          handleFile(req, file, (error, info) => {
            callback(error, info);
            report(error);
          }),
        );
      });
      const answered = new Promise<unknown>((answer) =>
        multer({ storage }).single('file')(request as never, {} as never, answer),
      );
      request.write('--BGE\r\nContent-Disposition: form-data; name="file"; filename="a.tgz"\r\n\r\n');
      request.write(Buffer.concat([GZIP_HEAD, Buffer.alloc(100)]));
      await until(() => leftovers().length > 0);

      stop(request);

      const errors = await Promise.all([reported, answered]);
      expect(errors).toMatchObject([{ message }, { message }]);
      expect(errors.map((error) => isUploadStorageFailure(error))).toEqual([false, false]);
      expect(leftovers()).toEqual([]);
    });

    it('leaves a marked error as it was, and takes what is not an error (#1174)', () => {
      const error = diskFull();

      expect(markUploadStorageFailure(error)).toBe(error);
      expect(Object.keys(error)).toEqual(['code']);
      expect(isUploadStorageFailure(error)).toBe(true);
      expect(isUploadStorageFailure(diskFull())).toBe(false);
      for (const value of [undefined, null, 'ENOSPC', 28]) {
        expect(markUploadStorageFailure(value)).toBe(value);
        expect(isUploadStorageFailure(value)).toBe(false);
      }
    });
  });
});
