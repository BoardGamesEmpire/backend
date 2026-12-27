import type { MediaUpload } from '@bge/database';
import { Action, MediaUploadProtocol, ResourceType } from '@bge/database';
import { CodedHttpException, ROUTE_VALIDATION_OPTIONS, t } from '@bge/i18n';
import { logFailure } from '@bge/logger';
import type { PolicyHandler } from '@bge/permissions';
import { AbilityService, CheckPolicies, everyAbilityCan, PoliciesGuard } from '@bge/permissions';
import { Controller, Delete, Head, Logger, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Http } from '@status/codes';
import type { Request, Response } from 'express';
import { I18nValidationPipe } from 'nestjs-i18n';
import { ContributeMediaDto } from '../dto';
import { MediaUploadService, uploadAlreadyFinishing, uploadNotFound } from '../upload/media-upload.service';
import { TUS_UPLOAD_CONTENT_TYPE, TUS_UPLOAD_ROUTE, UPLOAD_EXPIRES } from './tus-upload.route';
import { TusUploadServer } from './tus-upload.server';
import { parseUploadMetadata } from './upload-metadata';

const DIGITS = /^\d+$/;

/** What every route here asks of each ability the request acts with. */
const mayCreateMedia: PolicyHandler = (ability) => ability.can(Action.create, ResourceType.MediaObject);

/** A request header's first value, as Node may give a repeated one as a list. */
function headerOf(req: Request, name: string): string | undefined {
  const value = req.headers[name];

  return Array.isArray(value) ? value[0] : value;
}

/**
 * Resumable uploads over tus 1.0 (#62), for files too large, or connections too
 * unreliable, for one multipart request. POST opens an upload, PATCH sends its
 * bytes from an offset, HEAD asks how many have arrived and DELETE cancels it.
 * The last PATCH finishes it into media, and answers with it.
 *
 * Every route here needs the actor, and each is checked before tus reads the
 * request: POST opens the upload under the same limits and checks as a
 * multipart upload, and the others find the actor's own upload, so an
 * upload's id is never enough on its own to reach it. All of them need the
 * permission to create media: an API key without it acts as its owner, and
 * could otherwise change or cancel an upload the owner is sending. An upload
 * that is a contribution needs the permission to contribute media too. tus's
 * protocol discovery (OPTIONS) is open to anyone, and is answered right after
 * the CORS middleware by `createTusDiscovery`, never by a route.
 */
@ApiBearerAuth()
@ApiSecurity('api_key')
@ApiTags('media')
@Controller(TUS_UPLOAD_ROUTE)
export class TusUploadController {
  private readonly logger = new Logger(TusUploadController.name);

