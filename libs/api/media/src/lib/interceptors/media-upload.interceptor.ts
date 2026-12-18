import { CodedHttpException, t } from '@bge/i18n';
import type { CallHandler, ExecutionContext, NestInterceptor, Type } from '@nestjs/common';
import { HttpException, Injectable, Logger, mixin, UnsupportedMediaTypeException } from '@nestjs/common';
import { Http } from '@status/codes';
import multer, { MulterError } from 'multer';
import { AsyncResource } from 'node:async_hooks';
import type { Observable } from 'rxjs';
import { catchError, from, mergeMap, throwError } from 'rxjs';
import { ALLOWED_UPLOAD_MIME_TYPES } from '../media-mime.policy';
import { MediaUploadSettings } from '../upload/media-upload-settings';
import { MediaUploadService, uploadTooLarge } from '../upload/media-upload.service';
import { isUploadStorageFailure, MediaUploadStorage } from '../upload/media-upload.storage';
import type { StagedMultipartFile } from '../upload/staged-file';
import { UploadStaging } from '../upload/upload-staging';

const UPLOAD_FIELD = 'file';

/**
 * What each upload route's form may hold (#1251), checked as it is read: one
 * file, and the contribution's three fields (`subjectType`, `subjectId`,
 * `category`) on the contribute route. Every limit is set here, so none of
 * multer's or Nest's defaults (Nest's `FileInterceptor` allows 1000 parts)
 * applies.
 */
export const UPLOAD_ROUTE_LIMITS = {
  upload: { files: 1, fields: 0, parts: 1, fieldSize: 1024 },
  contribute: { files: 1, fields: 3, parts: 4, fieldSize: 1024 },
} as const;

/** The longest a form field's name may be, in bytes: busboy's own default, set explicitly. */
const FIELD_NAME_MAX_BYTES = 100;

/**
 * How much more than the file a request may carry (#1251): the boundaries,
 * the part headers and the contribution's fields. A `Content-Length` past the
 * file limit plus this is refused before a byte is read.
 */
export const MULTIPART_OVERHEAD_ALLOWANCE = 64 * 1024;

export type UploadRoute = keyof typeof UPLOAD_ROUTE_LIMITS;

/** Multer's single-file middleware, an Express handler. */
type UploadHandler = ReturnType<ReturnType<typeof multer>['single']>;

type UploadRequest = Parameters<UploadHandler>[0] & { file?: StagedMultipartFile };

const invalidUpload = (cause: unknown): CodedHttpException =>
  new CodedHttpException(Http.BadRequest, 'UPLOAD_INVALID', t('errors.upload.invalid'), { cause });

/**
 * The answer to an error from reading an upload (#1251). The server's own
 * failures and the refusals the engine and the file filter raise pass through
 * unchanged. Multer's limits each have their code. Anything else, a body that
 * is broken or cut off or a client that went away, is a request the server
 * could not read: 400 `UPLOAD_INVALID`, the original kept as the cause.
 */
export const toUploadRefusal = (error: unknown, route: UploadRoute, maxBytes: bigint): unknown => {
  if (isUploadStorageFailure(error) || error instanceof HttpException) {
    return error;
  }

  if (!(error instanceof MulterError)) {
    return invalidUpload(error);
  }

  const options = { cause: error };
  switch (error.code) {
    case 'LIMIT_FIELD_COUNT':
      return new CodedHttpException(
        Http.BadRequest,
        'UPLOAD_TOO_MANY_FIELDS',
        t('errors.upload.too_many_fields', { max: UPLOAD_ROUTE_LIMITS[route].fields }),
        options,
      );
    case 'LIMIT_PART_COUNT':
      return new CodedHttpException(
        Http.BadRequest,
        'UPLOAD_TOO_MANY_PARTS',
        t('errors.upload.too_many_parts'),
        options,
      );
    case 'LIMIT_FIELD_VALUE':
      return new CodedHttpException(
        Http.PayloadTooLarge,
        'UPLOAD_FIELD_TOO_LARGE',
        t('errors.upload.field_too_large'),
        options,
      );
    case 'LIMIT_FILE_SIZE':
      return new CodedHttpException(
        Http.PayloadTooLarge,
        'UPLOAD_TOO_LARGE',
        t('errors.upload.too_large', { maxBytes: Number(maxBytes) }),
        options,
      );
    default:
      return invalidUpload(error);
  }
};

/**
 * Takes the one file of a media upload, in the field `file`, streaming it to
 * the staging folder through `MediaUploadStorage` (#1251). Built per route
 * with {@link MediaUploadInterceptor.for}, as `FileInterceptor` is, because
 * the routes' forms differ.
 *
 * Before a byte is read, a request that doesn't say how large it is (411) or
 * says it is larger than the file limit allows (413) is refused. Then multer
 * reads the form under the route's limits, and the engine opens the upload
 * when the file part arrives, which refuses it before its bytes are read. The
 * policies guard has already run, so the actor is known by then.
 *
 * When the handler fails, or never runs (an invalid field), the upload is
 * abandoned before the error goes out: its row and staged file are dropped,
 * unless finalizing stored its bytes, whose row the sweep handles.
 *
 * Only the class {@link MediaUploadInterceptor.for} returns is injectable.
 */
