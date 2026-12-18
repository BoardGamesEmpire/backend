import { DatabaseService, JobStatus, Prisma } from '@bge/database';
import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { PersistedJobFailure } from '../interfaces/import-job.interface';
import type { JobFailureContext } from '../utils/emit-job-failed';
import { emitJobFailedEvents } from '../utils/emit-job-failed';
import { ImportAlreadyFailedError } from '../utils/import-already-failed.error';
import { sanitizeImportError } from '../utils/sanitize-import-error';
import { ImportBatchCompletionService } from './batch-completion.service';

/**
 * Fails one game's Job row from the fetch side: a fetch job's last failed
 * attempt, and each game of a batched fetch, whether the DataGateway answered
 * it not found or the job gave up on the games it still held (#928).
 *
 * The caller opens the actor scope, so the write and the events are
 * attributed to the user who started the import.
 */
@Injectable()
export class FetchJobFailureService {
  constructor(
    private readonly db: DatabaseService,
    private readonly events: EventEmitter2,
    private readonly batchCompletion: ImportBatchCompletionService,
  ) {}

  async fail(context: JobFailureContext, error: Error): Promise<void> {
    // The row already holds the failure an earlier attempt wrote, with its raw
    // error. Backfilling this attempt's would hide the real cause (#928).
    if (error instanceof ImportAlreadyFailedError) {
      return;
    }

    // Start of the terminal-failure unit of work (guarded write + emits).
    const initiatedAt = new Date();
    const { jobId, batchId } = context;

    const sanitized = sanitizeImportError(error, 'fetch');
    const persistedFailure: PersistedJobFailure = { errorCode: sanitized.code, error: sanitized.message };

    // Guarded transition: a fetch job's row is shared with its parent import
    // job, whose deferred cascade failure (failParentOnFailure sets a
    // `defa` marker and re-queues it) fires GameImportProcessor.onFailed
    // in another process. GameFetchProcessor writes before the job fails,
    // so the parent finds the row Failed; a failure from outside its
    // processJob can still lose that race. Whichever handler wins the
    // Pending/Running → Failed transition emits the failure events; the
    // loser must not double-emit, and the fetch job's own onFailed after
    // processJob's write is a loser too.
    //
    // `error` (raw, DB column only) is for operator debugging via direct
    // DB access. `result` (sanitized) is what GET /games/import/:batchId
    // — deliberately not owner-scoped — actually returns.
    const transitioned = await this.db.job.updateMany({
      where: { id: jobId, status: { in: [JobStatus.Pending, JobStatus.Running] } },
      data: {
        status: JobStatus.Failed,
        error: error.message,
        // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma's InputJsonValue needs an index signature, which an interface lacks, so the types aren't comparable and the cast goes through unknown (#1321)
        result: persistedFailure as unknown as Prisma.InputJsonValue,
      },
    });

    if (transitioned.count === 0) {
      // The fetch job's processJob failed the row already, or the
      // import-side cascade handler won the race. The winner already persisted
      // its sanitized {errorCode,error} to Job.result AND emitted the
      // webhook / notification off it. Backfill ONLY the raw Job.error
      // column (operator/debug) with the real gateway error — deliberately
      // NOT result. Rewriting the classification here (fetch → GATEWAY_ERROR
      // over the winner's INTERNAL_ERROR) would make the REST status
      // endpoint disagree with the already-emitted webhook/notification,
      // breaking the guarantee that every external surface shares one
      // classification. Consistency wins over the marginally more accurate
      // code; the real cause is preserved in Job.error for operators.
      await this.db.job.updateMany({
        where: { id: jobId, status: JobStatus.Failed },
        data: { error: error.message },
      });
      return;
    }

    emitJobFailedEvents(this.events, context, sanitized, initiatedAt);

    await this.batchCompletion.checkAndEmit(batchId);
  }
}