  /** The global pipe's rules, for the contribution an upload's metadata carries. */
  private readonly validation = new I18nValidationPipe(ROUTE_VALIDATION_OPTIONS);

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
      '`contributeCategory`. Answers 201 with Location and Upload-Expires; an upload sent whole with ' +
      'it (creation-with-upload) answers 201 with Location and `media` (#62).',
  })
  @ApiResponse({
    status: Http.BadRequest,
    description:
      'No Upload-Length (code UPLOAD_LENGTH_REQUIRED), unreadable Upload-Metadata or no filetype (code ' +
      'UPLOAD_METADATA_INVALID), or an invalid contribution (no code)',
  })
  @ApiResponse({
    status: Http.Unauthorized,
    description: 'The caller’s account was deleted during the request (code ACCOUNT_DELETED)',
  })
  @ApiResponse({ status: Http.PaymentRequired, description: 'Over the storage quota (code QUOTA_EXCEEDED)' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'May not contribute media (code UPLOAD_FORBIDDEN), or the contribution names a subject the caller ' +
      "can't read or that doesn't exist (no code)",
  })
  @ApiResponse({ status: Http.Conflict, description: 'Too many uploads in progress (code UPLOAD_TOO_MANY_OPEN)' })
  @ApiResponse({ status: Http.PayloadTooLarge, description: 'File exceeds the size limit (code UPLOAD_TOO_LARGE)' })
  @ApiResponse({ status: Http.UnsupportedMediaType, description: 'Disallowed media type (no code)' })
  @UseGuards(PoliciesGuard)
  @CheckPolicies(mayCreateMedia)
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
    if (contribution) {
      this.assertMayContribute();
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
    // the client), so it gives its slot back at once. Nor can one whose client
    // went away while sending bytes with it: tus still answers 201, to no one.
    // tus reads a POST's body only when it is upload bytes, so only then does
    // a body left unfinished mean the client is gone; a body of another type
    // stays unread while its client waits for the Location.
    const sendsBytes = headerOf(req, 'content-type') === TUS_UPLOAD_CONTENT_TYPE;
    let refused = true;
    try {
      await this.tus.handle(req, res, upload);
      refused = res.statusCode >= Http.BadRequest || (sendsBytes && !req.complete);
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
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'May not create media (no code), or the upload is a contribution and the caller may not contribute ' +
      'media (code UPLOAD_FORBIDDEN)',
  })
  @UseGuards(PoliciesGuard)
  @CheckPolicies(mayCreateMedia)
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
      'it, and answers 200 with `media` (and `contribution`), not 204. Only bytes received renew ' +
      'Upload-Expires (#62).',
  })
  @ApiResponse({ status: Http.NotFound, description: 'No such upload of the caller (code UPLOAD_NOT_FOUND)' })
  @ApiResponse({
    status: Http.Conflict,
    description:
      'Upload-Offset is not where the upload ends (code UPLOAD_OFFSET_MISMATCH), it is already being ' +
      'finished (code UPLOAD_ALREADY_FINISHING), or finishing it met a deadlock (code TRANSACTION_DEADLOCK): ' +
      'send an empty PATCH at its end to finish it',
  })
  @ApiResponse({
    status: Http.Unauthorized,
    description: 'The caller’s account was deleted while the upload was finishing (code ACCOUNT_DELETED)',
  })
  @ApiResponse({
    status: Http.ServiceUnavailable,
    description:
      'Storage (no code) or the database (code DATABASE_UNAVAILABLE) failed while finishing it. The upload ' +
      'is usually kept: if HEAD still answers for it, send an empty PATCH at its end to finish it, after ' +
      'Retry-After when given. If bytes it had already stored could not be removed, the upload stays ' +
      'claimed until it expires: the empty PATCH answers 409 UPLOAD_ALREADY_FINISHING and HEAD 404, and ' +
      'the file must be sent again. If the database went down as the upload was committed, both answer 404 ' +
      'when it had become media. An upload sent whole with its POST is dropped on this answer, as no ' +
      'Location reached the client',
  })
  @ApiResponse({ status: Http.PayloadTooLarge, description: 'More bytes than declared (code UPLOAD_TOO_LARGE)' })
  @ApiResponse({
    status: Http.UnsupportedMediaType,
    description:
      "Contents that don't match the type (code UPLOAD_TYPE_MISMATCH), or an image whose size can't be read " +
      '(code UPLOAD_IMAGE_UNREADABLE)',
  })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'May not create media (no code), or no longer may once finishing it, or the upload is a contribution ' +
      'and the caller may not contribute media (code UPLOAD_FORBIDDEN)',
  })
  @UseGuards(PoliciesGuard)
  @CheckPolicies(mayCreateMedia)
  @Patch(':id')
  async append(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const upload = await this.ownUpload(id);
    await this.refuseIfFinishing(upload);
    // The bytes renew it as they arrive, and replace this with the new expiry;
    // a PATCH that is refused or sends nothing renews nothing.
    res.setHeader(UPLOAD_EXPIRES, upload.expiresAt.toUTCString());

    await this.tus.handle(req, res, upload);
  }

  @ApiOperation({ summary: 'Cancel a resumable upload (tus termination)' })
  @ApiResponse({ status: Http.NotFound, description: 'No such upload of the caller (code UPLOAD_NOT_FOUND)' })
  @ApiResponse({ status: Http.Conflict, description: 'Already being finished (code UPLOAD_ALREADY_FINISHING)' })
  @ApiResponse({
    status: Http.Forbidden,
    description:
      'May not create media (no code), or the upload is a contribution and the caller may not contribute ' +
      'media (code UPLOAD_FORBIDDEN)',
  })
  @UseGuards(PoliciesGuard)
  @CheckPolicies(mayCreateMedia)
  @Delete(':id')
  async terminate(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    const upload = await this.ownUpload(id);
    // The store refuses it again, for a finalize that claims it meanwhile.
    await this.refuseIfFinishing(upload);

    await this.tus.handle(req, res, upload);
  }

  /**
   * The actor's own tus upload. One whose idle window has passed answers as a
   * missing one, even before the sweep removes it, and so does a multipart
   * upload in progress.
   *
   * One that is a contribution asks for the permission to contribute, as
   * starting it did: a key without it would be refused only at finalize, which
   * drops the upload its owner was sending (#62).
   */
  private async ownUpload(id: string): Promise<MediaUpload> {
    const upload = await this.uploads.findOwn(id);
    if (upload.protocol !== MediaUploadProtocol.Tus || upload.expiresAt <= new Date()) {
      throw uploadNotFound();
    }

    if (upload.contributeSubjectType !== null) {
      this.assertMayContribute();
    }

    return upload;
  }

  /**
   * A finalize has claimed the upload: its bytes are on their way into
   * storage. Another part would run the checks over again, and cancelling
   * would leave media the client was told was cancelled (#62). A claim left
   * over from a finalize an outage stopped is given back instead.
   */
  private async refuseIfFinishing(upload: MediaUpload): Promise<void> {
    if (upload.targetDriverKey !== null && !(await this.uploads.releaseOwed(upload))) {
      throw uploadAlreadyFinishing();
    }
  }

  /** `Upload-Length`, which this server requires: it checks the size against its limits before a byte arrives. */
  private declaredLength(req: Request): bigint {
    const length = headerOf(req, 'upload-length');
    if (headerOf(req, 'upload-defer-length') !== undefined || length === undefined || !DIGITS.test(length)) {
      throw new CodedHttpException(
        Http.BadRequest,
        'UPLOAD_LENGTH_REQUIRED',
        t('errors.upload.declared_length_required'),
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
  private assertMayContribute(): void {
    if (!everyAbilityCan(this.ability.getCurrentAbilities(), Action.create, ResourceType.MediaContribution)) {
      throw new CodedHttpException(Http.Forbidden, 'UPLOAD_FORBIDDEN', t('common.forbidden.action'));
    }
  }
}
