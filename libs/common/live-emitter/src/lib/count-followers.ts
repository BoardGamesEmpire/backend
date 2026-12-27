import { livePresenceKey } from '@bge/live';
import type { Redis } from '@bge/redis';
import { COUNT_PRESENCE_SCRIPT } from './live-presence.scripts';

/**
 * How many api instances follow each of `topics`, in the order given, read in
 * one pipeline (#876): one `COUNT_PRESENCE_SCRIPT` per topic, as
 * `RedisLivePresence` reads one.
 *
 * Unlike `RedisLivePresence` it doesn't fail open, and it logs nothing: it
 * rejects when any count can't be read, and the caller decides what that means.
 * The server log feed takes it as nobody following, since a log line about the
 * failure would be one more record to publish through the Redis that failed.
 */
export async function countFollowers(client: Pick<Redis, 'pipeline'>, topics: readonly string[]): Promise<number[]> {
  const pipeline = client.pipeline();
  for (const topic of topics) {
    pipeline.eval(COUNT_PRESENCE_SCRIPT, 1, livePresenceKey(topic));
  }

  const replies = await pipeline.exec();
  if (!replies) {
    throw new Error('The live presence pipeline answered nothing');
  }

  return replies.map(([error, count]) => {
    if (error) {
      throw error;
    }

    return Number(count);
  });
}
