import type { LivePublisher } from '@bge/live';
import { LIVE_PUBLISHER } from '@bge/live';
import { describeThrown } from '@bge/logger';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { ImportEvents } from '../constants/queue.constants';
import type {
  ImportJobCompletedEvent,
  ImportJobFailedEvent,
  ImportJobStartedEvent,
  ProductImportJobCompletedEvent,
} from '../events/import.events';
import type { ImportBatchCompletedEvent } from '../interfaces/import-job.interface';
import { ImportLiveFrames, importBatchTopic } from '../live/import-live.constants';

/**
 * Publishes an import batch's progress to its live topic, `import:<batchId>`
 * (#1541). A client that follows the batch learns that a job started, finished
 * or failed, and that the batch is done, without polling
 * `GET /games/import/:batchId`.
 *
 * Registered in both worker processes, for the reason `NotificationListener` is:
 * each emits its own events on an in-process bus that doesn't cross processes.
 * The gateway worker emits a job's start, when its fetch job begins. The worker
 * emits its completion. A failure and the batch's completion are emitted by
 * whichever process finishes the job or the batch.
 *
 * A frame carries ids, the entity (a game or a product, #1576) and a status
 * only, never a title, an error or a count:
 * whoever may follow the batch fetches the rest through the REST route, which
 * checks them again (#1541).
 *
 * A publish failure is logged here at warn, once, and goes no further. `LivePublisher`
 * is `void` and a worker's emitter logs a failed write itself, so this guards
 * only a publisher that throws before it writes. `@OnEvent` listeners never
 * throw into `emit()`, but Nest's wrapper would log the failure without the
 * live topic and frame this line names.
 */
@Injectable()
export class ImportLiveListener {
  private readonly logger = new Logger(ImportLiveListener.name);

  constructor(@Inject(LIVE_PUBLISHER) private readonly publisher: LivePublisher) {}

  @OnEvent(ImportEvents.BatchComplete, { async: true })
  async handleBatchCompleted(event: ImportBatchCompletedEvent): Promise<void> {
    this.publish(event.batchId, ImportLiveFrames.BatchCompleted, { batchId: event.batchId, status: event.status });
  }

  @OnEvent(ImportEvents.JobCompleted, { async: true })
  async handleJobCompleted(event: ImportJobCompletedEvent): Promise<void> {
    this.publish(event.batchId, ImportLiveFrames.JobCompleted, {
      entity: event.entity,
      externalId: event.externalId,
      gameId: event.after.gameId,
      jobId: event.subjectId,
      status: event.after.status,
    });
  }

  @OnEvent(ImportEvents.JobFailed, { async: true })
  async handleJobFailed(event: ImportJobFailedEvent): Promise<void> {
    this.publish(event.batchId, ImportLiveFrames.JobFailed, {
      entity: event.entity,
      externalId: event.externalId,
      jobId: event.subjectId,
      status: event.after.status,
    });
  }

  @OnEvent(ImportEvents.JobStarted, { async: true })
  async handleJobStarted(event: ImportJobStartedEvent): Promise<void> {
    this.publish(event.batchId, ImportLiveFrames.JobStarted, {
      entity: event.entity,
      externalId: event.externalId,
      jobId: event.subjectId,
      status: event.after.status,
    });
  }

  /** A product job's completed frame names its product where a game job's names its game (#1576). */
  @OnEvent(ImportEvents.ProductJobCompleted, { async: true })
  async handleProductJobCompleted(event: ProductImportJobCompletedEvent): Promise<void> {
    this.publish(event.batchId, ImportLiveFrames.JobCompleted, {
      entity: event.entity,
      externalId: event.externalId,
      jobId: event.subjectId,
      productId: event.productId,
      status: event.after.status,
    });
  }

  private publish(batchId: string, frame: ImportLiveFrames, data: object): void {
    try {
      this.publisher.publish(importBatchTopic(batchId), frame, data);
    } catch (error) {
      // Warn, as the emitter does: a frame is a hint, and a dropped one needs no operator (#1538).
      this.logger.warn(`Failed to publish live frame ${frame} for batchId=${batchId}: ${describeThrown(error)}`);
    }
  }
}
