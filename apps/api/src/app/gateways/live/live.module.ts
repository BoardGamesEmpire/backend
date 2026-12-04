import { AuditContextModule } from '@bge/actor-context';
import { ActorContextTransportModule } from '@bge/actor-context-transport';
import { AuthModule } from '@bge/auth';
import { I18nConfigModule } from '@bge/i18n';
import { LIVE_PUBLISHER } from '@bge/live';
import { Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { WsFrameScope } from '../base/ws-frame-scope';
import { WsTranslator } from '../base/ws-translator';
import { LiveTopicRegistry } from './live-topic.registry';
import { LiveGateway } from './live.gateway';
import { SocketLivePublisher } from './socket-live.publisher';

/**
 * The live namespace (#1533): the gateway, the registry that finds every live
 * topic type by discovery, and the publisher the gateway attaches its
 * namespace to.
 *
 * Global so that a provider in any feature module can inject `LIVE_PUBLISHER`
 * knowing only `@bge/live`, never importing this module.
 *
 * The other imports are what the gateway and the guards and filter
 * `AuthenticatedGateway` binds resolve from this module: `AuthService` for the
 * handshake and the session guard, `WsActorScope` for each frame's scope,
 * `AuditContextService` for the error filter, and `LocaleResolutionService`
 * for the translator. `WsFrameScope` and `WsTranslator` hold no state, so this
 * module provides its own, as AppModule does for `games/search`.
 */
@Global()
@Module({
  imports: [ActorContextTransportModule, AuditContextModule, AuthModule, DiscoveryModule, I18nConfigModule],
  providers: [
    WsFrameScope,
    WsTranslator,
    LiveTopicRegistry,
    SocketLivePublisher,
    { provide: LIVE_PUBLISHER, useExisting: SocketLivePublisher },
    LiveGateway,
  ],
  exports: [LIVE_PUBLISHER],
})
export class LiveModule {}
