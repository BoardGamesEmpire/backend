import { t } from '@bge/i18n';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { HttpException, Injectable, UnsupportedMediaTypeException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Observable } from 'rxjs';
import { ALLOWED_UPLOAD_MIME_TYPES, MAX_UPLOAD_BYTES } from '../media-mime.policy';
import { MediaUploadRefusedError } from './media-upload-refused.error';

const NestMediaFileInterceptor = FileInterceptor('file', {
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req: unknown, file: { mimetype: string }, cb: (error: Error | null, acceptFile: boolean) => void) =>
    ALLOWED_UPLOAD_MIME_TYPES.has(file.mimetype)
      ? cb(null, true)
      : cb(
          new UnsupportedMediaTypeException(t('errors.media_object.unsupported_type', { mimeType: file.mimetype })),
          false,
        ),
});

/**
 * Nest's `FileInterceptor` for the media `file` field, whose parser refusals
 * reach `MulterExceptionFilter` (#1605). Nest turns multer's and busboy's
 * errors into exceptions of its own, with the parser's English text, before
 * any filter sees them. It keeps the parser's error as the cause, which this
 * interceptor rethrows as a {@link MediaUploadRefusedError}.
 *
 * An `HttpException` with no cause passes through unchanged: it is the 415
 * our own `fileFilter` raises, which Nest hands on as it is. Only multer's run
 * is awaited here; the handler's errors reach the observable and are left
 * alone.
 */
@Injectable()
export class MediaFileInterceptor extends NestMediaFileInterceptor {
  override async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    try {
      return await super.intercept(context, next);
    } catch (error) {
      throw error instanceof HttpException && error.cause !== undefined
        ? new MediaUploadRefusedError({ cause: error.cause })
        : error;
    }
  }
}
