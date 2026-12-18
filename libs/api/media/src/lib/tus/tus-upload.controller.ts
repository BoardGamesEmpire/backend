import type { MediaUpload } from '@bge/database';
import { Action, MediaUploadProtocol, ResourceType } from '@bge/database';
import { CodedHttpException, t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import { AbilityService, CheckPolicies, PoliciesGuard } from '@bge/permissions';
import { Controller, Delete, Head, Logger, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import type { Request, Response } from 'express';
import { I18nValidationPipe } from 'nestjs-i18n';
import { ContributeMediaDto } from '../dto';
import { MediaUploadService } from '../upload/media-upload.service';
import { TUS_UPLOAD_ROUTE } from './tus-upload.route';
import { TusUploadServer } from './tus-upload.server';
import { parseUploadMetadata } from './upload-metadata';

const UPLOAD_EXPIRES = 'Upload-Expires';
const DIGITS = /^\d+$/;

/** A request header's first value, as Node may give a repeated one as a list. */
function headerOf(req: Request, name: string): string | undefined {
  const value = req.headers[name];

  return Array.isArray(value) ? value[0] : value;
}

const uploadNotFound = (): CodedHttpException =>
  new CodedHttpException(Http.NotFound, 'UPLOAD_NOT_FOUND', t('errors.upload.not_found'));

/**
 * Resumable uploads over tus 1.0 (#62), for files too large, or connections too
 * unreliable, for one multipart request. POST opens an upload, PATCH sends its
 * bytes from an offset, HEAD asks how many have arrived and DELETE cancels it.
 * The last PATCH finishes it into media, and answers with it.
 *
 * Every route here needs the actor, and each is checked before tus reads the
 * request: POST opens the upload under the same limits and checks as a
 * multipart upload, and the others find the actor's own upload, so an
 * upload's id is never enough on its own to reach it. tus's protocol
 * discovery (OPTIONS) is open to anyone, and is answered ahead of the CORS
 * middleware by `createTusDiscovery`, never by a route.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('media')
@Controller(TUS_UPLOAD_ROUTE)
export class TusUploadController {
  private readonly logger = new Logger(TusUploadController.name);

  /** The global pipe's rules, for the contribution an upload's metadata carries. */
  private readonly validation = new I18nValidationPipe({
    forbidNonWhitelisted: true,
    transform: true,
    whitelist: true,
    validationError: { target: false, value: false },
    transformOptions: { enableImplicitConversion: true },
  });

  constructor(
    private readonly tus: TusUploadServer,
    private readonly uploads: MediaUploadService,
    private readonly ability: AbilityService,
  ) {}

  @ApiOperation({
    summary: 'Start a resumable upload (tus creation)',
    description:
      'Upload-Length is required. Upload-Metadata carries `filename`, `filetype` (required), and to ' +
      'contribute the finished media `contributeSubjectType`, `contributeSubjectId` and ' +
      '`contributeCategory`. Answers 201 with Location and Upload-Expires (#62).',
  })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'No Upload-Length (code UPLOAD_LENGTH_REQUIRED), unreadable Upload-Metadata or no filetype (code ' +
      'UPLOAD_METADATA_INVALID), or an invalid contribution (no code)',
  })
  @ApiResponse({ status: Http.PaymentRequired, description: 'Over the storage quota (code QUOTA_EXCEEDED)' })
  @ApiResponse({ status: Http.Forbidden, description: 'May not contribute media (code UPLOAD_FORBIDDEN)' })
  @ApiResponse({ status: Http.Conflict, description: 'Too many uploads in progress (code UPLOAD_TOO_MANY_OPEN)' })
  @ApiResponse({ status: Http.PayloadTooLarge, description: 'File exceeds the size limit (code UPLOAD_TOO_LARGE)' })
  @ApiResponse({ status: Http.UnsupportedMediaType, description: 'Disallowed media type (no code)' })
  @UseGuards(PoliciesGuard)
  @CheckPolicies((ability) => ability.can(Action.create, ResourceType.MediaObject))
  @Post()
  async create(@Req() req: Request, @Res() res: Response): Promise<void> {
    // tus answers that it doesn't take uploads in parallel parts (501).
    if (headerOf(req, 'upload-concat') !== undefined) {
      return this.tus.handle(req, res);
    }

    const declaredBytes = this.declaredLength(req);
    const metadata = parseUploadMetadata(headerOf(req, 'upload-metadata'));
    const mimeType = metadata['filetype'];
    if (!mimeType) {
      throw new CodedHttpException(Http.BadRequest, 'UPLOAD_METADATA_INVALID', t('errors.upload.metadata_invalid'));
    }

    const contribution = await this.contributionOf(metadata);
    if (contribution && !this.mayContribute()) {
      throw new CodedHttpException(Http.Forbidden, 'UPLOAD_FORBIDDEN', t('common.forbidden.action'));
    }

    const upload = await this.uploads.open({
      protocol: MediaUploadProtocol.Tus,
      declaredBytes,
      mimeType,
      originalName: metadata['filename'] || null,
      contribution,
    });

    res.setHeader(UPLOAD_EXPIRES, upload.expiresAt.toUTCString());

    // An upload tus refused to create can't be resumed (no Location reached
    // the client), so it gives its slot back at once.
    let refused = true;
    try {
      await this.tus.handle(req, res, upload);
      refused = res.statusCode >= Http.BadRequest;
    } finally {
      if (refused) {
        await this.uploads
          .abandon(upload.id)
          .catch((error: unknown) =>
            logFailure(this.logger, `Refused upload ${upload.id} could not be dropped; the sweep removes it`, error),
          );
      }
    }
  }

  @ApiOperation({ summary: 'How much of a resumable upload has arrived (tus Upload-Offset)' })
  @ApiResponse({ status: Http.NotFound, description: 'No such upload of the caller (code UPLOAD_NOT_FOUND)' })
  @Head(':id')
  async status(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const upload = await this.ownUpload(id);
    res.setHeader(UPLOAD_EXPIRES, upload.expiresAt.toUTCString());

    await this.tus.handle(req, res, upload);
  }

  @ApiOperation({
    summary: 'Send the next part of a resumable upload (tus PATCH)',
    description:
      'Upload-Offset must equal the bytes the server has. The part that completes the upload finishes ' +
      'it, and answers 200 with `media` (and `contribution`), not 204 (#62).',
  })
  @ApiResponse({ status: Http.NotFound, description: 'No such upload of the caller (code UPLOAD_NOT_FOUND)' })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'Upload-Offset is not where the upload ends (code UPLOAD_OFFSET_MISMATCH), or it is already being ' +
      'finished (code UPLOAD_ALREADY_FINISHING)',
  })
  @ApiResponse({ status: Http.PayloadTooLarge, description: 'More bytes than declared (code UPLOAD_TOO_LARGE)' })
  @ApiResponse({
    status: Http.UnsupportedMediaType,
    description:
      "Contents that don't match the type (code UPLOAD_TYPE_MISMATCH), or an image whose size can't be read " +
      '(code UPLOAD_IMAGE_UNREADABLE)',
  })
  @Patch(':id')
  async append(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const upload = await this.ownUpload(id);
    // Before a byte is read: the idle window restarts with each part.
    const expiresAt = await this.tus.touch(upload.id);
    res.setHeader(UPLOAD_EXPIRES, expiresAt.toUTCString());

    await this.tus.handle(req, res, upload);
  }

  @ApiOperation({ summary: 'Cancel a resumable upload (tus termination)' })
  @ApiResponse({ status: Http.NotFound, description: 'No such upload of the caller (code UPLOAD_NOT_FOUND)' })
  @ApiResponse({ status: Http.Conflict, description: 'Already being finished (code UPLOAD_ALREADY_FINISHING)' })
  @Delete(':id')
  async terminate(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const upload = await this.ownUpload(id);
    // Its bytes are on their way into storage; cancelling now would leave
    // media the client was told was cancelled.
    if (upload.targetDriverKey !== null) {
      throw new CodedHttpException(Http.Conflict, 'UPLOAD_ALREADY_FINISHING', t('errors.upload.already_finishing'));
    }

    await this.tus.handle(req, res, upload);
  }

  /**
   * The actor's own tus upload. One whose idle window has passed answers as a
   * missing one, even before the sweep removes it, and so does a multipart
   * upload in progress.
   */
  private async ownUpload(id: string): Promise<MediaUpload> {
    const upload = await this.uploads.findOwn(id);
    if (upload.protocol !== MediaUploadProtocol.Tus || upload.expiresAt <= new Date()) {
      throw uploadNotFound();
    }

    return upload;
  }

  /** `Upload-Length`, which this server requires: it checks the size against its limits before a byte arrives. */
  private declaredLength(req: Request): bigint {
    const length = headerOf(req, 'upload-length');
    if (headerOf(req, 'upload-defer-length') !== undefined || length === undefined || !DIGITS.test(length)) {
      throw new CodedHttpException(
        Http.BadRequest,
        'UPLOAD_LENGTH_REQUIRED',
        t('errors.upload.upload_length_required'),
      );
    }

    return BigInt(length);
  }

  /** The contribution the metadata asks for, validated as the multipart form's fields are, or none. */
  private async contributionOf(metadata: Record<string, string>): Promise<ContributeMediaDto | undefined> {
    const { contributeSubjectType, contributeSubjectId, contributeCategory } = metadata;
    if (contributeSubjectType === undefined && contributeSubjectId === undefined && contributeCategory === undefined) {
      return undefined;
    }

    const dto: unknown = await this.validation.transform(
      {
        subjectType: contributeSubjectType,
        subjectId: contributeSubjectId,
        ...(contributeCategory === undefined ? {} : { category: contributeCategory }),
      },
      { type: 'body', metatype: ContributeMediaDto },
    );

    return dto instanceof ContributeMediaDto ? dto : undefined;
  }

  /** The guard's rule for the multipart contribute route, asked of every ability the request acts with. */
  private mayContribute(): boolean {
    const abilities = this.ability.getCurrentAbilities();

    return (
      abilities.length > 0 && abilities.every((ability) => ability.can(Action.create, ResourceType.MediaContribution))
    );
  }
}
