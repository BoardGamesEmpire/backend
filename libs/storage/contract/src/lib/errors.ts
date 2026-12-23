/**
 * Base class for all storage-layer errors. Carries a stable `code` for mapping at the edge.
 */
export abstract class StorageError extends Error {
  abstract readonly code: string;

  protected constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ObjectNotFoundError extends StorageError {
  readonly code = 'OBJECT_NOT_FOUND';

  constructor(
    readonly key: string,
    options?: { cause?: unknown },
  ) {
    super(`No stored object for key '${key}'`, options);
  }
}

export class InvalidObjectKeyError extends StorageError {
  readonly code = 'INVALID_OBJECT_KEY';

  constructor(
    readonly key: string,
    options?: { cause?: unknown },
  ) {
    super(`Object key '${key}' is invalid or escapes the storage root`, options);
  }
}

export class SignatureInvalidError extends StorageError {
  readonly code = 'SIGNATURE_INVALID';

  constructor(message = 'Signed URL signature is invalid', options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class SignatureExpiredError extends StorageError {
  readonly code = 'SIGNATURE_EXPIRED';

  constructor(message = 'Signed URL has expired', options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class StorageMisconfiguredError extends StorageError {
  readonly code = 'STORAGE_MISCONFIGURED';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export class DriverNotRegisteredError extends StorageError {
  readonly code = 'DRIVER_NOT_REGISTERED';

  constructor(
    readonly slug: string,
    options?: { cause?: unknown },
  ) {
    super(`No storage driver registered for slug '${slug}'`, options);
  }
}

export class StorageUnavailableError extends StorageError {
  readonly code = 'STORAGE_UNAVAILABLE';
  readonly retryable: boolean;

  constructor(message: string, options: { cause?: unknown; retryable: boolean }) {
    super(message, { cause: options.cause });
    this.retryable = options.retryable;
  }
}

/**
 * A `put` failed, and what it had written could not be removed, so bytes may
 * remain at `key` (#62). `cause` is the failure of the put itself, the one to
 * answer a request with.
 */
export class PutCleanupError extends StorageError {
  readonly code = 'PUT_CLEANUP_FAILED';

  constructor(
    readonly key: string,
    options: { cause: unknown },
  ) {
    super(`A failed put may have left bytes at '${key}'`, options);
  }
}

export class InsufficientStorageError extends StorageError {
  readonly code = 'INSUFFICIENT_STORAGE';

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}
