import { DatabaseService, DataGatewayCapability, JobStatus, Prisma } from '@bge/database';
import { GatewayRegistryService, GatewayRoutingRefusedError } from '@bge/gateway-registry';
import { ActorAwareWorkerHost } from '@bge/queue-actor-context';
import { guardWorkerEvent } from '@bge/utils';
import { webhookEnvelope, WebhookEventType } from '@bge/webhooks';
import { DataGatewayThrottledError, throttledError } from '@boardgamesempire/gateway-driver-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DelayedError, Job } from 'bullmq';
import { firstValueFrom } from 'rxjs';
import { QueueNames } from '../constants/queue.constants';
import { ImportJobStartedEvent } from '../events/import.events';
import type {
  ExpansionFetchJobPayload,
  GameFetchJobPayload,
  PersistedJobFailure,
} from '../interfaces/import-job.interface';
import { ImportBatchCompletionService } from '../services/batch-completion.service';
import { emitJobFailedEvents } from '../utils/emit-job-failed';
import { GatewayFetchFailedError } from '../utils/gateway-fetch-failed.error';
import { GatewayGameNotFoundError } from '../utils/gateway-game-not-found.error';
import { GatewayThrottledTooLongError } from '../utils/gateway-throttled-too-long.error';
import { ImportAlreadyFailedError } from '../utils/import-already-failed.error';
import { isDelayedError, isFinalFailure, willFailFinally } from '../utils/is-final-failure';
import { sanitizeImportError } from '../utils/sanitize-import-error';
import { decideThrottle } from '../utils/throttle-decision';

/**
 * The longest throttled wait when the system settings row is missing: the
 * column's own default (#928).
 */
const DEFAULT_GATEWAY_THROTTLE_MAX_WAIT_HOURS = 24;

const MS_PER_HOUR = 3_600_000;

/**
 * How long a lock check extends the job's lock: BullMQ's default
 * `lockDuration`, which the gateway fetch worker keeps.
 */
const LOCK_CHECK_EXTENSION_MS = 30_000;

/**
 * Consumes fetch jobs in the gateway-worker. Each job calls a specific gateway's
 * FetchGame RPC via the shared GatewayRegistryService (no callback to the
 * coordinator). The return value is the resolved GameData, stored by BullMQ and
 * consumed by the parent import job via getChildrenValues().
 *
 * Extends ActorAwareWorkerHost: the originating actor + correlation are restored
 * into CLS for the duration of processJob, so gateway-registry reporting and any
 * downstream events are attributed to the user who triggered the import. Every
 * fetch job MUST be enqueued via wrapJobData (GameImportEnqueuerService does) —
 * the base rejects jobs without the __meta envelope; there is no fallback actor.
 *
 * Reports success/failure to the registry to feed auto-disable tracking.
 * failParentOnFailure on the flow's child opts ensures a persistent fetch
 * failure cascades to the parent import.
 */
@Processor(QueueNames.GatewayFetch)
export class GameFetchProcessor extends ActorAwareWorkerHost<
  GameFetchJobPayload | ExpansionFetchJobPayload,
  proto.GameData
