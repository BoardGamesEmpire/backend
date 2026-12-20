import type { MediaUpload } from '@bge/database';
import { MediaUploadProtocol } from '@bge/database';
import { CodedHttpException } from '@bge/i18n';
import { ConflictException, Logger } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { OpenUploadParams } from './media-upload.service';
import type { MediaUploadStorageDeps } from './media-upload.storage';
import { isUploadStorageFailure, MediaUploadStorage } from './media-upload.storage';

type Outcome = { error?: unknown; info?: unknown };

describe('MediaUploadStorage (#1251)', () => {
  let dir: string;
  let deps: jest.Mocked<MediaUploadStorageDeps>;
  let opened: OpenUploadParams[];

  const fileOf = (stream: Readable, mimetype = 'image/png') =>
    ({ fieldname: 'file', originalname: 'cat.png', encoding: '7bit', mimetype, stream }) as Express.Multer.File;

  const handle = (storage: MediaUploadStorage, file: Express.Multer.File) =>
    new Promise<Outcome>((resolve) => storage._handleFile({}, file, (error, info) => resolve({ error, info })));

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bge-upload-storage-'));
    opened = [];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    deps = {
      open: jest.fn(async (params: OpenUploadParams) => {
        opened.push(params);
        return { id: createId() } as MediaUpload;
      }),
      discard: jest.fn(async (id: string) => {
        await rm(join(dir, id), { force: true });
      }),
      pathFor: jest.fn((id: string) => join(dir, id)),
    };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('opens a multipart upload and streams the file to its staged path, reporting where (#1251)', async () => {
    const storage = new MediaUploadStorage(deps, 100n, 1000n);

    const { error, info } = await handle(storage, fileOf(Readable.from([Buffer.from('abc'), Buffer.from('de')])));

    expect(error).toBeNull();
    const id = (await readdir(dir))[0];
    expect(info).toEqual({ uploadId: id, path: join(dir, id), size: 5 });
    await expect(readFile(join(dir, id), 'utf8')).resolves.toBe('abcde');
    expect(opened).toEqual([
      { protocol: MediaUploadProtocol.Multipart, declaredBytes: 100n, mimeType: 'image/png', originalName: 'cat.png' },
    ]);
  });

  // The request's length includes the form around the file, so the declared
  // size is held to the file limit.
  it('declares no more than the file limit, whatever the request says (#1251)', async () => {
    const storage = new MediaUploadStorage(deps, 5000n, 1000n);

    await handle(storage, fileOf(Readable.from([Buffer.from('x')])));

    expect(opened[0].declaredBytes).toBe(1000n);
  });

  it('refuses a file past the limit with 413 UPLOAD_TOO_LARGE, and drops the upload (#1251)', async () => {
    const storage = new MediaUploadStorage(deps, 4n, 4n);

    const { error } = await handle(storage, fileOf(Readable.from([Buffer.from('abc'), Buffer.from('de')])));

    expect(error).toBeInstanceOf(CodedHttpException);
    expect((error as CodedHttpException).code).toBe('UPLOAD_TOO_LARGE');
    expect(deps.discard).toHaveBeenCalledTimes(1);
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  it('takes a file of exactly the limit (#1251)', async () => {
    const storage = new MediaUploadStorage(deps, 5n, 5n);

    const { error, info } = await handle(storage, fileOf(Readable.from([Buffer.from('abcde')])));

    expect(error).toBeNull();
    expect(info).toMatchObject({ size: 5 });
  });

  it("passes an open refusal on as the client's answer, with nothing staged (#1251)", async () => {
    const refusal = new ConflictException('too many');
    deps.open.mockRejectedValue(refusal);

    const { error } = await handle(new MediaUploadStorage(deps, 5n, 5n), fileOf(Readable.from([Buffer.from('x')])));

    expect(error).toBe(refusal);
    expect(isUploadStorageFailure(error)).toBe(false);
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  it("marks a failure to open the upload as the server's own (#1251)", async () => {
    const failure = new Error('database down');
    deps.open.mockRejectedValue(failure);

    const { error } = await handle(new MediaUploadStorage(deps, 5n, 5n), fileOf(Readable.from([Buffer.from('x')])));

    expect(error).toBe(failure);
    expect(isUploadStorageFailure(error)).toBe(true);
  });

  it("marks a staged file the volume can't write as the server's failure, and drops the upload (#1251)", async () => {
    deps.pathFor.mockImplementation((id: string) => join(dir, 'missing-folder', id));

    const { error } = await handle(new MediaUploadStorage(deps, 5n, 5n), fileOf(Readable.from([Buffer.from('x')])));

    expect(isUploadStorageFailure(error)).toBe(true);
    expect(deps.discard).toHaveBeenCalledTimes(1);
  });

  it("drops the upload when the body breaks off, as the client's failure (#1251)", async () => {
    const source = new PassThrough();
    const outcome = handle(new MediaUploadStorage(deps, 100n, 100n), fileOf(source));
    source.write(Buffer.from('partial'));
    await new Promise((resolve) => setTimeout(resolve, 10));

    source.destroy(new Error('Request aborted'));
    const { error } = await outcome;

    expect((error as Error).message).toBe('Request aborted');
    expect(isUploadStorageFailure(error)).toBe(false);
    expect(deps.discard).toHaveBeenCalledTimes(1);
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  // Multer answers a body that breaks off without waiting for the engine, so
  // the interceptor waits on `idle` before its refusal goes out.
  it('becomes idle only once a broken-off file has been dropped (#1251)', async () => {
    let finishDiscard = () => undefined as void;
    deps.discard.mockImplementation(
      (id: string) =>
        new Promise<void>((resolve) => {
          finishDiscard = () => void rm(join(dir, id), { force: true }).then(() => resolve());
        }),
    );
    const storage = new MediaUploadStorage(deps, 100n, 100n);
    const source = new PassThrough();
    storage._handleFile({}, fileOf(source), () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 10));
    source.destroy(new Error('Request aborted'));

    let idle = false;
    const settled = storage.idle().then(() => {
      idle = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(idle).toBe(false);

    finishDiscard();
    await settled;
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  it('drops a stored upload when multer refuses the rest of the form (#1251)', async () => {
    const storage = new MediaUploadStorage(deps, 5n, 5n);

    await new Promise<void>((resolve) =>
      storage._removeFile({}, { uploadId: 'upload1' } as unknown as Express.Multer.File, () => resolve()),
    );

    expect(deps.discard).toHaveBeenCalledWith('upload1');
  });

  // A drop multer asks for after the rest of the form is refused runs while
  // the refusal is on its way out; waiting on it keeps "nothing is left
  // behind" true when the answer arrives (#1251).
  it('becomes idle only once a file multer asked it to remove has been dropped (#1251)', async () => {
    let finishDiscard = () => undefined as void;
    deps.discard.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishDiscard = resolve;
        }),
    );
    const storage = new MediaUploadStorage(deps, 5n, 5n);
    storage._removeFile({}, { uploadId: 'upload1' } as unknown as Express.Multer.File, () => undefined);

    let idle = false;
    const settled = storage.idle().then(() => {
      idle = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(idle).toBe(false);

    finishDiscard();
    await settled;
    expect(idle).toBe(true);
  });

  // A file stored after the body broke off is dropped through `_removeFile`
  // once multer has already finished the abort, so after the interceptor
  // began to wait (#1251).
  it('waits on a drop that starts while it is already waiting (#1251)', async () => {
    const finish: Array<() => void> = [];
    deps.discard.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish.push(resolve);
        }),
    );
    const storage = new MediaUploadStorage(deps, 5n, 5n);
    storage._removeFile({}, { uploadId: 'upload1' } as unknown as Express.Multer.File, () => undefined);

    let idle = false;
    const settled = storage.idle().then(() => {
      idle = true;
    });
    storage._removeFile({}, { uploadId: 'upload2' } as unknown as Express.Multer.File, () => undefined);

    finish[0]();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(idle).toBe(false);

    finish[1]();
    await settled;
    expect(idle).toBe(true);
  });

  it('has nothing to drop for a file it never stored (#1251)', async () => {
    const storage = new MediaUploadStorage(deps, 5n, 5n);
    const callback = jest.fn();

    storage._removeFile({}, {} as Express.Multer.File, callback);

    expect(callback).toHaveBeenCalledWith(null);
    expect(deps.discard).not.toHaveBeenCalled();
  });
});
