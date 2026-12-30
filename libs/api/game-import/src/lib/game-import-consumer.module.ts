import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { LanguageLinkModule } from '@bge/language';
import { NotificationsServiceModule } from '@bge/notifications-service';
import { ServicesModule } from '@bge/services';
import { VocabularyLinkModule } from '@bge/vocabulary';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { FlowProducerNames, QueueNames } from './constants/queue.constants';
import { GameWatchListener } from './listeners/game-watch.listener';
import { ImportActivityListener } from './listeners/import-activity.listener';
import { ImportLiveListener } from './listeners/import-live.listener';
import { NotificationListener } from './listeners/notification.listener';
import { GameImportProcessor } from './processors/game-import.processor';
import { ProductImportHandler } from './processors/product-import.handler';
import { BaseGameLinkService } from './services/base-game-link.service';
import { ImportBatchCompletionService } from './services/batch-completion.service';
import { ExpansionSpawnerService } from './services/expansion-spawner.service';
import { GameUpsertService } from './services/game.service';
import { PersonUpsertService } from './services/person.service';
import { PlatformUpsertService } from './services/platform.service';
import { ProductGameLinkService } from './services/product-game-link.service';
import { ProductUpsertService } from './services/product-upsert.service';
import { ReleaseGraphResolver } from './services/release-graph.resolver';

/**
 * Consumer-side module, imported by apps/worker. ImportLiveListener needs
 * `LIVE_PUBLISHER`, which the app provides through `LiveEmitterModule` (#1538).
 */
@Module({
  imports: [
    AuditContextModule,
    DatabaseModule,
    LanguageLinkModule,
    NotificationsServiceModule,
    // ServiceAccountService: imported games and products are owned by the service account.
    ServicesModule,
    // Platforms, categories, mechanics and families resolve through their links (#718).
    VocabularyLinkModule,
    // GamesImport: consumed here (GameImportProcessor) and produced (spawner).
    // GatewayFetch: producer only — the spawner enqueues expansion fetch jobs,
    // but this app registers NO fetch @Processor, so the worker never calls a
    // gateway (that stays exclusively in apps/gateway-worker).
    BullModule.registerQueue({ name: QueueNames.GamesImport }, { name: QueueNames.GatewayFetch }),
    BullModule.registerFlowProducer({ name: FlowProducerNames.GamesImport }),
  ],
  providers: [
    BaseGameLinkService,
    ExpansionSpawnerService,
    GameImportProcessor,
    GameUpsertService,
    GameWatchListener,
    ImportBatchCompletionService,
    ImportActivityListener,
    ImportLiveListener,
    NotificationListener,
    PersonUpsertService,
    PlatformUpsertService,
    ProductGameLinkService,
    ProductImportHandler,
    ProductUpsertService,
    ReleaseGraphResolver,
  ],
})
export class GameImportConsumerModule {}
