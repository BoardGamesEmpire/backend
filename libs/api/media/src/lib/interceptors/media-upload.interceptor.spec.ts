import type { MediaUpload } from '@bge/database';
import { CodedHttpException, errorEnvelope, t } from '@bge/i18n';
import type { ArgumentsHost, ExceptionFilter, INestApplication } from '@nestjs/common';
import {
  BadRequestException,
  Catch,
  ConflictException,
  Controller,
  HttpException,
  Logger,
  Post,
  Req,
  UnsupportedMediaTypeException,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { createId } from '@paralleldrive/cuid2';
import { Http } from '@status/codes';
import { MulterError } from 'multer';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MediaUploadLimits } from '../upload/media-upload-settings';
import { MediaUploadSettings } from '../upload/media-upload-settings';
import type { OpenUploadParams } from '../upload/media-upload.service';
import { MediaUploadService } from '../upload/media-upload.service';
import type { StagedMultipartFile } from '../upload/staged-file';
import { UploadStaging } from '../upload/upload-staging';
import {
  MediaUploadInterceptor,
  MULTIPART_OVERHEAD_ALLOWANCE,
  toUploadRefusal,
  UPLOAD_ROUTE_LIMITS,
} from './media-upload.interceptor';

const LIMIT = 4096;
const MULTIPART = { 'content-type': 'multipart/form-data; boundary=BGE' };
const FORM_END = '\r\n--BGE--\r\n';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const filePart = (field: string, mimeType: string, bytes: Buffer) =>
  Buffer.concat([
    Buffer.from(
      `--BGE\r\nContent-Disposition: form-data; name="${field}"; filename="a.png"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    ),
    bytes,
  ]);

const fieldPart = (name: string, value: string) =>
  Buffer.from(`--BGE\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}`);

const form = (...parts: Buffer[]) =>
  Buffer.concat([
    ...parts.flatMap((part, index) => (index === 0 ? [part] : [Buffer.from('\r\n'), part])),
    Buffer.from(FORM_END),
  ]);

/** A message marker as it travels: the marker is rendered at the edge, which isn't under test here. */
const onTheWire = (body: unknown): unknown => JSON.parse(JSON.stringify(body));

const until = async (met: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 2000;
  while (!(await met())) {
    if (Date.now() > deadline) {
      throw new Error('waited too long');
    }

    await new Promise((r) => setTimeout(r, 5));
  }
};

let caught: unknown;
let requestArrived = false;
let received: (StagedMultipartFile & { staged?: string }) | undefined;
let receivedBody: unknown;
let handlerError: Error | undefined;

/** Sends the body the global filter would render, and keeps the exception for the assertions. */
class RecordingFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    caught = error;
    const response = host.switchToHttp().getResponse();
    if (error instanceof HttpException) {
      response.status(error.getStatus()).json(error.getResponse());
      return;
    }

    response.status(500).json({ message: String(error) });
  }
}

Catch()(RecordingFilter);

class UploadController {
  async take(req: { body: unknown; file?: StagedMultipartFile }) {
    received = req.file && { ...req.file, staged: (await readFile(req.file.path)).toString('hex') };
    receivedBody = { ...(req.body as object) };
    if (handlerError) {
      throw handlerError;
    }

    return { ok: true };
  }

  async contribute(req: { body: unknown; file?: StagedMultipartFile }) {
    return this.take(req);
  }
}

// This lib's spec tsconfig does not enable decorator syntax, so the routes are
// decorated by calling the decorators.
const descriptor = (name: 'take' | 'contribute') =>
  Object.getOwnPropertyDescriptor(UploadController.prototype, name) as PropertyDescriptor;
Controller()(UploadController);
UseFilters(RecordingFilter)(UploadController);
Post('upload')(UploadController.prototype, 'take', descriptor('take'));
UseInterceptors(MediaUploadInterceptor.for('upload'))(UploadController.prototype, 'take', descriptor('take'));
Req()(UploadController.prototype, 'take', 0);
Post('contribute')(UploadController.prototype, 'contribute', descriptor('contribute'));
UseInterceptors(MediaUploadInterceptor.for('contribute'))(
  UploadController.prototype,
  'contribute',
  descriptor('contribute'),
);
Req()(UploadController.prototype, 'contribute', 0);

describe('MediaUploadInterceptor (#1251)', () => {
  let app: INestApplication;
  let base: string;
  let warn: jest.SpyInstance;
  let mediaRoot: string;
  let staging: UploadStaging;
  let rows: Set<string>;
  let uploads: jest.Mocked<Pick<MediaUploadService, 'open' | 'discard' | 'abandon'>>;

  const limits: MediaUploadLimits = {
    idleExpiryMs: 1000,
    maxMultipartBytes: BigInt(LIMIT),
    maxOpenUploadsPerUser: 3,
    maxUploadBytes: BigInt(LIMIT),
  };

  const post = (path: string, body: Buffer, headers: Record<string, string> = MULTIPART) =>
    fetch(`${base}${path}`, { method: 'POST', headers, body: new Uint8Array(body) });

  const staged = () => readdir(staging.dir);

  beforeEach(async () => {
    caught = undefined;
    requestArrived = false;
    received = undefined;
    receivedBody = undefined;
    handlerError = undefined;
    rows = new Set();
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    mediaRoot = await mkdtemp(join(tmpdir(), 'bge-upload-interceptor-'));
    staging = new UploadStaging({
      getOrThrow: () => ({ localDiskRoot: mediaRoot }),
    } as unknown as ConfigService);
    await staging.onModuleInit();

    const drop = async (id: string) => {
      rows.delete(id);
      await staging.remove(id);
    };

    uploads = {
      open: jest.fn(async (params: OpenUploadParams) => {
        const id = createId();
        rows.add(id);
        return { id, ...params } as unknown as MediaUpload;
      }),
      discard: jest.fn(drop),
      abandon: jest.fn(drop),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [UploadController],
      providers: [
        { provide: MediaUploadSettings, useValue: { read: jest.fn().mockResolvedValue(limits) } },
        { provide: MediaUploadService, useValue: uploads },
        { provide: UploadStaging, useValue: staging },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      requestArrived = true;
      next();
    });
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
    await rm(mediaRoot, { recursive: true, force: true });
  });

  it("streams the file to its upload's staged file and hands the handler where (#1251)", async () => {
    const body = form(filePart('file', 'image/png', PNG));

    const response = await post('/upload', body);

    expect(response.status).toBe(201);
    expect(received).toMatchObject({ size: PNG.length, staged: PNG.toString('hex') });
    expect(received?.path).toBe(staging.pathFor(received?.uploadId ?? ''));
    expect(uploads.open).toHaveBeenCalledWith(
      expect.objectContaining({ declaredBytes: BigInt(body.length), mimeType: 'image/png', originalName: 'a.png' }),
    );
    expect(caught).toBeUndefined();
  });

  it('takes a file of exactly the size limit (#1251)', async () => {
    const response = await post('/upload', form(filePart('file', 'image/png', Buffer.alloc(LIMIT))));

    expect(response.status).toBe(201);
    expect(received?.size).toBe(LIMIT);
  });

  it('takes the contribution form: one file and three fields (#1251)', async () => {
    const response = await post(
      '/contribute',
      form(
        fieldPart('subjectType', 'Game'),
        fieldPart('subjectId', 'g1'),
        fieldPart('category', 'rulebook'),
        filePart('file', 'image/png', PNG),
      ),
    );

    expect(response.status).toBe(201);
    expect(receivedBody).toEqual({ subjectType: 'Game', subjectId: 'g1', category: 'rulebook' });
  });

  it('refuses a request that does not say how large it is with 411 UPLOAD_LENGTH_REQUIRED, before reading (#1251)', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const client = httpRequest(`${base}/upload`, {
        method: 'POST',
        headers: { ...MULTIPART, 'transfer-encoding': 'chunked' },
      });
      client.on('response', (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      client.on('error', reject);
      client.end(form(filePart('file', 'image/png', PNG)));
    });

    expect(status).toBe(411);
    expect(caught).toMatchObject({ code: 'UPLOAD_LENGTH_REQUIRED' });
    expect(uploads.open).not.toHaveBeenCalled();
  });

  it('refuses a request longer than the file limit allows with 413 UPLOAD_TOO_LARGE, before reading (#1251)', async () => {
    const response = await post(
      '/upload',
      form(filePart('file', 'image/png', Buffer.alloc(LIMIT + MULTIPART_OVERHEAD_ALLOWANCE))),
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual(
      onTheWire(errorEnvelope(413, t('errors.upload.too_large', { maxBytes: LIMIT }), { code: 'UPLOAD_TOO_LARGE' })),
    );
    expect(uploads.open).not.toHaveBeenCalled();
  });

  it('refuses a file one byte over the limit with 413 UPLOAD_TOO_LARGE, and leaves nothing staged (#1251)', async () => {
    const response = await post('/upload', form(filePart('file', 'image/png', Buffer.alloc(LIMIT + 1))));

    expect(response.status).toBe(413);
    expect(caught).toMatchObject({ code: 'UPLOAD_TOO_LARGE' });
    expect(received).toBeUndefined();
    await expect(staged()).resolves.toEqual([]);
    expect(rows.size).toBe(0);
  });

  // The field comes after the file, so the file is already staged when the
  // form is refused: multer hands it back to be dropped.
  it('refuses a field on the upload route with 400 UPLOAD_TOO_MANY_FIELDS, dropping the staged file (#1251)', async () => {
    const response = await post('/upload', form(filePart('file', 'image/png', PNG), fieldPart('extra', 'x')));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual(
      onTheWire(errorEnvelope(400, t('errors.upload.too_many_fields', { max: 0 }), { code: 'UPLOAD_TOO_MANY_FIELDS' })),
    );
    expect(uploads.discard).toHaveBeenCalledTimes(1);
    await expect(staged()).resolves.toEqual([]);
    expect(rows.size).toBe(0);
  });

  it('refuses a fourth field on the contribute route with 400 UPLOAD_TOO_MANY_FIELDS (#1251)', async () => {
    const response = await post(
      '/contribute',
      form(fieldPart('a', '1'), fieldPart('b', '2'), fieldPart('c', '3'), fieldPart('d', '4')),
    );

    expect(response.status).toBe(400);
    expect(caught).toMatchObject({ code: 'UPLOAD_TOO_MANY_FIELDS' });
  });

  it('refuses a field longer than 1 KiB with 413 UPLOAD_FIELD_TOO_LARGE (#1251)', async () => {
    const response = await post(
      '/contribute',
      form(fieldPart('category', 'x'.repeat(2048)), filePart('file', 'image/png', PNG)),
    );

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual(
      onTheWire(errorEnvelope(413, t('errors.upload.field_too_large'), { code: 'UPLOAD_FIELD_TOO_LARGE' })),
    );
    expect(uploads.open).not.toHaveBeenCalled();
  });

  it('refuses a second file with 400 UPLOAD_INVALID, dropping the first (#1251)', async () => {
    const response = await post(
      '/upload',
      form(filePart('file', 'image/png', PNG), filePart('file', 'image/png', PNG)),
    );

    expect(response.status).toBe(400);
    expect(caught).toMatchObject({ code: 'UPLOAD_INVALID' });
    await expect(staged()).resolves.toEqual([]);
  });

  it.each<[name: string, body: Buffer, headers: Record<string, string>, parserText: string]>([
    ['a body cut off mid-file', filePart('file', 'image/png', PNG), MULTIPART, 'Unexpected end of form'],
    [
      'a malformed part header',
      Buffer.from(`--BGE\r\nContent Disposition\r\n\r\nx${FORM_END}`),
      MULTIPART,
      'Malformed part header',
    ],
    [
      'a multipart body with no boundary',
      form(filePart('file', 'image/png', PNG)),
      { 'content-type': 'multipart/form-data' },
      'Boundary not found',
    ],
    ['a file in another field', form(filePart('other', 'image/png', PNG)), MULTIPART, 'Unexpected file field'],
  ])('answers %s with 400 UPLOAD_INVALID, leaving nothing staged (#1251)', async (_name, sent, headers, parserText) => {
    const response = await post('/upload', sent, headers);
    const body = await response.text();

    expect(response.status).toBe(400);
    expect(JSON.parse(body)).toEqual(
      onTheWire(errorEnvelope(400, t('errors.upload.invalid'), { code: 'UPLOAD_INVALID' })),
    );
    expect(((caught as Error).cause as Error).message).toContain(parserText);
    expect(body).not.toContain(parserText);
    expect(received).toBeUndefined();
    await expect(staged()).resolves.toEqual([]);
    expect(rows.size).toBe(0);
  });

  it('leaves the 415 for a type the server does not take as it is, opening nothing (#1251)', async () => {
    const response = await post('/upload', form(filePart('file', 'text/html', Buffer.from('<p>'))));

    expect(response.status).toBe(415);
    expect(caught).toBeInstanceOf(UnsupportedMediaTypeException);
    expect(uploads.open).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it("passes the upload's own refusal on unchanged, with nothing staged (#1251)", async () => {
    const refusal = new CodedHttpException(
      Http.Conflict,
      'UPLOAD_TOO_MANY_OPEN',
      t('errors.upload.too_many_open', { max: 3 }),
    );
    uploads.open.mockRejectedValue(refusal);

    const response = await post('/upload', form(filePart('file', 'image/png', PNG)));

    expect(response.status).toBe(409);
    expect(caught).toBe(refusal);
    await expect(staged()).resolves.toEqual([]);
  });

  // A failure of the server's own is not the client's bad request.
  it('passes a failure to open the upload on as it is, not as UPLOAD_INVALID (#1251)', async () => {
    const failure = new Error('database down');
    uploads.open.mockRejectedValue(failure);

    const response = await post('/upload', form(filePart('file', 'image/png', PNG)));

    expect(response.status).toBe(500);
    expect(caught).toBe(failure);
  });

  it('drops the upload, row and staged file, when the client leaves mid-file (#1251)', async () => {
    const client = httpRequest(`${base}/upload`, {
      method: 'POST',
      headers: { ...MULTIPART, 'content-length': 2000 },
    });
    client.on('error', () => undefined);
    client.write(filePart('file', 'image/png', PNG));
    await until(() => requestArrived && rows.size === 1);

    client.destroy();

    await until(async () => rows.size === 0 && (await staged()).length === 0);
    expect(uploads.discard).toHaveBeenCalledTimes(1);
  });

  it("abandons the upload before the handler's error goes out (#1251)", async () => {
    handlerError = new BadRequestException('kept');

    const response = await post('/upload', form(filePart('file', 'image/png', PNG)));

    expect(response.status).toBe(400);
    expect(caught).toBe(handlerError);
    expect(uploads.abandon).toHaveBeenCalledWith(received?.uploadId);
    await expect(staged()).resolves.toEqual([]);
  });

  it('keeps the response the handler gave when abandoning fails (#1251)', async () => {
    handlerError = new BadRequestException('kept');
    uploads.abandon.mockRejectedValue(new Error('database down'));

    const response = await post('/upload', form(filePart('file', 'image/png', PNG)));

    expect(response.status).toBe(400);
    expect(caught).toBe(handlerError);
  });

  it('leaves a finished upload alone (#1251)', async () => {
    await post('/upload', form(filePart('file', 'image/png', PNG)));

    expect(uploads.abandon).not.toHaveBeenCalled();
    expect(uploads.discard).not.toHaveBeenCalled();
  });
});

describe('toUploadRefusal (#1251)', () => {
  const max = BigInt(LIMIT);

  it.each<[code: string, status: number, errorCode: string]>([
    ['LIMIT_FIELD_COUNT', Http.BadRequest, 'UPLOAD_TOO_MANY_FIELDS'],
    ['LIMIT_PART_COUNT', Http.BadRequest, 'UPLOAD_TOO_MANY_PARTS'],
    ['LIMIT_FIELD_VALUE', Http.PayloadTooLarge, 'UPLOAD_FIELD_TOO_LARGE'],
    ['LIMIT_FILE_SIZE', Http.PayloadTooLarge, 'UPLOAD_TOO_LARGE'],
    ['LIMIT_FILE_COUNT', Http.BadRequest, 'UPLOAD_INVALID'],
    ['LIMIT_FIELD_KEY', Http.BadRequest, 'UPLOAD_INVALID'],
    ['LIMIT_UNEXPECTED_FILE', Http.BadRequest, 'UPLOAD_INVALID'],
  ])('answers multer %s with %d %s, keeping it as the cause', (code, status, errorCode) => {
    const error = new MulterError(code as MulterError['code']);

    const refusal = toUploadRefusal(error, 'upload', max) as CodedHttpException;

    expect(refusal).toBeInstanceOf(CodedHttpException);
    expect(refusal.getStatus()).toBe(status);
    expect(refusal.code).toBe(errorCode);
    expect(refusal.cause).toBe(error);
  });

  it("names the route's field limit in UPLOAD_TOO_MANY_FIELDS", () => {
    const refusal = toUploadRefusal(new MulterError('LIMIT_FIELD_COUNT'), 'contribute', max) as CodedHttpException;

    expect(JSON.stringify(refusal.getResponse())).toContain(`"max":${UPLOAD_ROUTE_LIMITS.contribute.fields}`);
  });

  it('answers a parser or request error with 400 UPLOAD_INVALID', () => {
    const error = new Error('Unexpected end of form');

    expect(toUploadRefusal(error, 'upload', max)).toMatchObject({ code: 'UPLOAD_INVALID', cause: error });
  });

  it('passes an HttpException through unchanged', () => {
    const error = new ConflictException('x');

    expect(toUploadRefusal(error, 'upload', max)).toBe(error);
  });
});
