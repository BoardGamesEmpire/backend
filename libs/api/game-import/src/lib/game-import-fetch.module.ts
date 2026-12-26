import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { LanguageLinkModule } from '@bge/language';
import { NotificationsServiceModule } from '@bge/notifications-service';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { FlowProducerNames, QueueNames } from './constants/queue.constants';
import { ImportLiveListener } from './listeners/import-live.listener';
import { NotificationListener } from './listeners/notification.listener';
import { GameFetchProcessor } from './processors/game-fetch.processor';
import { ImportBatchCompletionService } from './services/batch-completion.service';
import { BatchedFetchService } from './services/batched-fetch.service';
import { FetchJobFailureService } from './services/fetch-job-failure.service';

/**
 * Fetch-side module. Imported by apps/gateway-worker. Owns the BullMQ
 * processor for GameFetch / ExpansionFetch jobs and batched fetch jobs. Depends on the globally-
 * available GatewayRegistryService for actual gateway access.
 *
 * NotificationListener runs here as well as in the consumer module: fetch
 * failures emit JobFailed in THIS process, and the in-process event bus
 * doesn't cross process boundaries. Guarded terminal transitions ensure a
 * failure is emitted exactly once across the two processes, so dual
 * registration cannot duplicate notifications.
 *
 * ImportLiveListener runs here for the same reason: a fetch job's start is
 * emitted in this process, and so are its failure and the batch's completion
 * when it is the one that ends the batch, so the import progress live topic
 * would miss them without it (#1541). It needs
 * `LIVE_PUBLISHER`, which the app provides through `LiveEmitterModule` (#1538).
 */
@Module({
  imports: [
    AuditContextModule,
    DatabaseModule,
    // Translates a job's language tag for its DataGateway (#39).
    LanguageLinkModule,
    NotificationsServiceModule,
    // Consumer-side registration only. Retry/backoff and removeOn* are set at
    // PRODUCE time on the flow nodes (FETCH_JOB_OPTS in import-flow.builder) —
    // `defaultJobOptions` here would be a silent no-op, since fetch jobs are
    // produced by the coordinator's / worker's FlowProducer, not through this
    // Queue instance.
    BullModule.registerQueue({ name: QueueNames.GatewayFetch }),
    // A batched fetch produces here too (#928): it adds each game's import job
    // to GamesImport, and falls back to one ordinary flow per game through the
    // flow producer when its DataGateway no longer fetches many games.
    BullModule.registerQueue({ name: QueueNames.GamesImport }),
    BullModule.registerFlowProducer({ name: FlowProducerNames.GamesImport }),
  ],
  providers: [
    BatchedFetchService,
    FetchJobFailureService,
    GameFetchProcessor,
    ImportBatchCompletionService,
    ImportLiveListener,
    NotificationListener,
  ],
})
export class GameImportFetchModule {}
