import type { MediaUpload } from '@bge/database';
import { Action, MediaUploadProtocol, ResourceType } from '@bge/database';
import { CodedHttpException } from '@bge/i18n';
import { AbilityService } from '@bge/permissions';
import type { MockAbilityService } from '@bge/testing';
import { createMockAbilityService, MOCK_ACTING_USER_ID } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Http } from '@status/codes';
import type { Request, Response } from 'express';
import { I18nValidationException } from 'nestjs-i18n';
import { MediaUploadService } from '../upload/media-upload.service';
import { TusUploadController } from './tus-upload.controller';
import { TusUploadServer } from './tus-upload.server';

const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');
const NOW = new Date('2026-12-18T12:00:00Z');
const EXPIRES = new Date('2026-12-19T12:00:00Z');

function uploadRow(overrides: Partial<MediaUpload> = {}): MediaUpload {
  return {
    id: 'upload1',
    uploaderId: MOCK_ACTING_USER_ID,
    protocol: MediaUploadProtocol.Tus,
    declaredBytes: 300000n,
    mimeType: 'image/png',
    originalName: 'cat.png',
    contributeSubjectType: null,
    contributeSubjectId: null,
    contributeCategory: null,
    targetDriverSlug: null,
    targetDriverKey: null,
    tusUpload: null,
    expiresAt: EXPIRES,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function requestWith(headers: Record<string, string>): Request {
  return { headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) } as Request;
}

/** A Node response as far as the route uses it: headers, and the status tus answered with. */
function response(statusCode = 201) {
  const headers = new Map<string, string>();
  const res = {
    statusCode,
    setHeader: jest.fn((name: string, value: string) => headers.set(name.toLowerCase(), value)),
  };

  return { res: res as unknown as Response, headers, raw: res };
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => error,
  );
}

function codeOf(error: unknown): unknown {
  return error instanceof CodedHttpException ? error.getResponse() : error;
}

