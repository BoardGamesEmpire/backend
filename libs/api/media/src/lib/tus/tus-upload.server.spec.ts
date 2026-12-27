import { AuditContextService } from '@bge/actor-context';
import type { MediaUpload } from '@bge/database';
import { DatabaseService, MediaUploadProtocol, Prisma } from '@bge/database';
import { foreignKeyViolation } from '@bge/database/testing';
import { CodedHttpException, t } from '@bge/i18n';
import { CORS_EXPOSED_HEADERS } from '@bge/shared';
import { InsufficientStorageError, StorageUnavailableError } from '@boardgamesempire/storage-contract';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createId } from '@paralleldrive/cuid2';
import { Http } from '@status/codes';
import type { Upload } from '@tus/utils';
import { MemoryKvStore } from '@tus/utils';
import { I18nService } from 'nestjs-i18n';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import type { Server as HttpServer } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MediaObjectService } from '../media-object.service';
import type { MediaUploadLimits } from '../upload/media-upload-settings';
import { MediaUploadSettings } from '../upload/media-upload-settings';
import { MediaUploadService } from '../upload/media-upload.service';
import { UploadStaging } from '../upload/upload-staging';
import { TUS_UPLOAD_PATH } from './tus-upload.route';
import { PROGRESS_TOUCH_INTERVAL_MS, TusUploadServer } from './tus-upload.server';
import { TusUploadStore } from './tus-upload.store';

const MiB = 1024n * 1024n;
const limits: MediaUploadLimits = {
  idleExpiryMs: 24 * 60 * 60 * 1000,
  maxMultipartBytes: 50n * MiB,
  maxOpenUploadsPerUser: 3,
  maxUploadBytes: 1024n * MiB,
};

const EXPIRES = new Date('2026-12-19T12:00:00Z');
const RENEWED = new Date('2026-12-19T13:00:00Z');

/** tus's record kept in memory, with the row delete the termination asks for. */
class TestTusStore extends MemoryKvStore<Upload> {
  readonly deleteUnclaimed = jest.fn(async (id: string) => {
    await this.delete(id);
    return true;
  });
}

