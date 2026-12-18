import type { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';

/**
 * How long a lock check extends the job's lock: BullMQ's default
 * `lockDuration`, which the gateway fetch worker keeps.
 */
const LOCK_CHECK_EXTENSION_MS = 30_000;

/**
 * Whether this attempt still holds the job's lock. BullMQ's stalled-job
 * check queues a job again when its lock lapses, while the attempt that
 * lost it can still be running. `extendLock` answers 1 only to the lock's
 * holder. The extension keeps the lock through the write that follows,
 * unless the process pauses for longer than the extension in between: the
 * check narrows the window for a stale write, and can't close it. A job
 * processed without a token can't be checked, and is taken as held. Shared by
 * a fetch job and a batched fetch (#928).
 */
export async function holdsLock(
  job: Pick<Job, 'extendLock' | 'name' | 'id'>,
  token: string | undefined,
  logger: Pick<Logger, 'warn'>,
): Promise<boolean> {
  if (!token) {
    return true;
  }

  try {
    return (await job.extendLock(token, LOCK_CHECK_EXTENSION_MS)) === 1;
  } catch (err) {
    logger.warn(
      `${job.name} id=${job.id} — couldn't check the job's lock: ${err instanceof Error ? err.message : String(err)}`,
    );
    return false;
  }
}
