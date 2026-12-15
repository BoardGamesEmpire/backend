import { LIVE_PRESENCE, LIVE_PUBLISHER } from '@bge/live';
import { Global, Module } from '@nestjs/common';
import { EmitterLivePublisher } from './emitter-live.publisher';
import { RedisLivePresence } from './redis-live.presence';

/**
 * Provides `LIVE_PUBLISHER` in a process with no Socket.IO server, over the
 * emitter (#1538), and `LIVE_PRESENCE`, which reads whether anyone follows a
 * live topic. It needs `SOCKETS_REDIS_CLIENT`, so the process configures
 * `sockets` on `RedisModule.forRootAsync`. The api doesn't import it: it
 * provides `LIVE_PUBLISHER` from its own namespace, and imports
 * `LivePresenceModule` for presence, which also records it.
 */
@Global()
@Module({
  exports: [LIVE_PRESENCE, LIVE_PUBLISHER],
  providers: [
    EmitterLivePublisher,
    RedisLivePresence,
    { provide: LIVE_PRESENCE, useExisting: RedisLivePresence },
    { provide: LIVE_PUBLISHER, useExisting: EmitterLivePublisher },
  ],
})
export class LiveEmitterModule {}
