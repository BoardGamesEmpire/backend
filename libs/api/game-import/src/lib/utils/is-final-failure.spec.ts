import { DelayedError, UnrecoverableError } from 'bullmq';
import { isDelayedError, isFinalFailure } from './is-final-failure';

const job = (attemptsMade: number, attempts?: number) => ({ attemptsMade, opts: { attempts } });

describe('isFinalFailure (#928)', () => {
  it('is not final while attempts remain and the error can be retried', () => {
    expect(isFinalFailure(job(1, 3), new Error('boom'))).toBe(false);
  });

  it.each([
    ['its attempts are spent', job(3, 3)],
    ['it has no retries', job(1, 1)],
    ['it sets no attempts', job(1)],
  ])('is final when %s', (_name, failed) => {
    expect(isFinalFailure(failed, new Error('boom'))).toBe(true);
  });

  it('is final on the first of three attempts for an UnrecoverableError', () => {
    expect(isFinalFailure(job(1, 3), new UnrecoverableError('never retried'))).toBe(true);
  });

  it('is final for an error that only carries the name, as BullMQ reads it', () => {
    const error = Object.assign(new Error('another copy of bullmq'), { name: 'UnrecoverableError' });

    expect(isFinalFailure(job(1, 3), error)).toBe(true);
  });
});

describe('isDelayedError (#928)', () => {
  it('is true for a DelayedError, by its class or by its name, as BullMQ reads it', () => {
    expect(isDelayedError(new DelayedError())).toBe(true);
    expect(isDelayedError(Object.assign(new Error('another copy'), { name: 'DelayedError' }))).toBe(true);
  });

  it('is false for any other error', () => {
    expect(isDelayedError(new Error('boom'))).toBe(false);
    expect(isDelayedError(new UnrecoverableError('never retried'))).toBe(false);
  });
});
