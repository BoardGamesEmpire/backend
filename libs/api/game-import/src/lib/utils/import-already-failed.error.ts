import { UnrecoverableError } from 'bullmq';

/**
 * A fetch job ran again after its row was failed: the worker failed the row,
 * then stopped before BullMQ recorded the failure, and BullMQ's stalled-job
 * check queued the job again. The row and its failure events already carry the
 * outcome, so this attempt fetches nothing. A fetch that succeeded now would
 * import a game the user was told had failed (#928).
 *
 * It is unrecoverable, so BullMQ fails the job, and its parent import job with
 * it, without another try. BullMQ recognises it by its class, which extends
 * `UnrecoverableError`.
 */
export class ImportAlreadyFailedError extends UnrecoverableError {
  constructor(jobId: string) {
    super(`Import jobId=${jobId} already failed; this attempt ran again after the failure and fetches nothing`);
  }
}
