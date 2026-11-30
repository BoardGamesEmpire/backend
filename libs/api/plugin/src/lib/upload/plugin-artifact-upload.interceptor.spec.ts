import { AuditContextService } from '@bge/actor-context';
import { MODULE_OPTIONS_TOKEN, PluginGrantAuthorityService, PluginInstallAuthorityError } from '@bge/plugin';
import { PluginArchiveRefusedError, PluginArtifactTooLargeError } from '@bge/plugin-artifacts';
import { PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES } from '@boardgamesempire/plugin-manifest';
import type { ArgumentsHost, ExceptionFilter, INestApplication } from '@nestjs/common';
import { Body, Catch, Controller, Logger, Module, Post, Req, UseFilters, UseInterceptors } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MulterError } from 'multer';
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginArtifactUploadInvalidError } from './plugin-artifact-upload-invalid.error';
import { PluginArtifactUploadInterceptor, transformUploadError } from './plugin-artifact-upload.interceptor';
import type { PluginArtifactUploadedFile } from './plugin-artifact-upload.storage';
import { markUploadStorageFailure, PluginArtifactUploadStorage } from './plugin-artifact-upload.storage';

// The real write stream, behind a mock a test can swap for one that fails.
jest.mock('node:fs', () => {
  const actual = jest.requireActual('node:fs');
  return { ...actual, createWriteStream: jest.fn(actual.createWriteStream) };
});

const actualFs = jest.requireActual<typeof import('node:fs')>('node:fs');

const GZIP = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02]);

const MULTIPART = { 'content-type': 'multipart/form-data; boundary=BGE' };
const FILE_PART = '--BGE\r\nContent-Disposition: form-data; name="file"; filename="a.tgz"\r\n\r\n';
const FILE_REST = Buffer.alloc(100);
const FORM_END = '\r\n--BGE--\r\n';

/** A body's bytes, each piece after the first sent `delayMs` after the one before it. */
async function* inPieces(delayMs: number, ...pieces: (Buffer | string)[]): AsyncGenerator<Buffer> {
  for (const [index, piece] of pieces.entries()) {
    if (index > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }

    yield Buffer.from(piece);
  }
}

const until = async (met: () => boolean) => {
  const deadline = Date.now() + 2000;
  while (!met()) {
    if (Date.now() > deadline) {
      throw new Error('waited too long');
    }

    await new Promise((r) => setTimeout(r, 1));
  }
};

let caught: Error | undefined;

let seen: { body?: unknown; existedInHandler?: boolean; file?: PluginArtifactUploadedFile } = {};
let handlerFails = false;
let handlerReplacesFileWithDirectory = false;
let storedFileBecomesDirectory = false;

/** Makes a path that cannot be removed as a file: rm refuses a directory, even as root. */
const replaceWithDirectory = (path: string) => {
  rmSync(path);
  mkdirSync(path);
  writeFileSync(join(path, 'child'), '');
};

class EchoFilter implements ExceptionFilter {
  catch(error: Error, host: ArgumentsHost): void {
    caught = error;
    const response = host.switchToHttp().getResponse();
    const status = (error as { getStatus?: () => number }).getStatus?.() ?? 500;
    response.status(status).json({ name: error.name, message: error.message });
  }
}
Catch()(EchoFilter);

class UploadController {
  take(req: { file?: PluginArtifactUploadedFile }, body: unknown) {
    seen = { file: req.file, body, existedInHandler: req.file ? existsSync(req.file.path) : undefined };
    if (handlerFails) {
      throw new Error('handler failed');
    }

    if (handlerReplacesFileWithDirectory && req.file) {
      replaceWithDirectory(req.file.path);
    }

    return { ok: true };
  }
}

// This lib's spec tsconfig does not enable decorator syntax, so the route is
// decorated by calling the decorators.
const takeDescriptor = Object.getOwnPropertyDescriptor(UploadController.prototype, 'take') as PropertyDescriptor;
Controller('upload')(UploadController);
UseFilters(EchoFilter)(UploadController);
Post()(UploadController.prototype, 'take', takeDescriptor);
UseInterceptors(PluginArtifactUploadInterceptor)(UploadController.prototype, 'take', takeDescriptor);
Req()(UploadController.prototype, 'take', 0);
Body()(UploadController.prototype, 'take', 1);

