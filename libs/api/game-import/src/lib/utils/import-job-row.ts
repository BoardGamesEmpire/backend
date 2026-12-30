import type { ContentFormat, DatabaseService } from '@bge/database';
import { JobStatus } from '@bge/database';
import { ImportJobGoneError } from './import-job-gone.error';

/**
 * Moves an import job's row to Running, or leaves a finished one as it is, and
 * records the job's own BullMQ id. `startedAt` is owned by the fetch processor,
 * set on the first Pending → Running transition, so it isn't pushed later here.
 *
 * Guarded against terminal states: a row cancelled by its base's failure sweep
 * must not be resurrected by a flow that was already in flight.
 *
 * Throws when the row is gone, rather than finished: its batch was deleted
 * after Redis took the job. Importing would announce nothing, and asking for it
 * again would then read as a re-import and announce nothing either (#122).
 */
export async function markImportRunning(
  db: Pick<DatabaseService, 'job'>,
  jobId: string,
  bullmqJobId: string,
): Promise<void> {
  const { count } = await db.job.updateMany({
    where: { id: jobId, status: { in: [JobStatus.Pending, JobStatus.Running] } },
    data: { status: JobStatus.Running, bullmqJobId },
  });

  if (count === 0 && (await db.job.findUnique({ where: { id: jobId }, select: { id: true } })) === null) {
    throw new ImportJobGoneError(jobId);
  }
}

/**
 * The content format the DataGateway's free text arrives in, as its last
 * interview stored it. Null when it declared none, or when its row is gone,
 * and the text is then read as plain text.
 */
export async function contentFormatOf(
  db: Pick<DatabaseService, 'dataGateway'>,
  gatewayId: string,
): Promise<ContentFormat | null> {
  const gateway = await db.dataGateway.findUnique({ where: { id: gatewayId }, select: { contentFormat: true } });

  return gateway?.contentFormat ?? null;
}
