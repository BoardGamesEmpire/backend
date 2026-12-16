import { usableRetryAfterMs } from '@boardgamesempire/gateway-driver-contract';

/** The first wait when a throttled DataGateway names none, in milliseconds. */
const BACKOFF_BASE_MS = 5_000;

/** The longest a backed-off wait grows to, in milliseconds. */
const BACKOFF_CEILING_MS = 300_000;

/**
 * What a fetch job remembers between throttles, in its data: when the first
 * throttle in a row came, how many there have been, and the job's
 * `attemptsMade` while they came (#928).
 */
export interface ThrottleState {
  attempt: number;
  throttleCount: number;
  throttledSince: number;
}

export type ThrottleDecision = { kind: 'delay'; state: ThrottleState; until: number } | { kind: 'give-up' };

/**
 * Whether a throttled fetch waits again or gives up.
 *
 * It waits as long as the DataGateway asked, or, when it named no usable wait,
 * backs off from 5 seconds, doubling on each throttle in a row up to 5
 * minutes: a fixed short wait would keep knocking on an upstream that is
 * already throttled. It gives up when that wait would end past the first
 * throttle plus `maxWaitMs`, the longest throttled wait. Judging the wait
 * before taking it means a wait that alone passes the limit fails at once,
 * where waiting first would hold the job for days to fail it then (#928).
 *
 * Throttles are in a row while `attempt`, the job's `attemptsMade`, stays the
 * same. A delay keeps `attemptsMade`, and an attempt that fails and is retried
 * raises it, so a state saved under another attempt starts the count again.
 * Nothing has to clear the state when an attempt ends other than in a
 * throttle, so an attempt that lost its lock has no reset to write over a
 * newer attempt's count (#928).
 */
export function decideThrottle(
  now: number,
  retryAfterMs: number | undefined,
  saved: ThrottleState | undefined,
  maxWaitMs: number,
  attempt: number,
): ThrottleDecision {
  const previous = saved?.attempt === attempt ? saved : undefined;
  const throttledSince = previous?.throttledSince ?? now;
  const throttleCount = (previous?.throttleCount ?? 0) + 1;
  const wait =
    usableRetryAfterMs(retryAfterMs) ?? Math.min(BACKOFF_BASE_MS * 2 ** (throttleCount - 1), BACKOFF_CEILING_MS);
  const until = now + wait;

  return until > throttledSince + maxWaitMs
    ? { kind: 'give-up' }
    : { kind: 'delay', state: { attempt, throttleCount, throttledSince }, until };
}