describe('TusUploadController (#62)', () => {
  let controller: TusUploadController;
  let ability: MockAbilityService;
  let uploads: { abandon: jest.Mock; findOwn: jest.Mock; open: jest.Mock };
  let tus: { handle: jest.Mock; touch: jest.Mock };

  beforeEach(async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    ability = createMockAbilityService();
    ability.getCurrentAbilities.mockReturnValue([{ can: jest.fn().mockReturnValue(true) }] as never);
    uploads = {
      open: jest.fn().mockResolvedValue(uploadRow()),
      findOwn: jest.fn().mockResolvedValue(uploadRow()),
      abandon: jest.fn().mockResolvedValue(undefined),
    };
    tus = { handle: jest.fn().mockResolvedValue(undefined), touch: jest.fn().mockResolvedValue(EXPIRES) };

    const module = await Test.createTestingModule({
      controllers: [TusUploadController],
      providers: [
        { provide: AbilityService, useValue: ability },
        { provide: MediaUploadService, useValue: uploads },
        { provide: TusUploadServer, useValue: tus },
      ],
    }).compile();

    controller = module.get(TusUploadController);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const pngMetadata = `filename ${b64('cat.png')},filetype ${b64('image/png')}`;

  describe('POST (creating an upload)', () => {
    it('opens a tus upload for the declared length and type, sets its expiry, then hands the request to tus', async () => {
      const req = requestWith({ 'Upload-Length': '300000', 'Upload-Metadata': pngMetadata });
      const { res, headers } = response();

      await controller.create(req, res);

      expect(uploads.open).toHaveBeenCalledWith({
        protocol: MediaUploadProtocol.Tus,
        declaredBytes: 300000n,
        mimeType: 'image/png',
        originalName: 'cat.png',
        contribution: undefined,
      });
      expect(headers.get('upload-expires')).toBe(EXPIRES.toUTCString());
      expect(tus.handle).toHaveBeenCalledWith(req, res, uploadRow());
      expect(uploads.abandon).not.toHaveBeenCalled();
    });

    it.each([
      ['no Upload-Length', { 'Upload-Metadata': pngMetadata }],
      ['Upload-Defer-Length', { 'Upload-Defer-Length': '1', 'Upload-Metadata': pngMetadata }],
      ['an Upload-Length that is not a number', { 'Upload-Length': 'lots', 'Upload-Metadata': pngMetadata }],
    ])('refuses %s with UPLOAD_LENGTH_REQUIRED before opening anything', async (_case, headers) => {
      const error = await refusal(controller.create(requestWith(headers), response().res));

      expect(codeOf(error)).toMatchObject({ statusCode: Http.BadRequest, code: 'UPLOAD_LENGTH_REQUIRED' });
      expect(uploads.open).not.toHaveBeenCalled();
    });

    it('refuses metadata without a filetype with UPLOAD_METADATA_INVALID', async () => {
      const req = requestWith({ 'Upload-Length': '10', 'Upload-Metadata': `filename ${b64('cat.png')}` });

      const error = await refusal(controller.create(req, response().res));

      expect(codeOf(error)).toMatchObject({ statusCode: Http.BadRequest, code: 'UPLOAD_METADATA_INVALID' });
      expect(uploads.open).not.toHaveBeenCalled();
    });

    it('hands an Upload-Concat request to tus unopened, which answers that it is not supported', async () => {
      const req = requestWith({ 'Upload-Concat': 'partial', 'Upload-Length': '10' });
      const { res } = response(501);

      await controller.create(req, res);

      expect(uploads.open).not.toHaveBeenCalled();
      expect(tus.handle).toHaveBeenCalledWith(req, res);
    });

    it('opens a contribution from the metadata, validated as the multipart form is', async () => {
      const req = requestWith({
        'Upload-Length': '10',
        'Upload-Metadata': `${pngMetadata},contributeSubjectType ${b64('Game')},contributeSubjectId ${b64('g1')},contributeCategory ${b64('box')}`,
      });

      await controller.create(req, response().res);

      expect(uploads.open).toHaveBeenCalledWith(
        expect.objectContaining({ contribution: { subjectType: ResourceType.Game, subjectId: 'g1', category: 'box' } }),
      );
    });

    it('refuses a contribution to a subject type that takes none with the usual validation 400', async () => {
      const req = requestWith({
        'Upload-Length': '10',
        'Upload-Metadata': `${pngMetadata},contributeSubjectType ${b64('Quota')},contributeSubjectId ${b64('q1')}`,
      });

      const error = await refusal(controller.create(req, response().res));

      expect(error).toBeInstanceOf(I18nValidationException);
      expect(uploads.open).not.toHaveBeenCalled();
    });

    it('refuses a contribution with 403 when the actor may not contribute', async () => {
      const can = jest.fn(
        (action: Action, subject: ResourceType) =>
          !(action === Action.create && subject === ResourceType.MediaContribution),
      );
      ability.getCurrentAbilities.mockReturnValue([{ can }] as never);
      const req = requestWith({
        'Upload-Length': '10',
        'Upload-Metadata': `${pngMetadata},contributeSubjectType ${b64('Game')},contributeSubjectId ${b64('g1')}`,
      });

      const error = await refusal(controller.create(req, response().res));

      expect(codeOf(error)).toMatchObject({ statusCode: Http.Forbidden, code: 'UPLOAD_FORBIDDEN' });
      expect(uploads.open).not.toHaveBeenCalled();
    });

    it('drops the upload it opened when tus refuses the request, so it holds no slot (#62)', async () => {
      const req = requestWith({ 'Upload-Length': '300000', 'Upload-Metadata': pngMetadata });
      const { res } = response(400);

      await controller.create(req, res);

      expect(uploads.abandon).toHaveBeenCalledWith('upload1');
    });
  });

  describe('HEAD, PATCH and DELETE (resuming an upload)', () => {
    const resumeRoutes = [
      ['HEAD', (c: TusUploadController, req: Request, res: Response) => c.status('upload1', req, res)],
      ['PATCH', (c: TusUploadController, req: Request, res: Response) => c.append('upload1', req, res)],
      ['DELETE', (c: TusUploadController, req: Request, res: Response) => c.terminate('upload1', req, res)],
    ] as const;

    it.each(resumeRoutes)("%s hands the actor's own upload to tus", async (_method, route) => {
      const req = requestWith({});
      const { res } = response(204);

      await route(controller, req, res);

      expect(uploads.findOwn).toHaveBeenCalledWith('upload1');
      expect(tus.handle).toHaveBeenCalledWith(req, res, uploadRow());
    });

    it.each(resumeRoutes)(
      '%s answers an expired upload the sweep has not reached yet as a missing one',
      async (_m, route) => {
        uploads.findOwn.mockResolvedValue(uploadRow({ expiresAt: NOW }));

        const error = await refusal(route(controller, requestWith({}), response().res));

        expect(codeOf(error)).toMatchObject({ statusCode: Http.NotFound, code: 'UPLOAD_NOT_FOUND' });
        expect(tus.handle).not.toHaveBeenCalled();
      },
    );

    it.each(resumeRoutes)('%s answers a multipart upload in progress as a missing one', async (_m, route) => {
      uploads.findOwn.mockResolvedValue(uploadRow({ protocol: MediaUploadProtocol.Multipart }));

      const error = await refusal(route(controller, requestWith({}), response().res));

      expect(codeOf(error)).toMatchObject({ code: 'UPLOAD_NOT_FOUND' });
      expect(tus.handle).not.toHaveBeenCalled();
    });

    it.each(resumeRoutes)("%s passes on findOwn's refusal of another user's upload", async (_m, route) => {
      const notFound = new CodedHttpException(Http.NotFound, 'UPLOAD_NOT_FOUND', {
        key: 'errors.upload.not_found',
      } as never);
      uploads.findOwn.mockRejectedValue(notFound);

      await expect(route(controller, requestWith({}), response().res)).rejects.toBe(notFound);
      expect(tus.handle).not.toHaveBeenCalled();
    });

    it('PATCH keeps the upload open before tus reads a byte, and answers with the new expiry', async () => {
      const order: string[] = [];
      const later = new Date('2026-12-19T13:00:00Z');
      tus.touch.mockImplementation(async () => {
        order.push('touch');
        return later;
      });
      tus.handle.mockImplementation(async () => {
        order.push('handle');
      });
      const { res, headers } = response(204);

      await controller.append('upload1', requestWith({}), res);

      expect(order).toEqual(['touch', 'handle']);
      expect(tus.touch).toHaveBeenCalledWith('upload1');
      expect(headers.get('upload-expires')).toBe(later.toUTCString());
    });

    it("HEAD answers with the upload's expiry and doesn't extend it", async () => {
      const { res, headers } = response(200);

      await controller.status('upload1', requestWith({}), res);

      expect(tus.touch).not.toHaveBeenCalled();
      expect(headers.get('upload-expires')).toBe(EXPIRES.toUTCString());
    });

    it('DELETE refuses an upload already being finished with UPLOAD_ALREADY_FINISHING', async () => {
      uploads.findOwn.mockResolvedValue(uploadRow({ targetDriverSlug: 'local', targetDriverKey: 'users/u/upload1' }));

      const error = await refusal(controller.terminate('upload1', requestWith({}), response().res));

      expect(codeOf(error)).toMatchObject({ statusCode: Http.Conflict, code: 'UPLOAD_ALREADY_FINISHING' });
      expect(tus.handle).not.toHaveBeenCalled();
    });
  });
});
