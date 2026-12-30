/**
 * The name of the import progress live topic type, the part of a live topic
 * string before the colon (#1541).
 */
export const IMPORT_LIVE_TOPIC_TYPE = 'import';

/**
 * The live topic of one import batch, `import:<batchId>` (#1541). Whoever may
 * poll `GET /games/import/:batchId` may follow it, a batch of products included (#1576). Clients and e2e specs import
 * this to build the string a subscribe frame carries.
 */
export function importBatchTopic(batchId: string): string {
  return `${IMPORT_LIVE_TOPIC_TYPE}:${batchId}`;
}

/**
 * The frame names of an import batch's live topic (#1541). Each carries ids and
 * a status only, and a job's frame the entity it imports, a game or a product
 * (#1576): a client fetches the rest through `GET /games/import/:batchId`.
 *
 * Frames can arrive out of order. The gateway worker publishes a job's start
 * and the worker its completion, each over its own Redis connection, so nothing
 * orders frames from the two processes. A client keeps a job's status moving
 * forward only: once a job is `Completed` or `Failed`, a later
 * `import:job-started` for it changes nothing. `import:batch-completed` can
 * also arrive before the last job's frame, so a client that wants every job's
 * final state reads the batch through REST when it arrives (#1541).
 */
export enum ImportLiveFrames {
  JobStarted = 'import:job-started',
  JobCompleted = 'import:job-completed',
  JobFailed = 'import:job-failed',
  BatchCompleted = 'import:batch-completed',
}
