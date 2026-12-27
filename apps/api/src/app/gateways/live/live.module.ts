import { AuditContextModule } from '@bge/actor-context';
import { ActorContextTransportModule } from '@bge/actor-context-transport';
import { AuthModule } from '@bge/auth';
import { I18nConfigModule } from '@bge/i18n';
import { LIVE_PUBLISHER } from '@bge/live';
import { LivePresenceModule } from '@bge/live-emitter';
import { Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { WsFrameScope } from '../base/ws-frame-scope';
import { WsTranslator } from '../base/ws-translator';
import { LiveFrameOrder } from './live-frame-order';
import { LiveRecheck } from './live-recheck.service';
import { LiveSignalInterval } from './live-signal-interval';
import { LiveSubscriptions } from './live-subscriptions';
import { LiveSweep } from './live-sweep.service';
import { LiveTopicRegistry } from './live-topic.registry';
import { LiveGateway } from './live.gateway';
import { ServerLogsLiveTopic } from './server-logs.live-topic';
import { ServerLogsRelay } from './server-logs.relay';
import { SessionEndRelay } from './session-end.relay';
import { SocketLivePublisher } from './socket-live.publisher';

/**
 * The live namespace (#1533): the gateway, the registry that finds every live
 * topic type by discovery, and the publisher the gateway attaches its
 * namespace to.
 *
 * Global so that a provider in any feature module can inject `LIVE_PUBLISHER`
 * knowing only `@bge/live`, never importing this module.
 *
 * The other imports are what the gateway, the guards `AuthenticatedGateway`
 * binds and `LiveFrameFilter` resolve from this module: `AuthService` for the
 * handshake and the session guard, `WsActorScope` for each frame's scope,
 * `AuditContextService` for the error filter, and `LocaleResolutionService`
 * for the translator. `WsFrameScope` and `WsTranslator` hold no state, so this
 * module provides its own, as AppModule does for `games/search`.
 * `LiveFrameOrder` is shared by the gateway and its filter, which ends a frame
 * refused before its handler. `LiveSignalInterval` drops a signal repeated too
 * soon (#1549).
 *
 * `LiveRecheck` checks subscribers again when a domain event may have changed
 * their access, and `LiveSubscriptions` is the bookkeeping it shares with the
 * gateway (#1534). The re-check also needs `EventEmitter2` and
 * `AbilityService`, and this module imports neither's module: both are
 * global, mounted by AppModule. Importing `EventEmitterModule.forRoot()`
 * here would make a second emitter, on which no service emits.
 *
 * `LiveSweep` checks, every five minutes, what changes with no domain event:
 * the session of every authenticated namespace's sockets, and every live
 * subscription's access (#1537). Its interval runs on the `ScheduleModule`
 * AppModule mounts; where none is mounted, as in most specs, it never fires.
 *
 * `SessionEndRelay` closes the sockets of a session as the session storage
 * announces its end, on every authenticated namespace, and tells the other
 * api processes (#1535). It listens on the global `EventEmitter2`.
 *
 * `LivePresenceModule` lets any process ask whether anyone follows a live
 * topic (#1538). It provides `LIVE_PRESENCE`, which this global module passes
 * on by exporting the module, and the recorder the gateway attaches to its
 * namespace, so this instance's followers are written to Redis. It needs
 * `SOCKETS_REDIS_CLIENT`, which AppModule configures.
 *
 * `ServerLogsLiveTopic` admits a server admin to the server's logs, and
 * `ServerLogsRelay` sends them the records every process role publishes
 * (#876). They live here and not in a feature module because the relay emits
 * to its own sockets one by one, which needs the namespace. The relay takes
 * its connection from `SOCKETS_REDIS_CLIENT` too.
 */
@Global()
@Module({
  imports: [
    ActorContextTransportModule,
    AuditContextModule,
    AuthModule,
    DiscoveryModule,
    I18nConfigModule,
    LivePresenceModule,
  ],
  providers: [
    WsFrameScope,
    WsTranslator,
    LiveFrameOrder,
    LiveRecheck,
    LiveSignalInterval,
    LiveSubscriptions,
    LiveSweep,
    SessionEndRelay,
    ServerLogsLiveTopic,
    ServerLogsRelay,
    LiveTopicRegistry,
    SocketLivePublisher,
    { provide: LIVE_PUBLISHER, useExisting: SocketLivePublisher },
    LiveGateway,
  ],
  exports: [LIVE_PUBLISHER, LivePresenceModule],
})
export class LiveModule {}
