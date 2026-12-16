import type { Job } from 'bullmq';
import { DelayedError, UnrecoverableError } from 'bullmq';

/**
 * Whether a failed attempt is the job's last: it has no retries, its attempts
 * are spent, or the error is one BullMQ doesn't retry. BullMQ reads an error as
 * unrecoverable by its class or by its name. Both import processors ask this
 * in their `failed` handler: waiting for `attemptsMade` to reach `attempts`
 * would leave the row of an unrecoverable failure on an early attempt Running
 * for good (#928).
 */
export function isFinalFailure(job: Pick<Job, 'attemptsMade' | 'opts'>, error: Error): boolean {
  const attempts = job.opts.attempts ?? 1;

  return (
    attempts <= 1 ||
    job.attemptsMade >= attempts ||
    error instanceof UnrecoverableError ||
    error.name === 'UnrecoverableError'
  );
}

/**
 * Whether a processor's error moves the job back to delayed rather than failing
 * it. BullMQ reads a `DelayedError` by its class or by its name.
 */
export function isDelayedError(error: unknown): boolean {
  return error instanceof DelayedError || (error instanceof Error && error.name === 'DelayedError');
}
