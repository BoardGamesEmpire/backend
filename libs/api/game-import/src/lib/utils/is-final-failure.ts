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

/**
 * Whether an error a processor is about to throw will fail the job for good:
 * {@link isFinalFailure}, asked before BullMQ counts the attempt. A
 * `DelayedError` never does, since it moves the job back to delayed. A
 * processor asks this to finish a failure before its job fails (#928).
 */
export function willFailFinally(job: Pick<Job, 'attemptsMade' | 'opts'>, error: unknown): boolean {
  if (isDelayedError(error)) {
    return false;
  }

  return isFinalFailure(
    { attemptsMade: job.attemptsMade + 1, opts: job.opts },
    error instanceof Error ? error : new Error(String(error)),
  );
}
