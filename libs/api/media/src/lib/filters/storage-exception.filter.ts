import { AuditContextService } from '@bge/actor-context';
import { I18nMessage, I18nTranslations, t, translateException } from '@bge/i18n';
import {
  DriverNotRegisteredError,
  InsufficientStorageError,
  StorageMisconfiguredError,
  StorageUnavailableError,
} from '@boardgamesempire/storage-contract';
import { ArgumentsHost, Catch, HttpException, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { Http } from '@status/codes';
import { I18nService } from 'nestjs-i18n';

/** Seconds advertised in `Retry-After` for retryable storage outages. */
const STORAGE_RETRY_AFTER_SECONDS = 30;

type MappableStorageError =
  StorageUnavailableError | InsufficientStorageError | StorageMisconfiguredError | DriverNotRegisteredError;

/** What a storage failure is answered with (#62): the status, the copy, and a retry hint when one helps. */
export interface StorageRefusal {
  readonly message: I18nMessage;

  /** An operator must act: the storage driver is missing, expired or unregistered. */
  readonly misconfigured: boolean;

  /** Seconds for `Retry-After`, for an outage that is expected to pass. */
  readonly retryAfterSeconds: number | null;

  readonly status: number;
}

/** Whether `error` is a storage failure {@link storageRefusal} answers. */
export const isMappableStorageError = (error: unknown): error is MappableStorageError =>
  error instanceof StorageUnavailableError ||
  error instanceof InsufficientStorageError ||
  error instanceof StorageMisconfiguredError ||
  error instanceof DriverNotRegisteredError;

/**
 * The answer to a storage failure, shared by the filter below and the tus
 * upload route, which answers a failed finish itself (#62). The copy is generic:
 * the storage error's own message can name internal drivers and keys.
 */
export function storageRefusal(exception: MappableStorageError): StorageRefusal {
  if (exception instanceof InsufficientStorageError) {
    return {
      status: Http.InsufficientStorage,
      message: t('errors.storage.insufficient'),
      misconfigured: false,
      retryAfterSeconds: null,
    };
  }

  if (exception instanceof StorageUnavailableError) {
    return {
      status: Http.ServiceUnavailable,
      message: t('errors.storage.unavailable'),
      misconfigured: false,
      retryAfterSeconds: exception.retryable ? STORAGE_RETRY_AFTER_SECONDS : null,
    };
  }

  // StorageMisconfiguredError | DriverNotRegisteredError: an operator must act
  // (missing/expired backend, unregistered driver slug, #100). 503.
  return {
    status: Http.ServiceUnavailable,
    message: t('errors.storage.unavailable'),
    misconfigured: true,
    retryAfterSeconds: null,
  };
}

/**
 * Translates the storage failure vocabulary into HTTP statuses. Catches just
 * the four mappable subtypes, so a deliberate ObjectNotFound/Signature mapping
 * done inside a service (already a Nest exception by the time it reaches here)
 * is never intercepted.
 *
 *   StorageUnavailableError(retryable)  -> 503 + Retry-After
 *   StorageUnavailableError(!retryable) -> 503
 *   InsufficientStorageError            -> 507
 *   StorageMisconfiguredError           -> 503, logged critical
 *   DriverNotRegisteredError            -> 503, logged critical (#100)
 *
 * The client-facing copy is a generic, localized `t()` marker — the raw storage
 * error message (which can name internal drivers/keys) is never surfaced; it is
 * kept only as the exception `cause` for server logs. Because this is a
 * controller-scoped filter it runs *instead of* the global `I18nExceptionFilter`
 * (Nest picks the most specific matching filter), so it renders the marker
 * itself, into the error envelope, via {@link translateException} (#1260, #325).
 * The body carries no `code`: an outage names no specific refusal.
 */
@Catch(StorageUnavailableError, InsufficientStorageError, StorageMisconfiguredError, DriverNotRegisteredError)
export class StorageExceptionFilter extends BaseExceptionFilter {
  private readonly logger = new Logger(StorageExceptionFilter.name);

  constructor(
    private readonly i18n: I18nService<I18nTranslations>,
    private readonly auditContext: AuditContextService,
  ) {
    super();
  }

  override catch(exception: MappableStorageError, host: ArgumentsHost): void {
    const { status, message } = this.toRefusal(exception, host);
    const refusal = new HttpException(message, status, { cause: exception });

    super.catch(translateException(refusal, this.i18n, this.auditContext), host);
  }

  private toRefusal(exception: MappableStorageError, host: ArgumentsHost): StorageRefusal {
    const refusal = storageRefusal(exception);
    if (refusal.retryAfterSeconds !== null) {
      this.setRetryAfter(host, refusal.retryAfterSeconds);
    }

    if (refusal.misconfigured) {
      this.logger.error(`Storage misconfiguration (${exception.code}): ${exception.message}`, exception.stack);
    }

    return refusal;
  }

  private setRetryAfter(host: ArgumentsHost, seconds: number): void {
    const adapter = this.applicationRef ?? this.httpAdapterHost?.httpAdapter;
    adapter?.setHeader?.(host.switchToHttp().getResponse(), 'Retry-After', String(seconds));
  }
}
