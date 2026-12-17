/** Injection token of the {@link LivePresence} reader, which any process that publishes live topic frames can inject (#1538). */
export const LIVE_PRESENCE = Symbol('LIVE_PRESENCE');

/**
 * Asks whether anyone follows a live topic, without a round trip to the other
 * api instances (#1538).
 */
export interface LivePresence {
  /**
   * Whether at least one socket follows the live topic, on any api instance.
   * One Redis call.
   *
   * It may answer false for about one round trip after a live topic's first
   * subscribe, or, when that first write fails, until the next heartbeat
   * writes it ({@link LIVE_PRESENCE_HEARTBEAT_MS}). It may answer true for up
   * to {@link LIVE_PRESENCE_TTL_MS} after the last follower's api instance
   * dies without cleaning up. So only a live topic whose frames are
   * droppable, one a late subscriber catches up on by fetching state, should
   * skip a publish on a false answer.
   */
  isWatched(topic: string): Promise<boolean>;
}

/**
 * The Redis key of a live topic's presence, a sorted set of api instance ids
 * scored by the time their entry expires, in milliseconds on Redis's own clock
 * (#1538).
 */
export function livePresenceKey(topic: string): string {
  return `bge:live:presence:${topic}`;
}

/** How often an api instance refreshes the entries of the live topics it holds (#1538). */
export const LIVE_PRESENCE_HEARTBEAT_MS = 30_000;

/**
 * How long an entry counts after its last refresh (#1538). Three heartbeats, so
 * a slow or missed one never drops a followed live topic, while an instance
 * that dies stops counting within a minute and a half.
 */
export const LIVE_PRESENCE_TTL_MS = 90_000;
