import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { FlowProducerNames, QueueNames } from './constants/queue.constants';
import { BatchedImportEnqueuerService } from './services/batched-import-enqueuer.service';
import { ImportDispatcherService } from './services/import-dispatcher.service';

/**
 * Producer module for importing many games at once: a request's, through
 * ImportDispatcherService (#122), or a sync's, through
 * BatchedImportEnqueuerService (#928). Imported by whichever app hosts the producer; it only
 * enqueues: batched fetch jobs run in the gateway worker, import jobs in the
 * worker.
 */
@Module({
  imports: [
    AuditContextModule,
    DatabaseModule,
    // Producer-side registration only. Retries, backoff and priority are set
    // on each job as it is added (BATCHED_FETCH_JOB_OPTS, the flow builders).
    BullModule.registerQueue({ name: QueueNames.GamesImport }, { name: QueueNames.GatewayFetch }),
    BullModule.registerFlowProducer({ name: FlowProducerNames.GamesImport }),
  ],
  providers: [BatchedImportEnqueuerService, ImportDispatcherService],
  exports: [BatchedImportEnqueuerService, ImportDispatcherService],
})
export class GameImportBatchModule {}
