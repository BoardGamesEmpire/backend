import type { DatabaseService } from '@bge/database';
import { JobStatus } from '@bge/database';
import { webhookEnvelope, WebhookEventType } from '@bge/webhooks';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { ImportJobEventContext } from '../events/import.events';
import { ImportJobStartedEvent } from '../events/import.events';

/**
 * Moves one game's Job row Pending → Running when its fetch starts, and emits
 * the started events on that transition only. Retries, delays and a batched
 * fetch's later runs find the row Running and emit nothing. Shared by a fetch
 * job, a product's included, and each game of a batched fetch (#928).
 *
 * Answers the row's status: Running once this call or an earlier one started
 * it, or whatever status an earlier attempt left, such as Failed when it
 * failed the row and then stopped before BullMQ recorded the failure (#928).
 * Undefined when the row is gone.
 *
 * Actor / source / correlationId ride CLS (the caller runs inside the job's
 * actor scope), so the event carries only row state + context.
 */
export async function startFetchJobRow(
  db: Pick<DatabaseService, 'job'>,
  events: EventEmitter2,
  context: ImportJobEventContext & { jobId: string },
  bullmqJobId: string | undefined,
  initiatedAt: Date,
): Promise<JobStatus | undefined> {
  const { jobId, batchId, gatewayId, externalId, origin, entity } = context;

  const transitioned = await db.job.updateMany({
    where: { id: jobId, status: JobStatus.Pending },
    data: { status: JobStatus.Running, startedAt: new Date(), bullmqJobId },
  });

  if (transitioned.count !== 1) {
    const row = await db.job.findUnique({ where: { id: jobId }, select: { status: true } });

    return row?.status;
  }

  events.emit(
    ImportJobStartedEvent.eventName,
    new ImportJobStartedEvent(
      { id: jobId, status: JobStatus.Pending },
      { id: jobId, status: JobStatus.Running },
      { batchId, gatewayId, externalId, origin, entity },
      initiatedAt,
    ),
  );

  events.emit(
    WebhookEventType.ImportJobStarted,
    webhookEnvelope({
      subjectId: jobId,
      occurrenceId: jobId,
      data: { jobId, batchId, gatewayId, externalId, origin, entity },
    }),
  );

  return JobStatus.Running;
}