export class MediaUploadInterceptor implements NestInterceptor {
  private readonly logger = new Logger(MediaUploadInterceptor.name);

  constructor(
    private readonly route: UploadRoute,
    private readonly settings: MediaUploadSettings,
    private readonly uploads: MediaUploadService,
    private readonly staging: UploadStaging,
  ) {}

  /** The interceptor for one upload route's form. */
  static for(route: UploadRoute): Type<NestInterceptor> {
    @Injectable()
    class RouteMediaUploadInterceptor extends MediaUploadInterceptor {
      constructor(settings: MediaUploadSettings, uploads: MediaUploadService, staging: UploadStaging) {
        super(route, settings, uploads, staging);
      }
    }

    return mixin(RouteMediaUploadInterceptor);
  }

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const http = context.switchToHttp();
    const request = http.getRequest<UploadRequest>();

    const declaredBytes = contentLengthOf(request.headers['content-length']);
    if (declaredBytes === null) {
      throw new CodedHttpException(Http.LengthRequired, 'UPLOAD_LENGTH_REQUIRED', t('errors.upload.length_required'));
    }

    const { maxMultipartBytes } = await this.settings.read();
    if (declaredBytes > maxMultipartBytes + BigInt(MULTIPART_OVERHEAD_ALLOWANCE)) {
      throw uploadTooLarge(maxMultipartBytes);
    }

    try {
      await this.read(request, http.getResponse(), declaredBytes, maxMultipartBytes);
    } catch (error) {
      // Not in the callback: multer runs it twice when it finds no boundary and
      // the client then leaves, and only the first is the answer.
      throw this.refusal(error, maxMultipartBytes);
    }

    const file = request.file;
    if (file === undefined) {
      return next.handle();
    }

    return next
      .handle()
      .pipe(
        catchError((error: unknown) => from(this.abandon(file.uploadId)).pipe(mergeMap(() => throwError(() => error)))),
      );
  }

  private async read(
    request: UploadRequest,
    response: Parameters<UploadHandler>[1],
    declaredBytes: bigint,
    maxMultipartBytes: bigint,
  ): Promise<void> {
    // The engine runs in busboy's stream callbacks; bound here, it keeps the
    // request's context (the actor, in CLS) for opening and dropping uploads.
    const scope = new AsyncResource(MediaUploadInterceptor.name);
    const storage = new MediaUploadStorage(
      {
        open: (params) => scope.runInAsyncScope(() => this.uploads.open(params)),
        discard: (id) => scope.runInAsyncScope(() => this.uploads.discard(id)),
        pathFor: (id) => this.staging.pathFor(id),
      },
      declaredBytes,
      maxMultipartBytes,
    );

    const upload: UploadHandler = multer({
      storage,
      limits: {
        ...UPLOAD_ROUTE_LIMITS[this.route],
        fieldNameSize: FIELD_NAME_MAX_BYTES,
        fileSize: Number(maxMultipartBytes),
      },
      fileFilter: (_req, file, cb) =>
        ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype)
          ? cb(null, true)
          : cb(
              new UnsupportedMediaTypeException(t('errors.media_object.unsupported_type', { mimeType: file.mimetype })),
            ),
    }).single(UPLOAD_FIELD);

    try {
      await new Promise<void>((resolve, reject) =>
        upload(request, response, (error: unknown) => (error ? reject(error) : resolve())),
      );
    } catch (error) {
      // Multer answers a body that breaks off mid-file without waiting for the
      // engine to drop it, so nothing would be left staged only by luck.
      await storage.idle();
      throw error;
    }
  }

  private refusal(error: unknown, maxMultipartBytes: bigint): unknown {
    const refusal = toUploadRefusal(error, this.route, maxMultipartBytes);
    if (refusal instanceof CodedHttpException && refusal.code === 'UPLOAD_INVALID' && !(error instanceof MulterError)) {
      // A string: nestjs-pino drops an `Error` argument.
      this.logger.warn(`Refused a media upload the server couldn't read: ${String(error)}`);
    }

    return refusal;
  }

  /** Never throws: a failure is logged, the sweep removes what is left, and the handler's error goes out. */
  private async abandon(uploadId: string): Promise<void> {
    try {
      await this.uploads.abandon(uploadId);
    } catch (error) {
      this.logger.warn(
        `Upload ${uploadId} could not be dropped; the sweep removes it: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/** A `Content-Length` header's value, or `null` when the request has none. Node has already refused a malformed one. */
function contentLengthOf(header: string | undefined): bigint | null {
  if (header === undefined || !/^\d+$/.test(header)) {
    return null;
  }

  return BigInt(header);
}
