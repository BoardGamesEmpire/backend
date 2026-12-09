import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { NotificationsServiceModule } from '@bge/notifications-service';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { EXTENDED_NETWORK_QUEUE } from './extended-network/extended-network-queue.constants';
import { ExtendedNetworkProducer } from './extended-network/extended-network.producer';
import { FriendshipNotificationListener } from './friendship-notification.listener';
import { FriendshipController } from './friendship.controller';
import { FriendshipService } from './friendship.service';

/**
 * The friendship routes. A change queues the extended network's rebuilds,
 * which the worker runs (`ExtendedNetworkConsumerModule`, #497): the queue is
 * registered here for enqueue only. A request and its acceptance notify the
 * people they concern (`FriendshipNotificationListener`, #1649).
 */
@Module({
  imports: [
    AuditContextModule,
    DatabaseModule,
    NotificationsServiceModule,
    BullModule.registerQueue({ name: EXTENDED_NETWORK_QUEUE }),
  ],
  controllers: [FriendshipController],
  providers: [FriendshipService, ExtendedNetworkProducer, FriendshipNotificationListener],
  exports: [FriendshipService],
})
export class FriendshipModule {}
