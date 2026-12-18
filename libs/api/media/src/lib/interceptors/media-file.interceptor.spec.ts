import { CodedHttpException, errorEnvelope, t } from '@bge/i18n';
import type { ArgumentsHost, ExceptionFilter, INestApplication } from '@nestjs/common';
import {
  BadRequestException,
  Catch,
  Controller,
  HttpException,
  Logger,
  Post,
  Req,
  UnsupportedMediaTypeException,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MAX_MULTIPART_UPLOAD_BYTES } from '../media-mime.policy';
import { MediaFileInterceptor } from './media-file.interceptor';

const MULTIPART = { 'content-type': 'multipart/form-data; boundary=BGE' };
const FORM_END = '\r\n--BGE--\r\n';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const part = (field: string, mimeType: string, bytes: Buffer) =>
  Buffer.concat([
    Buffer.from(
      `--BGE\r\nContent-Disposition: form-data; name="${field}"; filename="a"\r\nContent-Type: ${mimeType}\r\n\r\n`,
    ),
    bytes,
  ]);

const form = (field: string, mimeType: string, bytes: Buffer) =>
  Buffer.concat([part(field, mimeType, bytes), Buffer.from(FORM_END)]);

/** A message marker as it travels: the marker is rendered at the edge, which isn't under test here. */
const onTheWire = (body: unknown): unknown => JSON.parse(JSON.stringify(body));

const until = async (met: () => boolean) => {
  const deadline = Date.now() + 2000;
  while (!met()) {
    if (Date.now() > deadline) {
      throw new Error('waited too long');
    }

    await new Promise((r) => setTimeout(r, 1));
  }
};

let caught: unknown;
let requestArrived = false;
/** The memory-storage file this interceptor hands on; this spec goes with the interceptor in #1251's move to staging. */
interface UploadedMediaFile {
  buffer: Buffer;
  mimetype: string;
  originalname: string;
  size: number;
}

let received: UploadedMediaFile | undefined;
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
  take(req: { file?: UploadedMediaFile }) {
    received = req.file;
    if (handlerError) {
      throw handlerError;
    }

    return { ok: true };
  }
}

// This lib's spec tsconfig does not enable decorator syntax, so the route is
// decorated by calling the decorators.
const takeDescriptor = Object.getOwnPropertyDescriptor(UploadController.prototype, 'take') as PropertyDescriptor;
Controller('upload')(UploadController);
UseFilters(RecordingFilter)(UploadController);
Post()(UploadController.prototype, 'take', takeDescriptor);
UseInterceptors(MediaFileInterceptor)(UploadController.prototype, 'take', takeDescriptor);
Req()(UploadController.prototype, 'take', 0);

