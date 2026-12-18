import { AuditContextService } from '@bge/actor-context';
import type { MediaUpload } from '@bge/database';
import { MediaUploadProtocol, Prisma } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { InsufficientStorageError } from '@boardgamesempire/storage-contract';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createId } from '@paralleldrive/cuid2';
import { Http } from '@status/codes';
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
  let media: { finalizeUpload: jest.Mock };
  let staging: { dir: string; pathFor: (id: string) => string; remove: jest.Mock };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'bge-tus-'));
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    current = undefined;
    uploads = { touch: jest.fn().mockResolvedValue(EXPIRES), abandon: jest.fn().mockResolvedValue(undefined) };
    media = { finalizeUpload: jest.fn() };
    staging = {
      dir,
      pathFor: (id: string) => join(dir, id),
      remove: jest.fn(async (id: string) => rm(join(dir, id), { force: true })),
    };

    const module = await Test.createTestingModule({
      providers: [
        TusUploadServer,
        { provide: UploadStaging, useValue: staging },
        { provide: TusUploadStore, useValue: new MemoryKvStore() },
        { provide: MediaUploadSettings, useValue: { read: jest.fn().mockResolvedValue(limits) } },
        { provide: MediaUploadService, useValue: uploads },
        { provide: MediaObjectService, useValue: media },
        // Echoes the key, so a test can tell which catalog entry was chosen.
        { provide: I18nService, useValue: { translate: (key: string) => `t:${key}` } },
        { provide: AuditContextService, useValue: { getLocale: () => 'en' } },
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

  it('maps a tus 409 to UPLOAD_OFFSET_MISMATCH in the error envelope, as JSON (#62)', async () => {
    const row = uploadRow();
    await create(row);

    const response = await patch(row, 3, Buffer.from('ab'));

    expect(response.status).toBe(Http.Conflict);
    expect(response.headers.get('content-type')).toMatch(/^application\/json/);
    expect(response.headers.get('upload-expires')).toBeNull();
    await expect(response.json()).resolves.toEqual({
      statusCode: Http.Conflict,
      error: 'Conflict',
      message: 't:errors.upload.offset_mismatch',
      code: 'UPLOAD_OFFSET_MISMATCH',
    });
  });

  it('maps a chunk past the declared size to UPLOAD_TOO_LARGE, naming the declared size (#62)', async () => {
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
  });

  describe('finishing an upload (#62)', () => {
    it('touches the row, then finalizes the staged file and answers 200 with the media as JSON', async () => {
      const row = uploadRow();
      const order: string[] = [];
      uploads.touch.mockImplementation(async () => {
        order.push('touch');
        return EXPIRES;
      });
      media.finalizeUpload.mockImplementation(async () => {
        order.push('finalize');
        return {
          media: { id: row.id, sizeBytes: 5n, ownerId: 'user1', createdAt: EXPIRES, updatedAt: EXPIRES },
          contribution: null,
        };
      });
      await create(row);
      order.length = 0;

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.Ok);
      expect(response.headers.get('content-type')).toMatch(/^application\/json/);
      expect(response.headers.get('upload-expires')).toBeNull();
      expect(order).toEqual(['touch', 'finalize']);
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
      await expect(response.json()).resolves.toMatchObject({ message: 't:errors.storage.insufficient' });
    });

    it("answers 404 and drops the staged file when the sweep already took the upload's row", async () => {
      const row = uploadRow();
      await create(row);
      uploads.touch.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('No record found', { code: 'P2025', clientVersion: 'test' }),
      );

      const response = await patch(row, 0, Buffer.from('abcde'));

      expect(response.status).toBe(Http.NotFound);
      await expect(response.json()).resolves.toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
      expect(media.finalizeUpload).not.toHaveBeenCalled();
      await expect(readdir(dir)).resolves.toEqual([]);
    });
  });

  describe('progress (#62)', () => {
    it('keeps an upload open at most once a minute while its bytes arrive', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });

      await tus.progress('u1');
      jest.advanceTimersByTime(10_000);
      await tus.progress('u1');

      expect(uploads.touch).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(PROGRESS_TOUCH_INTERVAL_MS);
      await tus.progress('u1');

      expect(uploads.touch).toHaveBeenCalledTimes(2);
    });

    it('counts the minute from the touch a PATCH starts with', async () => {
      jest.useFakeTimers({ now: new Date('2026-12-18T12:00:00Z') });

      await tus.touch('u1');
      jest.advanceTimersByTime(10_000);
      await tus.progress('u1');

      expect(uploads.touch).toHaveBeenCalledTimes(1);
    });

    it('logs a failed progress touch rather than failing the transfer', async () => {
      uploads.touch.mockRejectedValue(new Error('database down'));

      await expect(tus.progress('u1')).resolves.toBeUndefined();
      expect(Logger.prototype.error).toHaveBeenCalled();
    });
  });
});