const until = async (met: () => boolean, withinMs = 5000): Promise<void> => {
  const deadline = Date.now() + withinMs;
  while (!met()) {
    if (Date.now() > deadline) {
      throw new Error('condition not met in time');
    }

    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

function uploadRow(overrides: Partial<MediaUpload> = {}): MediaUpload {
  return {
    id: createId(),
    uploaderId: 'user1',
    protocol: MediaUploadProtocol.Tus,
    declaredBytes: 5n,
    mimeType: 'image/png',
    originalName: 'cat.png',
    contributeSubjectType: null,
    contributeSubjectId: null,
    contributeCategory: null,
    targetDriverSlug: null,
    targetDriverKey: null,
    claimId: null,
    tusUpload: null,
    expiresAt: EXPIRES,
    createdAt: new Date('2026-12-18T12:00:00Z'),
    updatedAt: new Date('2026-12-18T12:00:00Z'),
    ...overrides,
  };
}

/**
 * A real tus server over a real socket (#62): the staging folder is a temp
 * folder, tus's record is kept in memory, and the services around it are
 * stubs. Each request is handed to `TusUploadServer.handle` the way the route
 * hands it, for the upload `current` names, with `Upload-Expires` set first.
 */
describe('TusUploadServer (#62)', () => {
  let dir: string;
  let tus: TusUploadServer;
  let http: HttpServer;
  let baseUrl: string;
  let current: MediaUpload | undefined;
  let uploads: { abandon: jest.Mock; touch: jest.Mock };
  let store: TestTusStore;
  const openParts: (() => void)[] = [];
  let media: { finalizeUpload: jest.Mock };
  let findUser: jest.Mock;
  let staging: { dir: string; pathFor: (id: string) => string; remove: jest.Mock };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bge-tus-'));
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    current = undefined;
    uploads = { touch: jest.fn().mockResolvedValue(RENEWED), abandon: jest.fn().mockResolvedValue(undefined) };
    store = new TestTusStore();
    media = { finalizeUpload: jest.fn() };
    findUser = jest.fn().mockResolvedValue({ id: 'user1' });
    staging = {
      dir,
      pathFor: (id: string) => join(dir, id),
      remove: jest.fn(async (id: string) => rm(join(dir, id), { force: true })),
    };

    const module = await Test.createTestingModule({
      providers: [
        TusUploadServer,
        { provide: UploadStaging, useValue: staging },
        { provide: TusUploadStore, useValue: store },
        { provide: MediaUploadSettings, useValue: { read: jest.fn().mockResolvedValue(limits) } },
        { provide: MediaUploadService, useValue: uploads },
        { provide: MediaObjectService, useValue: media },
        // Echoes the key, so a test can tell which catalog entry was chosen.
        { provide: I18nService, useValue: { translate: (key: string) => `t:${key}` } },
        {
          provide: AuditContextService,
          useValue: { getActor: () => ({ kind: 'user', userId: 'user1' }), getLocale: () => 'en' },
        },
        { provide: DatabaseService, useValue: { user: { findUnique: findUser } } },
      ],
    }).compile();
    await module.init();
    tus = module.get(TusUploadServer);

    http = createServer((req, res) => {
      res.setHeader('Upload-Expires', EXPIRES.toUTCString());
      void tus.handle(req, res, current);
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    // A failed test may leave a part open, which would hold the server open.
    for (const end of openParts.splice(0)) {
      end();
    }

    jest.useRealTimers();
    jest.restoreAllMocks();
    await new Promise((resolve) => http.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });

  const tusHeaders = { 'Tus-Resumable': '1.0.0' };

  const create = async (row: MediaUpload) => {
    current = row;
    return fetch(`${baseUrl}${TUS_UPLOAD_PATH}`, {
      method: 'POST',
      headers: { ...tusHeaders, 'Upload-Length': String(row.declaredBytes) },
    });
  };

  const patch = (row: MediaUpload, offset: number, body: Buffer) => {
    current = row;
    return fetch(`${baseUrl}${TUS_UPLOAD_PATH}/${row.id}`, {
      method: 'PATCH',
      headers: { ...tusHeaders, 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' },
      body,
    });
  };

  /** A PATCH whose body is sent a piece at a time: `send` a piece, `end` to finish it. */
  const trickle = (row: MediaUpload, offset: number) => {
    current = row;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    const response = fetch(`${baseUrl}${TUS_UPLOAD_PATH}/${row.id}`, {
      method: 'PATCH',
      headers: { ...tusHeaders, 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' },
      body,
      duplex: 'half',
    });

    let ended = false;
    const end = () => {
      if (!ended) {
        ended = true;
        controller.close();
      }
    };

    openParts.push(end);

    return { response, end, send: (piece: string) => controller.enqueue(Buffer.from(piece)) };
  };

  const finished = (id: string) => ({
    media: { id, sizeBytes: 5n, ownerId: 'user1', createdAt: EXPIRES, updatedAt: EXPIRES },
    contribution: null,
  });

  it('creates the staged file under the id the route opened, and keeps the header the route set (#62)', async () => {
    const row = uploadRow();

    const response = await create(row);

    expect(response.status).toBe(201);
    expect(response.headers.get('location')).toBe(`${TUS_UPLOAD_PATH}/${row.id}`);
    // Set on the Node response before tus ran: tus's own headers are merged with it.
    expect(response.headers.get('upload-expires')).toBe(EXPIRES.toUTCString());
    expect(response.headers.get('access-control-expose-headers')).toContain('Upload-Expires');
    // The app's CORS middleware decides the origin, not tus.
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    await expect(readdir(dir)).resolves.toEqual([row.id]);
  });

  // tus writes the header itself on every answer but a GET's, in place of the
  // CORS middleware's, so its list must hold the api's names too (#1507, #202).
  it.each([
    ['a success', { ...tusHeaders, 'Upload-Length': '5' }, Http.Created],
    ['a refusal tus answers without its error hook', { 'Upload-Length': '5' }, Http.PreconditionFailed],
  ])("exposes the api's headers beside tus's own, on %s (#1507)", async (_, headers, status) => {
    current = uploadRow();

    const response = await fetch(`${baseUrl}${TUS_UPLOAD_PATH}`, { method: 'POST', headers });

    expect(response.status).toBe(status);
    const exposed = String(response.headers.get('access-control-expose-headers')).split(/,\s*/);
    expect(exposed).toEqual(expect.arrayContaining([...CORS_EXPOSED_HEADERS, 'Upload-Offset', 'Upload-Expires']));
  });

  it('maps a tus 409 to UPLOAD_OFFSET_MISMATCH in the error envelope, as JSON (#62)', async () => {
    const row = uploadRow();
    await create(row);

    const response = await patch(row, 3, Buffer.from('ab'));

    expect(response.status).toBe(Http.Conflict);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(response.headers.get('upload-expires')).toBeNull();
    // No byte was taken, so the idle window isn't renewed (#62).
    expect(uploads.touch).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      statusCode: Http.Conflict,
      error: 'Conflict',
      message: 't:errors.upload.offset_mismatch',
      code: 'UPLOAD_OFFSET_MISMATCH',
    });
  });

  it('maps a part past the declared size to UPLOAD_TOO_LARGE, naming the declared size (#62)', async () => {
    const row = uploadRow({ declaredBytes: 2n });
    await create(row);

    const response = await patch(row, 0, Buffer.from('abc'));

    expect(response.status).toBe(Http.PayloadTooLarge);
    await expect(response.json()).resolves.toMatchObject({ code: 'UPLOAD_TOO_LARGE' });
  });

  it('maps an upload tus has no record of to UPLOAD_NOT_FOUND (#62)', async () => {
    const response = await patch(uploadRow(), 0, Buffer.from('ab'));

    expect(response.status).toBe(Http.NotFound);
    await expect(response.json()).resolves.toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
  });

  it('maps an upload whose staged file is gone (tus answers 410) to UPLOAD_NOT_FOUND with 404 (#62)', async () => {
    const row = uploadRow();
    await create(row);
    await rm(join(dir, row.id));

    const response = await patch(row, 0, Buffer.from('ab'));

    expect(response.status).toBe(Http.NotFound);
    await expect(response.json()).resolves.toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
  });

  it('logs a failure inside tus and answers 500 with the generic copy and no code (#62)', async () => {
    const row = uploadRow();
    await create(row);
    jest.spyOn(store, 'get').mockRejectedValue(new Error('database down'));

    const response = await patch(row, 0, Buffer.from('ab'));

    expect(response.status).toBe(Http.InternalServerError);
    const body: unknown = await response.json();
    expect(body).toMatchObject({ statusCode: Http.InternalServerError, message: 't:errors.request.failed' });
    expect(body).not.toHaveProperty('code');
    expect(Logger.prototype.error).toHaveBeenCalled();
  });

  // tus reads the upload's record itself, after the route found the upload, so
  // the database can go down in between (#1172).
  it.each(['PATCH', 'HEAD', 'DELETE'])(
    'answers a %s that a database outage stops inside tus with 503, not 500 (#62)',
    async (method) => {
      const row = uploadRow();
      await create(row);
      const reset = new Prisma.PrismaClientKnownRequestError('Server has closed the connection.', {
        code: 'P1017',
        clientVersion: '7',
      });
      jest.spyOn(store, 'get').mockRejectedValue(reset);
      jest.spyOn(store, 'deleteUnclaimed').mockRejectedValue(reset);

      const response =
        method === 'PATCH'
          ? await patch(row, 0, Buffer.from('ab'))
          : await fetch(`${baseUrl}${TUS_UPLOAD_PATH}/${row.id}`, { method, headers: tusHeaders });

      expect(response.status).toBe(Http.ServiceUnavailable);
      if (method !== 'HEAD') {
        await expect(response.json()).resolves.toMatchObject({
          code: 'DATABASE_UNAVAILABLE',
          message: 't:errors.database.unavailable',
        });
      }
    },
  );

  it('answers a request tus refuses before any hook runs, such as one without Tus-Resumable, in the envelope (#62)', async () => {
    current = uploadRow();

    const response = await fetch(`${baseUrl}${TUS_UPLOAD_PATH}`, { method: 'POST', headers: { 'Upload-Length': '5' } });

    expect(response.status).toBe(Http.PreconditionFailed);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    await expect(response.json()).resolves.toEqual({
      statusCode: Http.PreconditionFailed,
      error: 'Precondition Failed',
      message: 't:errors.upload.invalid',
      code: 'UPLOAD_INVALID',
    });
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  // tus writes these in plain text, without the error hook; each must still
  // leave as the envelope, which pins the `write` override to tus 2.4.7 (#62).
  it.each([
    ['a header tus cannot read', 'POST', { 'Upload-Length': 'abc' }, Http.BadRequest],
    ['a method tus has no handler for', 'PUT', {}, Http.NotFound],
  ])('answers %s, which tus refuses in plain text, in the envelope (#62)', async (_case, method, headers, status) => {
    current = uploadRow();

    const response = await fetch(`${baseUrl}${TUS_UPLOAD_PATH}`, { method, headers: { ...tusHeaders, ...headers } });

    expect(response.status).toBe(status);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    await expect(response.json()).resolves.toMatchObject({ statusCode: status, code: 'UPLOAD_INVALID' });
  });

  it('answers an Upload-Concat request, an extension it declines, with UPLOAD_INVALID and 501 (#62)', async () => {
    const response = await fetch(`${baseUrl}${TUS_UPLOAD_PATH}`, {
      method: 'POST',
      headers: { ...tusHeaders, 'Upload-Concat': 'partial', 'Upload-Length': '5' },
    });

    expect(response.status).toBe(Http.NotImplemented);
    await expect(response.json()).resolves.toMatchObject({ code: 'UPLOAD_INVALID' });
    expect(Logger.prototype.error).not.toHaveBeenCalled();
  });

  it('answers protocol discovery with the size limit (#62)', async () => {
    const response = await fetch(`${baseUrl}${TUS_UPLOAD_PATH}`, { method: 'OPTIONS' });

    expect(response.status).toBe(Http.NoContent);
    expect(response.headers.get('tus-version')).toBe('1.0.0');
    expect(response.headers.get('tus-max-size')).toBe(String(limits.maxUploadBytes));
    // The route refuses an upload of unknown length, so it isn't offered (#62).
    const extensions = response.headers.get('tus-extension')?.split(',') ?? [];
    expect(extensions).toEqual(expect.arrayContaining(['creation', 'creation-with-upload', 'termination']));
    expect(extensions).not.toContain('creation-defer-length');
  });

  describe('receiving bytes (#62)', () => {
    it('renews the idle window once, when the first bytes arrive, and answers the new expiry', async () => {
      const row = uploadRow();
      await create(row);

      const response = await patch(row, 0, Buffer.from('ab'));

      expect(response.status).toBe(Http.NoContent);
      expect(uploads.touch).toHaveBeenCalledTimes(1);
      expect(uploads.touch).toHaveBeenCalledWith(row.id);
      expect(response.headers.get('upload-expires')).toBe(RENEWED.toUTCString());
    });

    it("doesn't renew it for a PATCH that sends no byte, keeping the expiry the route set", async () => {
      const row = uploadRow();
      await create(row);

      const response = await patch(row, 0, Buffer.alloc(0));

      expect(response.status).toBe(Http.NoContent);
      expect(uploads.touch).not.toHaveBeenCalled();
      expect(response.headers.get('upload-expires')).toBe(EXPIRES.toUTCString());
    });

    it('keeps the upload open while a long PATCH goes on, through the progress event tus emits', async () => {
      const row = uploadRow();
      await create(row);
      const progress = jest.spyOn(tus, 'progress');

      const part = trickle(row, 0);
      part.send('a');
      // tus reports progress at most once a second, after the first.
      await new Promise((resolve) => setTimeout(resolve, 1200));
      part.send('b');
      await until(() => progress.mock.calls.length > 0);
      part.end();

      expect((await part.response).status).toBe(Http.NoContent);
      expect(progress).toHaveBeenCalledWith(row.id);
    });

    it('renews it at most once a minute while bytes arrive, counted from the first bytes', async () => {
      const row = uploadRow();
      await create(row);
      const part = trickle(row, 0);
      part.send('a');
      await until(() => uploads.touch.mock.calls.length === 1);

      await tus.progress(row.id);
      expect(uploads.touch).toHaveBeenCalledTimes(1);

      const later = Date.now() + PROGRESS_TOUCH_INTERVAL_MS;
      jest.spyOn(Date, 'now').mockReturnValue(later);
      await tus.progress(row.id);
      await tus.progress(row.id);
      expect(uploads.touch).toHaveBeenCalledTimes(2);

      jest.spyOn(Date, 'now').mockRestore();
      part.end();
      await part.response;
    });

    it('answers the expiry of the last renewal, not that of the first bytes (#62)', async () => {
      const LATER = new Date('2026-12-19T14:00:00Z');
      const row = uploadRow();
      await create(row);
      const part = trickle(row, 0);
      part.send('a');
      await until(() => uploads.touch.mock.calls.length === 1);

      uploads.touch.mockResolvedValue(LATER);
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + PROGRESS_TOUCH_INTERVAL_MS);
      await tus.progress(row.id);
      jest.spyOn(Date, 'now').mockRestore();
      part.end();

      expect((await part.response).headers.get('upload-expires')).toBe(LATER.toUTCString());
    });

    // A finished upload has no expiry, so a renewal still under way when the
    // last byte arrives must not put one on its answer.
    it('puts no expiry on the answer of a finished upload when a renewal lands late (#62)', async () => {
      const row = uploadRow();
      await create(row);
      const part = trickle(row, 0);
      part.send('a');
      await until(() => uploads.touch.mock.calls.length === 1);

      let renewed!: (expiresAt: Date) => void;
      uploads.touch.mockReturnValueOnce(new Promise<Date>((resolve) => (renewed = resolve)));
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + PROGRESS_TOUCH_INTERVAL_MS);
      const renewal = tus.progress(row.id);
      jest.spyOn(Date, 'now').mockRestore();
      media.finalizeUpload.mockImplementation(async () => {
        renewed(RENEWED);
        await renewal;
        return finished(row.id);
      });
      part.send('bcde');
      part.end();

      const response = await part.response;
      expect(response.status).toBe(Http.Ok);
      expect(response.headers.get('upload-expires')).toBeNull();
    });

    it('does nothing for an upload no request is sending bytes to', async () => {
      await tus.progress('u1');

      expect(uploads.touch).not.toHaveBeenCalled();
    });

    // The route found it unexpired, and its window passed before the bytes came.
    it('answers the expiry the upload had when it expired before its bytes arrived (#62)', async () => {
      const row = uploadRow();
      await create(row);
      uploads.touch.mockResolvedValue(null);

      const response = await patch(row, 0, Buffer.from('ab'));

      expect(response.status).toBe(Http.NoContent);
      expect(response.headers.get('upload-expires')).toBe(EXPIRES.toUTCString());
      expect(Logger.prototype.error).not.toHaveBeenCalled();
    });

    it('logs a failed renewal rather than failing the transfer', async () => {
      const row = uploadRow();
      await create(row);
      uploads.touch.mockRejectedValue(new Error('database down'));

      const response = await patch(row, 0, Buffer.from('ab'));

      expect(response.status).toBe(Http.NoContent);
      expect(Logger.prototype.error).toHaveBeenCalled();
    });
  });

  describe('cancelling an upload (#62)', () => {
    it('drops the row before it removes the staged file, then answers 204', async () => {
      const row = uploadRow();
      await create(row);
      let stagedWhenDropped: string[] = [];
      store.deleteUnclaimed.mockImplementation(async () => {
        stagedWhenDropped = await readdir(dir);
        return true;
      });

      current = row;
      const response = await fetch(`${baseUrl}${TUS_UPLOAD_PATH}/${row.id}`, { method: 'DELETE', headers: tusHeaders });

      expect(response.status).toBe(Http.NoContent);
      expect(store.deleteUnclaimed).toHaveBeenCalledWith(row.id);
      expect(stagedWhenDropped).toEqual([row.id]);
      await expect(readdir(dir)).resolves.toEqual([]);
    });

    // A finalize that claimed the upload after the route looked would
    // otherwise create media the client was told was cancelled.
    it('answers 409 UPLOAD_ALREADY_FINISHING, keeping the staged file, when a finalize has claimed it', async () => {
      const row = uploadRow();
      await create(row);
      store.deleteUnclaimed.mockResolvedValue(false);

      current = row;
      const response = await fetch(`${baseUrl}${TUS_UPLOAD_PATH}/${row.id}`, { method: 'DELETE', headers: tusHeaders });

      expect(response.status).toBe(Http.Conflict);
      await expect(response.json()).resolves.toMatchObject({ code: 'UPLOAD_ALREADY_FINISHING' });
      await expect(readdir(dir)).resolves.toEqual([row.id]);
    });
  });

  describe('finishing an upload (#62)', () => {
    it('touches the row, then finalizes the staged file and answers 200 with the media as JSON', async () => {
      const row = uploadRow();
      const order: string[] = [];
      uploads.touch.mockImplementation(async () => {
        order.push('touch');
        return RENEWED;
      });
      media.finalizeUpload.mockImplementation(async () => {
        order.push('finalize');
        return finished(row.id);
      });
      await create(row);
      order.length = 0;

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.Ok);
      expect(response.headers.get('content-type')).toMatch(/^application\/json/);
      expect(response.headers.get('upload-expires')).toBeNull();
      // Once as the bytes arrive, and again just before the finalize.
      expect(order).toEqual(['touch', 'touch', 'finalize']);
      expect(media.finalizeUpload).toHaveBeenCalledWith(row, { path: join(dir, row.id), size: 5n });
      // No contribution key at all for an upload that contributes nothing.
      await expect(response.json()).resolves.toEqual({
        media: expect.objectContaining({ id: row.id, sizeBytes: '5' }),
      });
    });

    it('answers a refusal at finalize with its envelope and status, as JSON', async () => {
      const row = uploadRow();
      media.finalizeUpload.mockRejectedValue(
        new CodedHttpException(Http.PaymentRequired, 'QUOTA_EXCEEDED', t('errors.upload.invalid')),
      );
      await create(row);

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.PaymentRequired);
      expect(response.headers.get('content-type')).toMatch(/^application\/json/);
      await expect(response.json()).resolves.toEqual({
        statusCode: Http.PaymentRequired,
        error: 'Payment Required',
        message: 't:errors.upload.invalid',
        code: 'QUOTA_EXCEEDED',
      });
    });

    it('answers a storage failure at finalize as the storage filter would', async () => {
      const row = uploadRow();
      media.finalizeUpload.mockRejectedValue(new InsufficientStorageError('disk full'));
      await create(row);

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.InsufficientStorage);
      expect(response.headers.get('retry-after')).toBeNull();
      await expect(response.json()).resolves.toMatchObject({ message: 't:errors.storage.insufficient' });
    });

    // This route answers a failed finish itself, so it bypasses the fallback
    // filter that answers a database outage everywhere else (#1172).
    it('answers a database outage at finalize with 503 DATABASE_UNAVAILABLE, as the fallback filter would', async () => {
      const row = uploadRow();
      media.finalizeUpload.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Server has closed the connection.', {
          code: 'P1017',
          clientVersion: '7',
        }),
      );
      await create(row);

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.ServiceUnavailable);
      await expect(response.json()).resolves.toMatchObject({
        code: 'DATABASE_UNAVAILABLE',
        message: 't:errors.database.unavailable',
      });
    });

    // The route's interceptor never sees what tus answers, so the deadlock's
    // coded refusal is given here (#398).
    it('answers a deadlock at finalize with 409 TRANSACTION_DEADLOCK, as the interceptor would (#62)', async () => {
      const row = uploadRow();
      media.finalizeUpload.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Transaction failed due to a write conflict or a deadlock.', {
          code: 'P2034',
          clientVersion: '7',
        }),
      );
      await create(row);

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.Conflict);
      await expect(response.json()).resolves.toMatchObject({
        code: 'TRANSACTION_DEADLOCK',
        message: 't:errors.database.deadlock',
        retryable: true,
      });
    });

    // The media names its uploader, so it can't be saved once their account is
    // gone. The api's interceptor never sees what tus answers (#1824).
    it("answers 401 ACCOUNT_DELETED at finalize once the uploader's account is gone, as the interceptor would (#1824)", async () => {
      const row = uploadRow();
      media.finalizeUpload.mockRejectedValue(foreignKeyViolation());
      findUser.mockResolvedValue(null);
      await create(row);

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.Unauthorized);
      await expect(response.json()).resolves.toMatchObject({
        code: 'ACCOUNT_DELETED',
        message: 't:errors.auth.account_deleted',
      });
    });

    it('answers another foreign-key failure at finalize with 500 while the uploader exists (#1824)', async () => {
      const row = uploadRow();
      media.finalizeUpload.mockRejectedValue(foreignKeyViolation());
      await create(row);

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.InternalServerError);
      await expect(response.json()).resolves.toMatchObject({ message: 't:errors.request.failed' });
    });

    // finalizeUpload keeps a tus upload that a storage outage stopped, so an
    // empty PATCH at its end finishes it once storage is back (#62).
    it('answers a passing outage with Retry-After, then finishes the upload on an empty PATCH at its end', async () => {
      const row = uploadRow();
      media.finalizeUpload.mockRejectedValueOnce(new StorageUnavailableError('storage down', { retryable: true }));
      await create(row);

      const failed = await patch(row, 0, Buffer.from('abcde'));

      expect(failed.status).toBe(Http.ServiceUnavailable);
      expect(failed.headers.get('retry-after')).toBe('30');
      const order: string[] = [];
      uploads.touch.mockReset().mockImplementation(async () => {
        order.push('touch');
        return RENEWED;
      });
      media.finalizeUpload.mockImplementationOnce(async () => {
        order.push('finalize');
        return finished(row.id);
      });

      const retried = await patch(row, 5, Buffer.alloc(0));

      expect(retried.status).toBe(Http.Ok);
      await expect(retried.json()).resolves.toMatchObject({ media: { id: row.id } });
      expect(media.finalizeUpload).toHaveBeenCalledTimes(2);
      // A finish in progress isn't idle: even an empty retry keeps the upload
      // from the sweep while its bytes go into storage.
      expect(order).toEqual(['touch', 'finalize']);
    });

    it('answers an upload sent whole with its creation with 201, Location and the media (#62)', async () => {
      const row = uploadRow();
      media.finalizeUpload.mockResolvedValue(finished(row.id));
      current = row;

      const response = await fetch(`${baseUrl}${TUS_UPLOAD_PATH}`, {
        method: 'POST',
        headers: { ...tusHeaders, 'Upload-Length': '5', 'Content-Type': 'application/offset+octet-stream' },
        body: Buffer.from('abcde'),
      });

      expect(response.status).toBe(Http.Created);
      expect(response.headers.get('location')).toBe(`${TUS_UPLOAD_PATH}/${row.id}`);
      expect(response.headers.get('content-type')).toMatch(/^application\/json/);
      await expect(response.json()).resolves.toMatchObject({ media: { id: row.id } });
    });

    it('answers 404 and drops the staged file when the upload expired before its last byte, or the sweep took it', async () => {
      const row = uploadRow();
      await create(row);
      uploads.touch.mockResolvedValue(null);

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.NotFound);
      await expect(response.json()).resolves.toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
      expect(media.finalizeUpload).not.toHaveBeenCalled();
      await expect(readdir(dir)).resolves.toEqual([]);
    });
  });
});