describe('MediaFileInterceptor (#1605)', () => {
  let app: INestApplication;
  let url: string;
  let warn: jest.SpyInstance;

  const post = (body: Buffer, headers: Record<string, string> = MULTIPART) =>
    fetch(url, { method: 'POST', headers, body: new Uint8Array(body) });

  beforeEach(async () => {
    caught = undefined;
    requestArrived = false;
    received = undefined;
    handlerError = undefined;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const moduleRef = await Test.createTestingModule({ controllers: [UploadController] }).compile();
    app = moduleRef.createNestApplication();
    app.use((_req: unknown, _res: unknown, next: () => void) => {
      requestArrived = true;
      next();
    });
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/upload`;
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  it('hands the handler a valid file (#1605)', async () => {
    const response = await post(form('file', 'image/png', PNG));

    expect(response.status).toBe(201);
    expect(received?.mimetype).toBe('image/png');
    expect(received?.buffer).toEqual(PNG);
    expect(caught).toBeUndefined();
  });

  it('takes a file of exactly the size limit (#1605)', async () => {
    const response = await post(form('file', 'image/png', Buffer.alloc(MAX_MULTIPART_UPLOAD_BYTES)));

    expect(response.status).toBe(201);
    expect(received?.size).toBe(MAX_MULTIPART_UPLOAD_BYTES);
  });

  it('answers a file over the size limit with 413 UPLOAD_TOO_LARGE, naming the limit (#1605)', async () => {
    const response = await post(form('file', 'image/png', Buffer.alloc(MAX_MULTIPART_UPLOAD_BYTES + 1)));
    const body = await response.text();

    expect(response.status).toBe(413);
    expect(JSON.parse(body)).toEqual(
      onTheWire(
        errorEnvelope(413, t('errors.upload.too_large', { maxBytes: MAX_MULTIPART_UPLOAD_BYTES }), {
          code: 'UPLOAD_TOO_LARGE',
        }),
      ),
    );
    expect((caught as Error).cause).toMatchObject({ code: 'LIMIT_FILE_SIZE', message: 'File too large' });
    expect(body).not.toContain('File too large');
    expect(warn).not.toHaveBeenCalled();
    expect(received).toBeUndefined();
  });

  it.each<[name: string, body: Buffer, headers: Record<string, string>, parserText: string]>([
    ['a body cut off mid-file', part('file', 'image/png', PNG), MULTIPART, 'Unexpected end of form'],
    [
      'a body cut off in its closing boundary',
      Buffer.concat([part('file', 'image/png', PNG), Buffer.from('\r\n--BGE')]),
      MULTIPART,
      'Unexpected end of form',
    ],
    [
      'a malformed part header',
      Buffer.from(`--BGE\r\nContent Disposition\r\n\r\nx${FORM_END}`),
      MULTIPART,
      'Malformed part header',
    ],
    [
      'a multipart body with no boundary',
      form('file', 'image/png', PNG),
      { 'content-type': 'multipart/form-data' },
      'Boundary not found',
    ],
    [
      'multipart/mixed',
      form('file', 'image/png', PNG),
      { 'content-type': 'multipart/mixed; boundary=BGE' },
      'Unsupported content type',
    ],
    ['a file in another field', form('other', 'image/png', PNG), MULTIPART, 'Unexpected file field'],
  ])('answers %s with 400 UPLOAD_INVALID (#1605)', async (_name, sent, headers, parserText) => {
    const response = await post(sent, headers);
    const body = await response.text();

    expect(response.status).toBe(400);
    expect(JSON.parse(body)).toEqual(
      onTheWire(errorEnvelope(400, t('errors.upload.invalid'), { code: 'UPLOAD_INVALID' })),
    );
    expect((caught as Error).cause).not.toBeInstanceOf(HttpException);
    expect(((caught as Error).cause as Error).message).toContain(parserText);
    expect(body).not.toContain(parserText);
    // A string, since nestjs-pino drops an `Error` argument.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(parserText));
    expect(received).toBeUndefined();
  });

  it("takes a client that leaves mid-file as the client's doing (#1605)", async () => {
    const client = httpRequest(url, { method: 'POST', headers: { ...MULTIPART, 'content-length': 1_000_000 } });
    client.on('error', () => undefined);
    client.write(part('file', 'image/png', PNG));
    await until(() => requestArrived);

    client.destroy();

    await until(() => caught !== undefined);
    expect(caught).toBeInstanceOf(CodedHttpException);
    expect(caught).toMatchObject({ code: 'UPLOAD_INVALID', cause: { message: 'Request aborted' } });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('leaves the 415 for a type the server does not take as it is (#1605)', async () => {
    const response = await post(form('file', 'text/html', Buffer.from('<p>')));

    expect(response.status).toBe(415);
    expect(caught).toBeInstanceOf(UnsupportedMediaTypeException);
    expect(await response.json()).toEqual(
      onTheWire(t('errors.media_object.unsupported_type', { mimeType: 'text/html' })),
    );
    expect(warn).not.toHaveBeenCalled();
    expect(received).toBeUndefined();
  });

  it("leaves the handler's own exception as it is, even one with a cause (#1605)", async () => {
    handlerError = new BadRequestException('kept', { cause: new Error('x') });

    const response = await post(form('file', 'image/png', PNG));

    expect(received).toBeDefined();
    expect(response.status).toBe(400);
    expect(caught).toBe(handlerError);
    expect(await response.json()).toMatchObject({ message: 'kept' });
    expect(warn).not.toHaveBeenCalled();
  });
});
