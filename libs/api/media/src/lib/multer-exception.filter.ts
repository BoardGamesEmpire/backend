import { AuditContextService } from '@bge/actor-context';
import { CodedHttpException, I18nTranslations, t, translateException } from '@bge/i18n';
import { ArgumentsHost, Catch } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Http } from '@status/codes';
import { MulterError } from 'multer';
import { I18nService } from 'nestjs-i18n';
import { MediaUploadRefusedError } from './interceptors/media-upload-refused.error';
import { MAX_UPLOAD_BYTES } from './media-mime.policy';

/**
 * Answers a media upload the multipart parser refused, which
 * `MediaFileInterceptor` raises as a {@link MediaUploadRefusedError} before
 * the handler runs (#1605): a file over the limit is 413
 * `MEDIA_UPLOAD_TOO_LARGE`, any other refusal 400 `MEDIA_UPLOAD_INVALID`.
 * Busboy's refusal of `multipart/mixed` is 400 too: the request is malformed,
 * not of a refused media type. Scoped narrowly to that error, so every other
 * exception raised on the controller (a service `t()` marker, the
 * `fileFilter`'s 415) falls through to the global i18n filters unchanged. The
 * client-facing strings are localized `t()` markers; because this filter
 * renders the response itself it renders them, into the error envelope, via
 * {@link translateException} (#1260, #325): the global filter never runs once a
 * controller-scoped filter matches. The parser's error stays the cause, for
 * the log.
 */
@Catch(MediaUploadRefusedError)
export class MulterExceptionFilter extends BaseExceptionFilter {
  constructor(
    private readonly i18n: I18nService<I18nTranslations>,
    private readonly auditContext: AuditContextService,
  ) {
    super();
  }

  override catch(exception: MediaUploadRefusedError, host: ArgumentsHost): void {
    const { cause } = exception;
    const refusal =
      cause instanceof MulterError && cause.code === 'LIMIT_FILE_SIZE'
        ? new CodedHttpException(
            Http.PayloadTooLarge,
            'MEDIA_UPLOAD_TOO_LARGE',
            t('errors.upload.too_large', { maxBytes: MAX_UPLOAD_BYTES }),
            { cause },
          )
        : new CodedHttpException(Http.BadRequest, 'MEDIA_UPLOAD_INVALID', t('errors.upload.invalid'), { cause });

    super.catch(translateException(refusal, this.i18n, this.auditContext), host);
  }
}
