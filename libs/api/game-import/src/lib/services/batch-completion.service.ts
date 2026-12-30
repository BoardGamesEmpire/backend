import type { Prisma } from '@bge/database';
import { DatabaseService, JobStatus } from '@bge/database';
import { logFailure } from '@bge/logger';
import { WebhookEventType, webhookEnvelope } from '@bge/webhooks';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { IMPORT_JOB_TYPES } from '../constants/import-job-types';
import { ImportEvents } from '../constants/queue.constants';
import type { ImportBatchCompletedEvent, ImportBatchCounts } from '../interfaces/import-job.interface';
import { deriveBatchStatus, isTerminal } from '../utils/batch-status';

/**
 * Detects import-batch completion. Called by both the import processor
 * (apps/worker) and the fetch processor (apps/gateway-worker) after any
 * terminal Job-row write; whichever process transitions the batch's last
 * job emits `ImportEvents.BatchComplete` plus the webhook-eligible
 * `game.import-batch.completed.v1` envelope.
 *
 * Exactly-once is best-effort: two jobs reaching terminal state
 * concurrently in different processes can both observe "all terminal"
 * and double-emit. Webhook deliveries dedup on the batchId occurrenceId;
 * in-process listeners must tolerate a duplicate. The REST status
 * endpoint derives batch status from the Job rows directly and is
 * unaffected.
 */
@Injectable()
export class ImportBatchCompletionService {
  private readonly logger = new Logger(ImportBatchCompletionService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Emits batch-completion events when every job in the batch is
   * terminal. Never throws — a completion-signal failure must not fail
   * the job write that triggered it.
   */
  async checkAndEmit(batchId: string): Promise<void> {
    try {
      // Cheap gate first: this runs after every terminal write in the batch,
      // so the common case (batch still open) must not fetch full rows.
      const openJobs = await this.db.job.count({
        where: {
          batchId,
          type: { in: [...IMPORT_JOB_TYPES] },
          status: { in: [JobStatus.Pending, JobStatus.Running] },
        },
      });
      if (openJobs > 0) {
        return;
      }

      const jobs = await this.db.job.findMany({
        where: { batchId, type: { in: [...IMPORT_JOB_TYPES] } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          payload: true,
          status: true,
          parentJobId: true,
          userId: true,
          importBatch: { select: { correlationId: true } },
        },
      });

      if (jobs.length === 0 || jobs.some((job) => !isTerminal(job.status))) {
        return;
      }

      // A webhook has one subject, so a batch of several requested games is
      // delivered under its first (#122).
      const requestedJob = firstRequested(jobs) ?? jobs[0];
      const status = deriveBatchStatus(jobs.map((job) => job.status));

      const counts = jobs.reduce<ImportBatchCounts>(
        (acc, job) => {
          acc.completed += job.status === JobStatus.Completed ? 1 : 0;
          acc.failed += job.status === JobStatus.Failed ? 1 : 0;
          acc.cancelled += job.status === JobStatus.Cancelled ? 1 : 0;
          return acc;
        },
        { total: jobs.length, completed: 0, failed: 0, cancelled: 0 },
      );

      this.logger.log(`Import batch complete: batchId=${batchId} status=${status} total=${counts.total}`);

      // Aggregate signal over many rows (each Job transition is audited
      // individually) — deliberately a plain payload, not a MutationEvent,
      // so the audit listener intentionally ignores it.
      this.events.emit(ImportEvents.BatchComplete, {
        batchId,
        correlationId: requestedJob.importBatch?.correlationId ?? '',
        status,
        counts,
        userId: requestedJob.userId,
      } satisfies ImportBatchCompletedEvent);

      this.events.emit(
        WebhookEventType.ImportBatchCompleted,
        webhookEnvelope({
          subjectId: requestedJob.id,
          occurrenceId: batchId,
          data: { batchId, status, counts },
        }),
      );
    } catch (err) {
      logFailure(this.logger, `Batch completion check failed for batchId=${batchId}`, err);
    }
  }
}

type RequestedJobRow = Pick<Prisma.JobGetPayload<object>, 'parentJobId' | 'payload'>;

/**
 * The job of the game or product the request named first. Rows of one insert share a
 * createdAt and have random ids, so the order they are read in doesn't say
 * (#122). The one job of a sync's batch has no position and needs none.
 */
function firstRequested<T extends RequestedJobRow>(jobs: readonly T[]): T | undefined {
  return jobs
    .filter((job) => job.parentJobId === null)
    .reduce<T | undefined>(
      (first, job) => (first === undefined || positionOf(job) < positionOf(first) ? job : first),
      undefined,
    );
}

function positionOf({ payload }: RequestedJobRow): number {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma types a JSON column as JsonValue; every producer writes a job's payload in this shape (#1321)
  return ((payload ?? {}) as { position?: number }).position ?? 0;
}
