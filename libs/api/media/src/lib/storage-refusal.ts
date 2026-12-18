import { t } from '@bge/i18n';
import {
  DriverNotRegisteredError,
  InsufficientStorageError,
  StorageMisconfiguredError,
  StorageUnavailableError,
} from '@boardgamesempire/storage-contract';
import type { Logger } from '@nestjs/common';
import { HttpException } from '@nestjs/common';
import { Http } from '@status/codes';

/** Seconds advertised in `Retry-After` for retryable storage outages. */
const STORAGE_RETRY_AFTER_SECONDS = 30;

/**
 * The storage failures answered as an outage of the server, not a refusal of
 * the request (#100, #62). A deliberate ObjectNotFound or Signature mapping
 * done inside a service is a Nest exception by then, and isn't one of these.
 */
export const STORAGE_ERRORS = [
  StorageUnavailableError,
  InsufficientStorageError,
  StorageMisconfiguredError,
  DriverNotRegisteredError,
] as const;

export type StorageError = InstanceType<(typeof STORAGE_ERRORS)[number]>;

/** Whether `error` is one of {@link STORAGE_ERRORS}. */
export const isStorageError = (error: unknown): error is StorageError =>
  STORAGE_ERRORS.some((type) => error instanceof type);

/** What a storage failure is answered with (#62). */
export interface StorageRefusal {
  /** The status and generic copy, with the storage error kept as its cause for logs. */
  readonly exception: HttpException;

  /** Seconds for `Retry-After`, for an outage that is expected to pass. */
  readonly retryAfterSeconds: number | null;
}

/**
 * The answer to a storage failure, shared by `StorageExceptionFilter` and the
 * tus upload route, which answers a failed finish itself (#62). The copy is
 * generic: the storage error's own message can name internal drivers and keys.
 * A failure an operator must fix (a storage driver missing, expired or
 * unregistered) is logged here.
 *
 *   StorageUnavailableError(retryable)  -> 503 + Retry-After
 *   StorageUnavailableError(!retryable) -> 503
 *   InsufficientStorageError            -> 507
 *   StorageMisconfiguredError           -> 503, logged critical
 *   DriverNotRegisteredError            -> 503, logged critical (#100)
 */
export function storageRefusal(error: StorageError, logger: Logger): StorageRefusal {
  if (error instanceof InsufficientStorageError) {
    return {
      exception: new HttpException(t('errors.storage.insufficient'), Http.InsufficientStorage, { cause: error }),
      retryAfterSeconds: null,
    };
  }

  if (error instanceof StorageUnavailableError) {
    return {
      exception: new HttpException(t('errors.storage.unavailable'), Http.ServiceUnavailable, { cause: error }),
      retryAfterSeconds: error.retryable ? STORAGE_RETRY_AFTER_SECONDS : null,
    };
  }

  logger.error(`Storage misconfiguration (${error.code}): ${error.message}`, error.stack);

  return {
    exception: new HttpException(t('errors.storage.unavailable'), Http.ServiceUnavailable, { cause: error }),
    retryAfterSeconds: null,
  };
}
