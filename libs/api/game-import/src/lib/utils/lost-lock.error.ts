/**
 * A batched fetch attempt found it no longer holds its job's lock: BullMQ's
 * stalled-job check has queued the job again, and another attempt may be
 * running. This attempt stops before it hands off, fails or narrows anything,
 * so it can't write over the newer attempt's work. Its throw fails to move
 * the job, so the job's `failed` handler never runs for it (#928).
 */
export class LostLockError extends Error {
  constructor(jobName: string, jobId: string | undefined) {
    super(`${jobName} id=${jobId} lost its lock; leaving the job to the attempt that holds it`);
    this.name = 'LostLockError';
  }
}
