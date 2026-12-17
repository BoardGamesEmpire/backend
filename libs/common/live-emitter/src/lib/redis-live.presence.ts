import type { LivePresence } from '@bge/live';
import { livePresenceKey } from '@bge/live';
import { describeThrown } from '@bge/logger';
import type { Redis } from '@bge/redis';
import { SOCKETS_REDIS_CLIENT } from '@bge/redis';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { COUNT_PRESENCE_SCRIPT } from './live-presence.scripts';

/**
 * Reads whether anyone follows a live topic with one script on the sockets
 * database, from any process (#1538): a `ZCOUNT` of the entries that have not
 * expired by Redis's own clock (`COUNT_PRESENCE_SCRIPT`). The api instances
 * write the entries (`LivePresenceRecorder`); a reader never needs a round trip
 * to them.
 *
 * Fails open. When Redis can't be read, `isWatched` answers true, so the caller
 * publishes. That includes a Redis that holds the connection open but stops
 * answering: the sockets client's command timeout rejects the read. The two
 * mistakes don't cost the same: a wasted publish is one stream write that
 * nobody reads, while a false "nobody follows this" would drop frames that
 * someone is waiting for, with nothing to show it happened. The publish itself
 * needs the same Redis, so when it is down both fail, and the publisher already
 * logs that.
 */
@Injectable()
export class RedisLivePresence implements LivePresence {
  private readonly logger = new Logger(RedisLivePresence.name);

  constructor(@Inject(SOCKETS_REDIS_CLIENT) private readonly client: Redis) {}

  async isWatched(topic: string): Promise<boolean> {
    try {
      const followers = await this.client.eval(COUNT_PRESENCE_SCRIPT, 1, livePresenceKey(topic));

      return Number(followers) > 0;
    } catch (error) {
      this.logger.warn(`Live presence read failed, answering watched: topic=${topic}: ${describeThrown(error)}`);

      return true;
    }
  }
}
