import { CodedHttpException, t } from '@bge/i18n';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { HttpException, Logger, UnsupportedMediaTypeException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Http } from '@status/codes';
import type { Observable } from 'rxjs';
import { ALLOWED_UPLOAD_MIME_TYPES, MAX_MULTIPART_UPLOAD_BYTES } from '../media-mime.policy';

/**
 * Takes the one file of a media upload, in the field `file`.
 *
 * Nest makes an `HttpException` of most of what multer and its parser refuse,
 * with their English text as the message, and leaves the rest as they are.
 * Both are answered here instead, with catalog copy and a code (#1605): a file
 * over the limit is `UPLOAD_TOO_LARGE`, and any other upload the server can't
 * take or read is `UPLOAD_INVALID`. The original error stays on the cause.
 *
 * Every such error is the client's: the file is held in memory, and that
 * storage reports no failure of its own. A storage that can fail would have to
 * be told apart here, as the plugin artifact upload's is (#1174).
 *
 * The 415 for a type the server doesn't take is the `fileFilter`'s own, and
 * passes through unchanged. A multipart type the parser doesn't take, such as
 * `multipart/mixed`, is a 400 like any other body it can't read.
 */
export class MediaFileInterceptor extends FileInterceptor('file', {
  limits: { fileSize: MAX_MULTIPART_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req: unknown, file: { mimetype: string }, cb: (error: Error | null, acceptFile: boolean) => void) =>
    ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype)
      ? cb(null, true)
      : cb(
          new UnsupportedMediaTypeException(t('errors.media_object.unsupported_type', { mimeType: file.mimetype })),
          false,
        ),
}) {
  private readonly logger = new Logger(MediaFileInterceptor.name);

  /**
   * Only the upload itself can fail the `await`: the handler's errors arrive in
   * the observable, which this leaves alone.
   */
  override async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    try {
      return await super.intercept(context, next);
    } catch (error) {
      throw this.toRefusal(error);
    }
  }

  private toRefusal(error: unknown): unknown {
    if (!(error instanceof HttpException)) {
      return this.invalid(error);
    }

    // Nest keeps the parser's error as the cause of each exception it makes
    // from one, so an exception with no cause is the `fileFilter`'s.
    const { cause } = error;
    if (cause === undefined) {
      return error;
    }

    if (error.getStatus() === Http.PayloadTooLarge) {
      return new CodedHttpException(
        Http.PayloadTooLarge,
        'UPLOAD_TOO_LARGE',
        t('errors.upload.too_large', { maxBytes: MAX_MULTIPART_UPLOAD_BYTES }),
        { cause },
      );
    }

    return this.invalid(cause);
  }

  private invalid(cause: unknown): CodedHttpException {
    // A string: nestjs-pino drops an `Error` argument.
    this.logger.warn(`Refused a media upload the server couldn't take: ${String(cause)}`);
    return new CodedHttpException(Http.BadRequest, 'UPLOAD_INVALID', t('errors.upload.invalid'), { cause });
  }
}