> {
  private readonly logger = new Logger(GameFetchProcessor.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly gatewayRegistry: GatewayRegistryService,
    private readonly events: EventEmitter2,
    private readonly batchCompletion: ImportBatchCompletionService,
  ) {
    super();
  }

  protected async processJob(
    job: Job<GameFetchJobPayload | ExpansionFetchJobPayload>,
    token?: string,
  ): Promise<proto.GameData> {
    try {
      return await this.fetchOne(job, token);
    } catch (err) {
      const ending = willFailFinally(job, err);
      const resetsThrottle = this.endsThrottleRun(job, err);

      // An attempt that lost its lock writes nothing: BullMQ's stalled-job
      // check has queued the job again, and another attempt may be running.
      // Its failed row would outlast a newer attempt that imports the game, and
      // its reset would restart that attempt's longest throttled wait. Its
      // throw fails to move the job, so onFailed never runs for it (#928).
      if ((ending || resetsThrottle) && !(await this.holdsLock(job, token))) {
        this.logger.warn(
          `${job.name} jobId=${job.data.jobId} — lost its lock; leaving the job to the attempt that holds it`,
        );
        throw err;
      }

      if (resetsThrottle) {
        await this.endThrottleRun(job);
      }

      // A failure that ends the job fails its row here, before the job fails.
      // Its parent import job fails as soon as this one does, and fails the
      // same row as INTERNAL_ERROR: written first, the row carries this
      // failure's own code, such as NOT_FOUND or GATEWAY_THROTTLED, and the
      // parent finds it Failed already (#928). Guarded, so a failed write
      // never hides the fetch's error; onFailed then tries the write again.
      if (ending) {
        const error = err instanceof Error ? err : new Error(String(err));

        await guardWorkerEvent(this.logger, `game fetch job ${job.data.jobId} terminal-failure handling`, () =>
          this.failRow(job, error),
        );
      }

      throw err;
    }
  }

  private async fetchOne(
    job: Job<GameFetchJobPayload | ExpansionFetchJobPayload>,
    token: string | undefined,
  ): Promise<proto.GameData> {
    const initiatedAt = new Date();
    const { jobId, batchId, gatewayId, externalId, locale, correlationId, origin } = job.data;

    this.logger.log(`${job.name} jobId=${jobId} gatewayId=${gatewayId} externalId=${externalId} — fetching`);

    // Transition Job row Pending → Running idempotently. Multiple retries
    // still leave the row in Running; only the first attempt actually changes
    // status — and only that first transition emits the started events.
    const transitioned = await this.db.job.updateMany({
      where: { id: jobId, status: JobStatus.Pending },
      data: { status: JobStatus.Running, startedAt: new Date(), bullmqJobId: job.id?.toString() },
    });

    // A row already Failed means an earlier attempt failed it and then
    // stopped before BullMQ recorded the failure, so BullMQ ran the job again.
    // The failure stands: this attempt fails at once rather than fetch a game
    // the import has already reported as failed (#928).
    if (transitioned.count === 0) {
      const row = await this.db.job.findUnique({ where: { id: jobId }, select: { status: true } });

      if (row?.status === JobStatus.Failed) {
        throw new ImportAlreadyFailedError(jobId);
      }
    }

    if (transitioned.count === 1) {
      // Actor / source / correlationId ride CLS (restored per job by
      // ActorAwareWorkerHost), so the event carries only row state + context.
      this.events.emit(
        ImportJobStartedEvent.eventName,
        new ImportJobStartedEvent(
          { id: jobId, status: JobStatus.Pending },
          { id: jobId, status: JobStatus.Running },
          { batchId, gatewayId, externalId, origin },
          initiatedAt,
        ),
      );

      this.events.emit(
        WebhookEventType.ImportJobStarted,
        webhookEnvelope({
          subjectId: jobId,
          occurrenceId: jobId,
          data: { jobId, batchId, gatewayId, externalId, origin },
        }),
      );
    }

    // Resolve (lazily connecting on a cache miss) outside the try below:
    // connect() already feeds failure tracking on connection errors, so this
    // must not also be reported as a call failure. A missing or disabled
    // DataGateway, a failed connect or first interview, or a DataGateway the
    // gateway registry won't route a fetch to throws here, failing the job
    // for BullMQ to retry — by which time a newly added DataGateway may have
    // become connectable. A refusal never counts toward auto-disable: the
    // DataGateway did nothing wrong.
    const driver = await this.gatewayRegistry.resolve(gatewayId, DataGatewayCapability.Fetch);

    try {
      const response = await firstValueFrom(
        driver.fetchGame({
          correlationId,
          externalId,
          locale,
          // Every import is background, even one a user started: the queue's
          // priority, not the traffic class, puts user-started imports first
          // (#925, #928).
          trafficClass: proto.TrafficClass.TRAFFIC_CLASS_BACKGROUND,
        }),
      );

      // An answer with no game is read by its status. Throttled is checked
      // first: it carries no game either, and must never read as "not found"
      // (#925). NOT_FOUND is a missing game, a healthy answer. Any other
      // status says the call failed, and must never read as "not found" either:
      // that would report a failing DataGateway healthy (#970).
      const throttled = throttledError(response);
      if (throttled) {
        throw throttled;
      }

      if (!response.game) {
        if (response.status !== proto.ResultStatus.RESULT_STATUS_NOT_FOUND) {
          throw new GatewayFetchFailedError(response.status, response.message);
        }

        throw new GatewayGameNotFoundError(gatewayId, externalId, response.message);
      }

      this.gatewayRegistry.reportSuccess(gatewayId);
      this.logger.log(`${job.name} jobId=${jobId} externalId=${externalId} — fetch complete`);
      return response.game;
    } catch (err) {
      // A throttled DataGateway is healthy: it paced its upstream. Nothing is
      // reported, so it never counts toward auto-disable. The job waits the
      // time the DataGateway asked for, or gives up past the longest throttled
      // wait (#925, #928).
      if (err instanceof DataGatewayThrottledError) {
        this.logger.warn(`${job.name} jobId=${jobId} externalId=${externalId} — ${err.message}`);
        await this.delayThrottledJob(job, err, token);
      }

      // The process the call was relayed to refused it after the routing
      // decision above passed: the coordinator, for a plugin DataGateway whose
      // plugin or capability was switched off in between (#1083). A refusal
      // never counts toward auto-disable, here as at resolve().
      if (err instanceof GatewayRoutingRefusedError) {
        this.logger.warn(`${job.name} jobId=${jobId} externalId=${externalId} — ${err.message}`);
        throw err;
      }

      // A clean NOT_FOUND answer (the GatewayGameNotFoundError thrown above)
      // means the gateway answered correctly — the external id simply doesn't
      // exist there. That is a HEALTHY interaction, not a gateway failure:
      // counting it toward auto-disable would let a handful of bad ids trip the
      // failure threshold and disable a perfectly healthy gateway for every
      // user. Only genuine call/transport errors feed failure tracking. The
      // error is unrecoverable, so the id isn't asked for again (#970).
      if (err instanceof GatewayGameNotFoundError) {
        this.gatewayRegistry.reportSuccess(gatewayId);
      } else {
        await this.gatewayRegistry.reportFailure(gatewayId, err);
      }

      throw err;
    }
  }

  /**
   * Moves a throttled job back to delayed until the wait it was asked for, then
   * throws `DelayedError`, which tells BullMQ the job neither completed nor
   * failed. A delay doesn't raise `attemptsMade`, so a throttle never spends
   * the job's retries, the last one included. Past the longest throttled wait
   * it throws `GatewayThrottledTooLongError` instead, which fails the job with
   * no retry (#928).
   *
   * The data is replaced whole, so the `__meta` envelope is carried over: a job
   * without it is refused as unrecoverable when it wakes.
   */
  private async delayThrottledJob(
    job: Job<GameFetchJobPayload | ExpansionFetchJobPayload>,
    throttled: DataGatewayThrottledError,
    token: string | undefined,
  ): Promise<never> {
    const { gatewayId, throttle, jobId, externalId } = job.data;
    const settings = await this.db.systemSetting.findUnique({
      where: { singleton: true },
      select: { gatewayThrottleMaxWaitHours: true },
    });
    const maxWaitHours = settings?.gatewayThrottleMaxWaitHours ?? DEFAULT_GATEWAY_THROTTLE_MAX_WAIT_HOURS;
    const decision = decideThrottle(Date.now(), throttled.retryAfterMs, throttle, maxWaitHours * MS_PER_HOUR);

    if (decision.kind === 'give-up') {
      this.logger.warn(
        `${job.name} jobId=${jobId} externalId=${externalId} — gave up: the wait would pass the longest throttled wait of ${maxWaitHours}h`,
      );
      throw new GatewayThrottledTooLongError(gatewayId, maxWaitHours);
    }

    // Only an attempt that holds the job's lock saves the count: a stale one
    // would write over a newer attempt's. moveToDelayed then refuses the stale
    // attempt's token (#928).
    if (await this.holdsLock(job, token)) {
      await job.updateData({ ...job.data, throttle: decision.state });
    }

    await job.moveToDelayed(decision.until, token);

    this.logger.log(
      `${job.name} jobId=${jobId} externalId=${externalId} — delayed until ${new Date(decision.until).toISOString()} ` +
        `(throttle ${decision.state.throttleCount} in a row)`,
    );

    throw new DelayedError();
  }

  /**
   * Starts the throttle count again when an attempt ends other than in a
   * throttle, such as a failed call that BullMQ retries. The backoff doubles,
   * and the longest throttled wait is counted, over throttles in a row only, so
   * the next throttle starts from 5 seconds and a fresh clock (#928). Its
   * retries bound how often a job can start the clock again.
   */
  private async endThrottleRun(job: Job<GameFetchJobPayload | ExpansionFetchJobPayload>): Promise<void> {
    try {
      await job.updateData({ ...job.data, throttle: undefined });
    } catch (updateErr) {
      // The attempt's own error is the one to report: a count left over only
      // makes the next throttle wait longer.
      this.logger.warn(
        `${job.name} jobId=${job.data.jobId} — couldn't reset the throttle count: ${
          updateErr instanceof Error ? updateErr.message : String(updateErr)
        }`,
      );
    }
  }

  /** Whether an attempt that just ended had a throttle count to start again. */
  private endsThrottleRun(job: Job<GameFetchJobPayload | ExpansionFetchJobPayload>, err: unknown): boolean {
    return Boolean(job.data.throttle) && !isDelayedError(err) && !(err instanceof GatewayThrottledTooLongError);
  }

  /**
   * Whether this attempt still holds the job's lock. BullMQ's stalled-job
   * check queues a job again when its lock lapses, while the attempt that
   * lost it can still be running. `extendLock` answers 1 only to the lock's
   * holder, and the extension keeps the lock from lapsing before the write
   * that follows. A job processed without a token can't be checked, and is
   * taken as held (#928).
   */
  private async holdsLock(
    job: Job<GameFetchJobPayload | ExpansionFetchJobPayload>,
    token: string | undefined,
  ): Promise<boolean> {
    if (!token) {
      return true;
    }

    try {
      return (await job.extendLock(token, LOCK_CHECK_EXTENSION_MS)) === 1;
    } catch (err) {
      this.logger.warn(
        `${job.name} jobId=${job.data.jobId} — couldn't check the job's lock: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  @OnWorkerEvent('failed')
  async onFailed(job: Job<GameFetchJobPayload | ExpansionFetchJobPayload>, error: Error): Promise<void> {
    const { jobId } = job.data;

    // Only mark the DB job as failed after all retry attempts are exhausted.
    // BullMQ fires this event on every failed attempt; check attemptsMade vs
    // attempts to distinguish the final failure. An unrecoverable failure is
    // final on any attempt (#928).
    if (!isFinalFailure(job, error)) {
      this.logger.warn(
        `${job.name} jobId=${jobId} attempt ${job.attemptsMade}/${job.opts.attempts ?? 1} failed: ${error.message}`,
      );
      return;
    }

    // Attribute the failure DB write to the originating actor, mirroring the
    // CLS scope opened around the successful fetch path in processJob. Guarded
    // so an error in the bookkeeping/emit path can't escape this `failed`
    // listener as an unhandled rejection and crash the worker. processJob has
    // usually failed the row already, and this write finds it Failed; it
    // covers a failure thrown before processJob ran, or a write there that
    // failed.
    await guardWorkerEvent(this.logger, `game fetch job ${jobId} terminal-failure handling`, () =>
      this.runInActorScope(job, () => this.failRow(job, error)),
    );
  }

  /**
   * Fails the job's row with the failure's sanitized code, then emits the
   * failure events, once: the write is guarded, and only the handler that
   * moves the row to Failed emits. The caller opens the actor scope.
   */
  private async failRow(job: Job<GameFetchJobPayload | ExpansionFetchJobPayload>, error: Error): Promise<void> {
    // The row already holds the failure an earlier attempt wrote, with its raw
    // error. Backfilling this attempt's would hide the real cause (#928).
    if (error instanceof ImportAlreadyFailedError) {
      return;
    }

    // Start of the terminal-failure unit of work (guarded write + emits).
    const initiatedAt = new Date();
    const { jobId, batchId, gatewayId, externalId, origin } = job.data;

    this.logger.error(`${job.name} jobId=${jobId} failed permanently`, error.stack);

    const sanitized = sanitizeImportError(error, 'fetch');
    const persistedFailure: PersistedJobFailure = { errorCode: sanitized.code, error: sanitized.message };

    // Guarded transition: this Job row is shared with the parent import
    // job, whose deferred cascade failure (failParentOnFailure sets a
    // `defa` marker and re-queues it) fires GameImportProcessor.onFailed
    // in another process. processJob writes before the job fails, so the
    // parent finds the row Failed; a failure from outside processJob can
    // still lose that race. Whichever handler wins the Pending/Running →
    // Failed transition emits the failure events; the loser must not
    // double-emit, and onFailed after processJob's write is a loser too.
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
      // processJob failed the row already, or the import-side cascade
      // handler won the race. The winner already persisted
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

    emitJobFailedEvents(this.events, { jobId, batchId, gatewayId, externalId, origin }, sanitized, initiatedAt);

    await this.batchCompletion.checkAndEmit(batchId);
  }
}
