import { AuditContextService } from '@bge/actor-context';
import { I18nTranslations, translateException } from '@bge/i18n';
import { ArgumentsHost, Catch, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { I18nService } from 'nestjs-i18n';
import type { StorageError } from '../storage-refusal';
import { STORAGE_ERRORS, storageRefusal } from '../storage-refusal';

/**
 * Translates the storage failure vocabulary into HTTP statuses, as
 * `storageRefusal` maps it. Catches just {@link STORAGE_ERRORS}, so a
 * deliberate ObjectNotFound/Signature mapping done inside a service (already a
 * Nest exception by the time it reaches here) is never intercepted.
 *
 * The client-facing copy is a generic, localized `t()` marker — the raw storage
 * error message (which can name internal drivers/keys) is never surfaced; it is
 * kept only as the exception `cause` for server logs. Because this is a
 * controller-scoped filter it runs *instead of* the global `I18nExceptionFilter`
 * (Nest picks the most specific matching filter), so it renders the marker
 * itself, into the error envelope, via {@link translateException} (#1260, #325).
 * The body carries no `code`: an outage names no specific refusal.
 */
@Catch(...STORAGE_ERRORS)
export class StorageExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(StorageExceptionFilter.name);

  constructor(
    private readonly i18n: I18nService<I18nTranslations>,
    private readonly auditContext: AuditContextService,
  ) {
    super();
  }

  override catch(exception: StorageError, host: ArgumentsHost): void {
    const { exception: refusal, retryAfterSeconds } = storageRefusal(exception, this.logger);
    if (retryAfterSeconds !== null) {
      this.setRetryAfter(host, retryAfterSeconds);
    }

    super.catch(translateException(refusal, this.i18n, this.auditContext), host);
  }

  private setRetryAfter(host: ArgumentsHost, seconds: number): void {
    const adapter = this.applicationRef ?? this.httpAdapterHost?.httpAdapter;
    adapter?.setHeader?.(host.switchToHttp().getResponse(), 'Retry-After', String(seconds));
  }
}
