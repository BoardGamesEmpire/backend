import { LIVE_PUBLISHER } from '@bge/live';
import { Global, Module } from '@nestjs/common';
import { EmitterLivePublisher } from './emitter-live.publisher';

/**
 * Provides `LIVE_PUBLISHER` in a process with no Socket.IO server, over the
 * emitter (#1538). It needs `SOCKETS_REDIS_CLIENT`, so the process configures
 * `sockets` on `RedisModule.forRootAsync`. The api doesn't import it: it
 * provides `LIVE_PUBLISHER` from its own namespace.
 */
@Global()
@Module({
  exports: [LIVE_PUBLISHER],
  providers: [EmitterLivePublisher, { provide: LIVE_PUBLISHER, useExisting: EmitterLivePublisher }],
})
export class LiveEmitterModule {}
