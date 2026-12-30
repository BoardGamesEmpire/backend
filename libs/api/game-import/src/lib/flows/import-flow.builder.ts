import type { JobActorMeta } from '@bge/queue-actor-context';
import { wrapJobData } from '@bge/queue-actor-context';
import type { FlowJob, JobsOptions } from 'bullmq';
import { BACKGROUND_JOB_PRIORITY, JobNames, QueueNames } from '../constants/queue.constants';
import type { GameImportJobPayload, ProductImportJobPayload } from '../interfaces/import-job.interface';

const KEEP_HISTORY = {
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 500 },
} as const satisfies JobsOptions;

/**
 * Options for the import (persist) nodes — GameImport / ExpansionImport.
 *
 * Deliberately NO `attempts`: an import node is also the cascade target of its
 * fetch child's `failParentOnFailure`. With `attempts > 1`, a force-failed
 * parent lands in `onFailed` with `attemptsMade < attempts`, so the retry guard
 * early-returns and skips the Failed transition + expansion-cancellation sweep
 * — hanging the batch. The persist step is near-deterministic anyway, so a
 * single attempt is correct; retries live on the fetch nodes below.
 */
export const IMPORT_JOB_OPTS: JobsOptions = { ...KEEP_HISTORY };

/**
 * Options for the fetch (gateway) child nodes — GameFetch / ExpansionFetch.
 * Transient failures live here, so this is where retries + backoff belong.
 * `failParentOnFailure` cascades a persistent fetch failure to its own import
 * parent so the import never waits forever on a dead fetch.
 */
export const FETCH_JOB_OPTS: JobsOptions = {
  ...KEEP_HISTORY,
  attempts: 3,
  backoff: { type: 'exponential', delay: 2_000 },
  failParentOnFailure: true,
};

/**
 * Options for a batched fetch job (`JobNames.GamesFetch`), with
 * {@link priorityOpts} added at enqueue. It retries a failed FetchGames call as
 * a fetch node does. It has no parent, so nothing to fail on failure: its
 * `failed` handler fails the Job rows of the games it still holds (#928).
 */
export const BATCHED_FETCH_JOB_OPTS: JobsOptions = {
  ...KEEP_HISTORY,
  attempts: 3,
  backoff: { type: 'exponential', delay: 2_000 },
};

/**
 * The priority an import's jobs take: the background priority for a
 * background import, and no `priority` key at all otherwise. BullMQ runs a job
 * with no priority (or priority 0) before every prioritized one, so a
 * user-started import sets none and always runs first (#928).
 */
export function priorityOpts(payload: { background?: boolean }): Pick<JobsOptions, 'priority'> {
  return payload.background ? { priority: BACKGROUND_JOB_PRIORITY } : {};
}

/**
 * Builds one import flow — an import (persist) parent with its single fetch
 * child. Shared by the base flow (coordinator), each expansion flow (spawner)
 * and a product's flow; they differ only in the job names and the payload
 * shape. Both nodes' BullMQ jobId is pinned to the Job row id, so it is stable
 * across retries (idempotent re-add) and `bullmqJobId` equals the row id.
 */
function buildImportFlow(
  names: { readonly fetch: JobNames; readonly import: JobNames },
  payload: GameImportJobPayload | ProductImportJobPayload,
  meta: JobActorMeta,
): FlowJob {
  return {
    name: names.import,
    queueName: QueueNames.GamesImport,
    data: wrapJobData(payload, meta),
    opts: { jobId: payload.jobId, ...IMPORT_JOB_OPTS, ...priorityOpts(payload) },
    children: [
      {
        name: names.fetch,
        queueName: QueueNames.GatewayFetch,
        // The fetch payload is a subset of the import payload; the extra
        // import-only fields (e.g. expansionExternalIds) are harmless to the
        // fetch processor, which reads only what GameFetchJobPayload declares.
        data: wrapJobData({ ...payload }, meta),
        opts: { jobId: payload.jobId, ...FETCH_JOB_OPTS, ...priorityOpts(payload) },
      },
    ],
  };
}

/** Import flow of a requested game or an added base game: `GameImport` parent + its `GameFetch` child. */
export function buildBaseFlow(payload: GameImportJobPayload, meta: JobActorMeta): FlowJob {
  return buildImportFlow({ import: JobNames.GameImport, fetch: JobNames.GameFetch }, payload, meta);
}

/**
 * Expansion import flow: `ExpansionImport` parent + its `ExpansionFetch` child.
 * An independent root flow (no base parent) sharing the batchId — so an
 * expansion failure never cascades to the already-completed base. Spawned by
 * the base processor and enqueued with `FlowProducer.addBulk`.
 */
export function buildExpansionFlow(payload: GameImportJobPayload, meta: JobActorMeta): FlowJob {
  return buildImportFlow({ import: JobNames.ExpansionImport, fetch: JobNames.ExpansionFetch }, payload, meta);
}

/** Import flow of a requested product: `ProductImport` parent + its `ProductFetch` child (#1576). */
export function buildProductFlow(payload: ProductImportJobPayload, meta: JobActorMeta): FlowJob {
  return buildImportFlow({ import: JobNames.ProductImport, fetch: JobNames.ProductFetch }, payload, meta);
}
