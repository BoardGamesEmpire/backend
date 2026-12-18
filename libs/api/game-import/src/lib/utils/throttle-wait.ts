import type { DatabaseService } from '@bge/database';
import type { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { DelayedError } from 'bullmq';
import { holdsLock } from './holds-lock';
import type { ThrottleDecision, ThrottleState } from './throttle-decision';
import { decideThrottle } from './throttle-decision';

/**
 * The longest throttled wait when the system settings row is missing: the
 * column's own default (#928).
 */
const DEFAULT_GATEWAY_THROTTLE_MAX_WAIT_HOURS = 24;

const MS_PER_HOUR = 3_600_000;

export interface ThrottleWait {
  decision: ThrottleDecision;

  /** The longest throttled wait the decision was made against, for the log and the error. */
  maxWaitHours: number;
}

/**
 * Whether a throttled job waits again or gives up, against the longest
 * throttled wait an admin set. The setting is read at each throttle, so a
 * change applies to jobs already waiting. `attempt` is the job's
 * `attemptsMade`: a state saved under another attempt starts the count again.
 * Shared by a fetch job and a batched fetch (#928).
 */
export async function decideThrottleWait(
  db: Pick<DatabaseService, 'systemSetting'>,
  retryAfterMs: number | undefined,
  previous: ThrottleState | undefined,
  attempt: number,
): Promise<ThrottleWait> {
  const settings = await db.systemSetting.findUnique({
    where: { singleton: true },
    select: { gatewayThrottleMaxWaitHours: true },
  });
  const maxWaitHours = settings?.gatewayThrottleMaxWaitHours ?? DEFAULT_GATEWAY_THROTTLE_MAX_WAIT_HOURS;

  return {
    decision: decideThrottle(Date.now(), retryAfterMs, previous, maxWaitHours * MS_PER_HOUR, attempt),
    maxWaitHours,
  };
}

/**
 * Replaces the job's data, moves it back to delayed until `until`, then throws
 * `DelayedError`, which tells BullMQ the job neither completed nor failed. A
 * delay doesn't raise `attemptsMade`, so a throttle never spends the job's
 * retries, the last one included (#928).
 *
 * `data` replaces the job's data whole, so it must carry the `__meta`
 * envelope over (spread `job.data` into it): a job without it is refused as
 * unrecoverable when it wakes.
 *
 * An attempt that lost its lock leaves the data alone, so it can't write over
 * a newer attempt's, and moveToDelayed then refuses its token. The check and
 * the save are two calls, and BullMQ offers no save that checks the token.
 * The check extends the lock, so only a pause longer than that extension
 * between the two lets a lapsed attempt's data land (#928).
 */
export async function delayJobUntil<T>(
  job: Job<T>,
  data: T,
  until: number,
  token: string | undefined,
  logger: Pick<Logger, 'warn'>,
): Promise<never> {
  if (await holdsLock(job, token, logger)) {
    await job.updateData(data);
  }

  await job.moveToDelayed(until, token);

  throw new DelayedError();
}
