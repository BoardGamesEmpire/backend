import { AuditContextService } from '@bge/actor-context';
import type { ArgumentsHost, ExceptionFilter, INestApplication } from '@nestjs/common';
import {
  BadRequestException,
  Catch,
  Controller,
  HttpException,
  Module,
  Post,
  UploadedFile,
  UseFilters,
  UseInterceptors,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MulterError } from 'multer';
import { I18nService } from 'nestjs-i18n';
import type { AddressInfo } from 'node:net';
import { MediaFileInterceptor } from './interceptors/media-file.interceptor';
import { MulterExceptionFilter } from './multer-exception.filter';

// A limit a few bytes long, so the over-limit request arrives whole before the
// server answers it.
jest.mock('./media-mime.policy', () => ({ ...jest.requireActual('./media-mime.policy'), MAX_UPLOAD_BYTES: 12 }));

const PNG = Buffer.from('\x89PNG\r\n\x1a\n');

let seen: { file?: { size: number } } | undefined;

/** Stands in for the app's global filters: it sends the body as thrown. */
class EchoFilter implements ExceptionFilter {
  catch(error: Error, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse();
    if (error instanceof HttpException) {
      response.status(error.getStatus()).json(error.getResponse());
    } else {
      response.status(500).json({ name: error.name });
    }
  }
}
Catch()(EchoFilter);

class UploadController {
  take(file?: { size: number }) {
    seen = { file };
    if (!file) {
      throw new BadRequestException('no file');
    }

    return { ok: true };
  }
}

// This lib's spec tsconfig does not enable decorator syntax, so the route is
// decorated by calling the decorators.
const takeDescriptor = Object.getOwnPropertyDescriptor(UploadController.prototype, 'take') as PropertyDescriptor;
Controller('media')(UploadController);
UseFilters(MulterExceptionFilter)(UploadController);
Post()(UploadController.prototype, 'take', takeDescriptor);
UseInterceptors(MediaFileInterceptor)(UploadController.prototype, 'take', takeDescriptor);
UploadedFile()(UploadController.prototype, 'take', 0);

describe('MediaFileInterceptor and MulterExceptionFilter over HTTP (#1605)', () => {
  let app: INestApplication;
  let url: string;
  let filterCatch: jest.SpyInstance;
  // The causes of the refusals the filter answered: what the log would see.
  const logged = () => filterCatch.mock.calls.map(([refused]) => (refused as Error).cause);

  const post = (body: FormData | string, contentType?: string) =>
    fetch(url, { method: 'POST', body, headers: contentType ? { 'content-type': contentType } : undefined });
  const fileForm = (bytes: Buffer, type = 'image/png', field = 'file') => {
    const form = new FormData();
    form.append(field, new Blob([new Uint8Array(bytes)], { type }), 'a.png');
    return form;
  };

  beforeEach(async () => {
    seen = undefined;
    filterCatch = jest.spyOn(MulterExceptionFilter.prototype, 'catch');
    class TestModule {}
    Module({
      controllers: [UploadController],
      providers: [
        // Echo the key back so the assertions name the catalog entry, never multer's English.
        { provide: I18nService, useValue: { translate: (key: string) => `t:${key}` } },
        { provide: AuditContextService, useValue: { getLocale: () => 'en' } },
      ],
    })(TestModule);
    const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.useGlobalFilters(new EchoFilter());
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/media`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await app.close();
  });

  it('hands the handler a file within the limit (#1605)', async () => {
    const response = await post(fileForm(PNG));

    expect(response.status).toBe(201);
    expect(seen?.file?.size).toBe(PNG.length);
  });

  it('answers a file over the limit 413 MEDIA_UPLOAD_TOO_LARGE with catalog copy (#1605)', async () => {
    const response = await post(fileForm(Buffer.concat([PNG, PNG])));

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({
      statusCode: 413,
      error: 'Payload Too Large',
      message: 't:errors.upload.too_large',
      code: 'MEDIA_UPLOAD_TOO_LARGE',
    });
    expect(logged()).toEqual([expect.any(MulterError)]);
    expect(seen).toBeUndefined();
  });

  const invalidUpload =
    'answers $refusal 400 MEDIA_UPLOAD_INVALID, keeping the parser\'s "$parser" as the cause (#1605)';
  it.each([
    {
      refusal: 'a file in another field',
      parser: 'Unexpected file field',
      send: () => post(fileForm(PNG, 'image/png', 'zz')),
    },
    {
      refusal: 'a body cut off before its closing boundary',
      parser: 'Unexpected end of form',
      send: () =>
        post(
          '--B\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\nPNG',
          'multipart/form-data; boundary=B',
        ),
    },
    {
      refusal: 'a malformed part header',
      parser: 'Malformed part header',
      send: () => post('--B\r\nContent-Disposition form-data\r\n\r\nx\r\n--B--\r\n', 'multipart/form-data; boundary=B'),
    },
    {
      refusal: 'no boundary in the content type',
      parser: 'Boundary not found',
      send: () => post('--B\r\n\r\n--B--\r\n', 'multipart/form-data'),
    },
    {
      refusal: 'multipart/mixed, which Nest answers 415',
      parser: 'Unsupported content type',
      send: () =>
        post('--B\r\nContent-Disposition: form-data; name="a"\r\n\r\nx\r\n--B--\r\n', 'multipart/mixed; boundary=B'),
    },
  ])(invalidUpload, async ({ parser, send }) => {
    const response = await send();

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      message: 't:errors.upload.invalid',
      code: 'MEDIA_UPLOAD_INVALID',
    });
    expect(logged()).toEqual([expect.objectContaining({ message: expect.stringContaining(parser) })]);
    expect(seen).toBeUndefined();
  });

  it("leaves the fileFilter's 415 for a disallowed media type unchanged (#1605)", async () => {
    const response = await post(fileForm(PNG, 'image/svg+xml'));

    expect(response.status).toBe(415);
    expect(await response.json()).toMatchObject({
      key: 'errors.media_object.unsupported_type',
      args: { mimeType: 'image/svg+xml' },
    });
    expect(logged()).toEqual([]);
  });

  it("leaves the handler's own refusal unchanged (#1605)", async () => {
    const response = await post(new FormData());

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: 'no file' });
    expect(logged()).toEqual([]);
  });
});
