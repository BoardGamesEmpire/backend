import {
  DriverNotRegisteredError,
  InsufficientStorageError,
  ObjectNotFoundError,
  StorageMisconfiguredError,
  StorageUnavailableError,
} from '@boardgamesempire/storage-contract';
import { Logger } from '@nestjs/common';
import { Http } from '@status/codes';
import { isStorageError, storageRefusal } from './storage-refusal';

describe('storageRefusal (#62)', () => {
  const logger = new Logger('test');

  beforeEach(() => {
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    new StorageUnavailableError('io', { retryable: true }),
    new InsufficientStorageError('full'),
    new StorageMisconfiguredError('bad config'),
    new DriverNotRegisteredError('s3'),
  ])('counts %s as a storage failure', (error) => {
    expect(isStorageError(error)).toBe(true);
  });

  it("doesn't count a missing object, or any other error, as one", () => {
    expect(isStorageError(new ObjectNotFoundError('users/u1/x'))).toBe(false);
    expect(isStorageError(new Error('boom'))).toBe(false);
  });

  it('answers a retryable outage with 503 and a retry hint, keeping the error as the cause', () => {
    const error = new StorageUnavailableError('io', { retryable: true });

    const refusal = storageRefusal(error, logger);

    expect(refusal.exception.getStatus()).toBe(Http.ServiceUnavailable);
    expect(refusal.exception.cause).toBe(error);
    expect(refusal.retryAfterSeconds).toBe(30);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('logs a failure an operator must fix', () => {
    const refusal = storageRefusal(new StorageMisconfiguredError('bad config'), logger);

    expect(refusal.exception.getStatus()).toBe(Http.ServiceUnavailable);
    expect(refusal.retryAfterSeconds).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('bad config'), expect.any(String));
  });
});