describe('PluginArtifactUploadInterceptor (#1094)', () => {
  let app: INestApplication;
  let root: string;
  let url: string;
  let isServerAdmin: jest.Mock;
  /** One per file the storage took, settled once the storage is done with it: multer can answer sooner. */
  let stored: Promise<void>[];
  const incoming = () => (existsSync(join(root, '.incoming')) ? readdirSync(join(root, '.incoming')) : []);

  const post = (form: FormData) => fetch(url, { method: 'POST', body: form });
  const postRaw = (body: AsyncIterable<Buffer> | Buffer, headers: Record<string, string> = MULTIPART) =>
    fetch(url, { method: 'POST', headers, body, duplex: 'half' } as unknown as RequestInit);
  const fileForm = (bytes: Buffer, extra: Record<string, string> = {}) => {
    const form = new FormData();
    for (const [k, v] of Object.entries(extra)) {
      form.append(k, v);
    }

    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/gzip' }), 'a.tgz');
    return form;
  };

  beforeEach(async () => {
    seen = {};
    handlerFails = false;
    handlerReplacesFileWithDirectory = false;
    storedFileBecomesDirectory = false;
    caught = undefined;
    stored = [];
    const { _handleFile: handleFile } = PluginArtifactUploadStorage.prototype;
    jest.spyOn(PluginArtifactUploadStorage.prototype, '_handleFile').mockImplementation(function (
      this: PluginArtifactUploadStorage,
      req,
      file,
      callback,
    ) {
      stored.push(
        new Promise((settled) =>
          handleFile.call(this, req, file, (error, info) => {
            if (storedFileBecomesDirectory && info?.path) {
              replaceWithDirectory(info.path);
            }

            callback(error, info);
            settled();
          }),
        ),
      );
    });
    root = mkdtempSync(join(tmpdir(), 'bge-interceptor-'));
    isServerAdmin = jest.fn().mockResolvedValue(true);
    class TestModule {}
    Module({
      controllers: [UploadController],
      providers: [
        PluginArtifactUploadInterceptor,
        { provide: MODULE_OPTIONS_TOKEN, useValue: { pluginsRoot: root } },
        { provide: PluginGrantAuthorityService, useValue: { isServerAdmin } },
        { provide: AuditContextService, useValue: { getActingUserId: () => 'actor-1' } },
      ],
    })(TestModule);
    const moduleRef = await Test.createTestingModule({ imports: [TestModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    url = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}/upload`;
  });

  afterEach(async () => {
    await app.close();
    await Promise.all(stored);
    jest.restoreAllMocks();
    jest.mocked(createWriteStream).mockReset().mockImplementation(actualFs.createWriteStream);
    rmSync(root, { recursive: true, force: true });
  });

  it('hands the handler the stored file, then removes it after the handler returns (#1094)', async () => {
    const response = await post(fileForm(GZIP, { expectedSha256: 'x' }));

    expect(response.status).toBe(201);
    expect(seen.file?.size).toBe(GZIP.length);
    expect(seen.file?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(seen.existedInHandler).toBe(true);
    expect(seen.body).toEqual({ expectedSha256: 'x' });
    expect(incoming()).toEqual([]);
  });

  it('removes the file when the handler throws (#1094)', async () => {
    handlerFails = true;

    const response = await post(fileForm(GZIP));

    expect(response.status).toBe(500);
    expect(seen.existedInHandler).toBe(true);
    expect(incoming()).toEqual([]);
  });

  it('logs a file it cannot remove instead of throwing, which would end the process (#1094)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    handlerReplacesFileWithDirectory = true;

    const response = await post(fileForm(GZIP));

    expect(response.status).toBe(201);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(seen.file?.path ?? '<no file>'));
    warn.mockRestore();
  });

  it('passes bytes that are not gzip through as PluginArchiveRefusedError and leaves nothing (#1094)', async () => {
    const response = await post(fileForm(Buffer.from('PK\x03\x04')));

    expect(await response.json()).toMatchObject({ name: new PluginArchiveRefusedError('not-gzip').name });
    expect(seen.file).toBeUndefined();
    expect(incoming()).toEqual([]);
  });

  it('lets a JSON request through with no multipart body (#1094)', async () => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ link: 'https://example.com/a.tgz' }),
    });

    expect(response.status).toBe(201);
    expect(seen.file).toBeUndefined();
    expect(seen.body).toEqual({ link: 'https://example.com/a.tgz' });
  });

  it('refuses a second file field as PluginArtifactUploadInvalidError and leaves nothing (#1094)', async () => {
    const form = fileForm(GZIP);
    form.append('other', new Blob([new Uint8Array(GZIP)]), 'b.tgz');

    const response = await post(form);

    expect(await response.json()).toMatchObject({ name: 'PluginArtifactUploadInvalidError' });
    expect(incoming()).toEqual([]);
  });

  describe("telling the client's faults from the server's (#1174)", () => {
    let warn: jest.SpyInstance;

    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });

    const expectRefused = async (response: Response, parserText: string) => {
      const body = await response.text();
      await Promise.all(stored);

      expect(JSON.parse(body)).toMatchObject({ name: 'PluginArtifactUploadInvalidError' });
      expect(body).not.toContain(parserText);
      expect((caught?.cause as Error).message).toContain(parserText);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(parserText));
      expect(seen.file).toBeUndefined();
      expect(incoming()).toEqual([]);
    };

    // An early cut lands before the storage has opened its file, a later one
    // while it writes to it.
    it('refuses a body cut off mid-file, whenever it is (#1174)', async () => {
      for (let delayMs = 0; delayMs < 20; delayMs += 1) {
        warn.mockClear();

        const response = await postRaw(inPieces(delayMs, FILE_PART, GZIP, FILE_REST));

        await expectRefused(response, 'Unexpected end of form');
      }
    });

    it('refuses a body cut off after its file (#1174)', async () => {
      const response = await postRaw(inPieces(0, FILE_PART, GZIP, '\r\n--BGE'));

      await expectRefused(response, 'Unexpected end of form');
    });

    // Multer keeps a failed removal off the error it reports, so only the log has it.
    it.each([
      ['a body cut off after its file', '\r\n--BGE', 1],
      ['a form multer refuses', `\r\n${FILE_PART.replace('"file"', '"other"')}${FORM_END}`, 0],
    ])(
      'logs a stored file it cannot remove after %s, and still refuses the form (#1174)',
      async (_name, rest, read) => {
        storedFileBecomesDirectory = true;

        const response = await postRaw(inPieces(0, FILE_PART, GZIP, rest));

        expect(await response.json()).toMatchObject({ name: 'PluginArtifactUploadInvalidError' });
        const [left] = incoming();
        expect(left).toMatch(/\.tgz$/);
        expect(warn).toHaveBeenCalledTimes(1 + read);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(left));
      },
    );

    it('refuses a malformed part header (#1174)', async () => {
      const response = await postRaw(inPieces(0, '--BGE\r\nContent Disposition\r\n\r\nx', FORM_END));

      await expectRefused(response, 'Malformed part header');
    });

    it('refuses a multipart body with no boundary (#1174)', async () => {
      const response = await postRaw(Buffer.from(FILE_PART + FORM_END), { 'content-type': 'multipart/form-data' });

      await expectRefused(response, 'Boundary not found');
    });

    it('logs no warning for a form multer itself refuses (#1174)', async () => {
      const form = fileForm(GZIP);
      form.append('other', new Blob([new Uint8Array(GZIP)]), 'b.tgz');

      const response = await post(form);

      expect(await response.json()).toMatchObject({ name: 'PluginArtifactUploadInvalidError' });
      expect(caught?.cause).toBeInstanceOf(MulterError);
      expect(warn).not.toHaveBeenCalled();
    });

    it("takes a client that leaves mid-file as the client's doing (#1174)", async () => {
      const client = httpRequest(url, { method: 'POST', headers: { ...MULTIPART, 'content-length': 1_000_000 } });
      client.on('error', () => undefined);
      client.write(FILE_PART);
      client.write(Buffer.concat([GZIP, FILE_REST]));
      await until(() => incoming().length > 0);

      client.destroy();

      await until(() => caught !== undefined);
      await Promise.all(stored);
      expect(caught).toBeInstanceOf(PluginArtifactUploadInvalidError);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(incoming()).toEqual([]);
    });

    it.each([
      ['while the file is arriving', () => inPieces(20, FILE_PART, GZIP, FILE_REST, FORM_END)],
      [
        'once the whole file has arrived',
        () => Buffer.concat([Buffer.from(FILE_PART), GZIP, FILE_REST, Buffer.from(FORM_END)]),
      ],
    ])("does not take a disk that fills %s as the client's doing (#1174)", async (_name, body) => {
      const { close, open } = actualFs;
      const diskFull = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      const write = (...args: unknown[]) => setImmediate(args.at(-1) as (error: Error) => void, diskFull);
      jest
        .mocked(createWriteStream)
        .mockImplementationOnce((path) => actualFs.createWriteStream(path, { fs: { close, open, write } as never }));

      const response = await postRaw(body());

      expect(await response.json()).toEqual({ name: 'Error', message: diskFull.message });
      expect(caught).toBe(diskFull);
      await Promise.all(stored);
      expect(warn).not.toHaveBeenCalled();
      expect(incoming()).toEqual([]);
    });
  });

  it('refuses a user who is not a server admin before multer reads a byte, so nothing reaches .incoming (#1094)', async () => {
    isServerAdmin.mockResolvedValue(false);

    const response = await post(fileForm(GZIP, { sha256: 'x' }));

    expect(await response.json()).toMatchObject({ name: new PluginInstallAuthorityError('actor-1').name });
    expect(isServerAdmin).toHaveBeenCalledWith('actor-1');
    // The storage makes .incoming as the first byte arrives: it never ran.
    expect(existsSync(join(root, '.incoming'))).toBe(false);
    expect(seen).toEqual({});
  });

  it('refuses a JSON request from a user who is not a server admin too (#1094)', async () => {
    isServerAdmin.mockResolvedValue(false);

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/a.tgz' }),
    });

    expect(await response.json()).toMatchObject({ name: 'PluginInstallAuthorityError' });
    expect(seen).toEqual({});
  });

  describe('transformUploadError', () => {
    it("maps multer's size limit to PluginArtifactTooLargeError at the production cap (#1094)", () => {
      const error = transformUploadError(new MulterError('LIMIT_FILE_SIZE', 'file'));

      expect(error).toBeInstanceOf(PluginArtifactTooLargeError);
      expect((error as PluginArtifactTooLargeError).limitBytes).toBe(PLUGIN_ARCHIVE_MAX_COMPRESSED_BYTES);
    });

    it("maps every other multer error to PluginArtifactUploadInvalidError, keeping multer's own (#1094)", () => {
      const multerError = new MulterError('LIMIT_UNEXPECTED_FILE', 'other');

      const error = transformUploadError(multerError);

      expect(error).toBeInstanceOf(PluginArtifactUploadInvalidError);
      expect((error as PluginArtifactUploadInvalidError).name).toBe('PluginArtifactUploadInvalidError');
      // Multer's English message never reaches the client; the filter renders localized copy.
      expect((error as Error).message).not.toContain('Unexpected field');
      expect((error as Error).cause).toBe(multerError);
    });

    it("leaves the storage's own failures unchanged (#1174)", () => {
      const refused = markUploadStorageFailure(new PluginArchiveRefusedError('not-gzip'));
      const diskFull = markUploadStorageFailure(new Error('ENOSPC'));

      expect(transformUploadError(refused)).toBe(refused);
      expect(transformUploadError(diskFull)).toBe(diskFull);
    });

    it.each([new Error('Unexpected end of form'), 'not an error'])(
      'maps anything else (%p) to PluginArtifactUploadInvalidError, keeping it for the log (#1174)',
      (unread) => {
        const error = transformUploadError(unread);

        expect(error).toBeInstanceOf(PluginArtifactUploadInvalidError);
        expect((error as Error).cause).toBe(unread);
      },
    );
  });
});
