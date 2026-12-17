import { LIVE_PRESENCE } from '@bge/live';
import { Module } from '@nestjs/common';
import { LivePresenceRecorder } from './live-presence.recorder';
import { RedisLivePresence } from './redis-live.presence';

/**
 * Presence of live topics for the api (#1538): the reader any code can inject
 * as `LIVE_PRESENCE`, and the recorder the live gateway attaches to its
 * namespace so this instance's followers are counted. It needs
 * `SOCKETS_REDIS_CLIENT`, so the api configures `sockets` on
 * `RedisModule.forRootAsync`.
 *
 * The worker processes get the reader alone, from `LiveEmitterModule`.
 */
@Module({
  exports: [LIVE_PRESENCE, LivePresenceRecorder],
  providers: [RedisLivePresence, { provide: LIVE_PRESENCE, useExisting: RedisLivePresence }, LivePresenceRecorder],
})
export class LivePresenceModule {}
