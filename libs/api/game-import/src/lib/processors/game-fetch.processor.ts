import { DatabaseService, DataGatewayCapability, JobStatus } from '@bge/database';
import { GatewayRegistryService, GatewayRoutingRefusedError } from '@bge/gateway-registry';
import { SearchLanguageService } from '@bge/language';
import { ActorAwareWorkerHost } from '@bge/queue-actor-context';
import { guardWorkerEvent } from '@bge/utils';
import { DataGatewayThrottledError, throttledError } from '@boardgamesempire/gateway-driver-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { OnWorkerEvent, Processor } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Job } from 'bullmq';
import { firstValueFrom } from 'rxjs';
import { JobNames, QueueNames } from '../constants/queue.constants';
import type {
  BatchedFetchJobPayload,
  GameFetchJobPayload,
  ProductImportJobPayload,
} from '../interfaces/import-job.interface';
import { ImportEntity } from '../interfaces/import-job.interface';
import { batchedFetchGameContext, BatchedFetchService } from '../services/batched-fetch.service';
import { FetchJobFailureService } from '../services/fetch-job-failure.service';
import { GatewayFetchFailedError } from '../utils/gateway-fetch-failed.error';
import { GatewayThrottledTooLongError } from '../utils/gateway-throttled-too-long.error';
import { holdsLock } from '../utils/holds-lock';
import { ImportAlreadyFailedError } from '../utils/import-already-failed.error';
import { ImportJobGoneError } from '../utils/import-job-gone.error';
import { isFinalFailure, willFailFinally } from '../utils/is-final-failure';
import { NotAtDataGatewayError } from '../utils/not-at-data-gateway.error';
import { startFetchJobRow } from '../utils/start-fetch-job-row';
import { decideThrottleWait, delayJobUntil } from '../utils/throttle-wait';

/** A fetch job for one game or one product: the two carry the same fields (#1576). */
type SingleFetchJob = Job<GameFetchJobPayload | ProductImportJobPayload>;
type FetchQueueJob = SingleFetchJob | Job<BatchedFetchJobPayload>;

/** What a fetch of each entity asks the DataGateway to be able to do. */
const FETCH_CAPABILITY = {
  [ImportEntity.Game]: DataGatewayCapability.Fetch,
  [ImportEntity.Product]: DataGatewayCapability.FetchProduct,
} as const satisfies Record<ImportEntity, DataGatewayCapability>;

/** What a job named for the fetch queue fetches: a product only when it is a `product.fetch` (#1576). */
function entityOf(job: Pick<Job, 'name'>): ImportEntity {
  return job.name === JobNames.ProductFetch ? ImportEntity.Product : ImportEntity.Game;
}

/**
 * Whether a job on the fetch queue is a batched fetch. A job's name is the
 * one its producer gave it, and a `games.fetch` job carries a batched fetch's
 * payload (#928).
 */
function isBatchedFetchJob(job: FetchQueueJob): job is Job<BatchedFetchJobPayload> {
  return job.name === JobNames.GamesFetch;
}

/**
 * Consumes fetch jobs in the gateway-worker. Each job calls a specific
 * gateway's FetchGame or FetchProduct RPC via the shared GatewayRegistryService
 * (no callback to the coordinator). The return value is the resolved GameData
 * or ProductData, stored by BullMQ and consumed by the parent import job via
 * getChildrenValues().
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
 *
 * A batched fetch job (`JobNames.GamesFetch`) runs on the same queue, through
 * BatchedFetchService: one FetchGames call for many games, each handed to its
 * own import job. It has no parent, so its `failed` handler fails the rows of
 * the games it still holds (#928).
 */
@Processor(QueueNames.GatewayFetch)
export class GameFetchProcessor extends ActorAwareWorkerHost<
  GameFetchJobPayload | ProductImportJobPayload | BatchedFetchJobPayload,
  proto.GameData | proto.ProductData | undefined
> {
  private readonly logger = new Logger(GameFetchProcessor.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly gatewayRegistry: GatewayRegistryService,
    private readonly events: EventEmitter2,
    private readonly failure: FetchJobFailureService,
    private readonly batchedFetch: BatchedFetchService,
    private readonly searchLanguages: SearchLanguageService,
  ) {
    super();
  }

  protected async processJob(
    job: FetchQueueJob,
    token?: string,
  ): Promise<proto.GameData | proto.ProductData | undefined> {
    try {
      // A batched fetch hands its games to their import jobs itself, so it
      // returns nothing for a parent to read (#928).
      if (isBatchedFetchJob(job)) {
        await this.batchedFetch.run(job, token);
        return undefined;
      }

      return await this.fetchOne(job, token);
    } catch (err) {
      // A batched fetch has no parent: its onFailed fails its games' rows.
      if (isBatchedFetchJob(job) || !willFailFinally(job, err)) {
        throw err;
      }

      // An attempt that lost its lock writes nothing: BullMQ's stalled-job
      // check has queued the job again, and another attempt may be running.
      // Its failed row would outlast a newer attempt that imports the game. Its
      // throw fails to move the job, so onFailed never runs for it (#928).
      if (!(await holdsLock(job, token, this.logger))) {
        this.logger.warn(
          `${job.name} jobId=${job.data.jobId} — lost its lock; leaving the job to the attempt that holds it`,
        );
        throw err;
      }

      // A failure that ends the job fails its row here, before the job fails.
      // Its parent import job fails as soon as this one does, and fails the
      // same row as INTERNAL_ERROR: written first, the row carries this
      // failure's own code, such as NOT_FOUND or GATEWAY_THROTTLED, and the
      // parent finds it Failed already (#928). Guarded, so a failed write
      // never hides the fetch's error; onFailed then tries the write again.
      const error = err instanceof Error ? err : new Error(String(err));

      await guardWorkerEvent(this.logger, `fetch job ${job.data.jobId} terminal-failure handling`, () =>
        this.failSingleFetchRow(job, error),
      );

      throw err;
    }
  }

  private async fetchOne(job: SingleFetchJob, token: string | undefined): Promise<proto.GameData | proto.ProductData> {
    const initiatedAt = new Date();
    const { jobId, batchId, gatewayId, externalId, searchLanguage, correlationId, origin } = job.data;
    const entity = entityOf(job);

    this.logger.log(`${job.name} jobId=${jobId} gatewayId=${gatewayId} externalId=${externalId} — fetching`);

    // Transition Job row Pending → Running idempotently. Multiple retries
    // still leave the row in Running; only the first attempt actually changes
    // status — and only that first transition emits the started events.
    const status = await startFetchJobRow(
      this.db,
      this.events,
      { jobId, batchId, gatewayId, externalId, origin, entity },
      job.id?.toString(),
      initiatedAt,
    );

    // A row already Failed means an earlier attempt failed it and then
    // stopped before BullMQ recorded the failure, so BullMQ ran the job again.
    // The failure stands: this attempt fails at once rather than fetch a game
    // the import has already reported as failed (#928).
    if (status === JobStatus.Failed) {
      throw new ImportAlreadyFailedError(jobId);
    }

    if (status === undefined) {
      throw new ImportJobGoneError(jobId);
    }

    // Resolve (lazily connecting on a cache miss) outside the try below:
    // connect() already feeds failure tracking on connection errors, so this
    // must not also be reported as a call failure. A missing or disabled
    // DataGateway, a failed connect or first interview, or a DataGateway the
    // gateway registry won't route a fetch to throws here, failing the job
    // for BullMQ to retry — by which time a newly added DataGateway may have
    // become connectable. A refusal never counts toward auto-disable: the
    // DataGateway did nothing wrong.
    const { driver, languageFormats } = await this.gatewayRegistry.resolveWithFormats(
      gatewayId,
      FETCH_CAPABILITY[entity],
    );

    // The job's data keeps the tag, so a retry translates it afresh (#39).
    const sentLanguage = await this.searchLanguages.translate(gatewayId, searchLanguage, languageFormats);

    try {
      const request = {
        correlationId,
        externalId,
        searchLanguage: sentLanguage,
        // Every import is background, even one a user started: the queue's
        // priority, not the traffic class, puts user-started imports first
        // (#925, #928).
        trafficClass: proto.TrafficClass.TRAFFIC_CLASS_BACKGROUND,
      };
      const response =
        entity === ImportEntity.Product
          ? await firstValueFrom(driver.fetchProduct(request))
          : await firstValueFrom(driver.fetchGame(request));
      const fetched = 'product' in response ? response.product : 'game' in response ? response.game : undefined;

      // An answer with nothing fetched is read by its status. Throttled is
      // checked first: it carries nothing either, and must never read as "not
      // found" (#925). NOT_FOUND is a missing game or product, a healthy answer.
      // Any other status says the call failed, and must never read as "not
      // found" either: that would report a failing DataGateway healthy (#970).
      const throttled = throttledError(response);
      if (throttled) {
        throw throttled;
      }

      if (!fetched) {
        if (response.status !== proto.ResultStatus.RESULT_STATUS_NOT_FOUND) {
          throw new GatewayFetchFailedError(response.status, response.message);
        }

        throw new NotAtDataGatewayError(entity, gatewayId, externalId, response.message);
      }

      this.gatewayRegistry.reportSuccess(gatewayId);
      this.logger.log(`${job.name} jobId=${jobId} externalId=${externalId} — fetch complete`);
      return fetched;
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

      // A clean NOT_FOUND answer (the NotAtDataGatewayError thrown above)
      // means the gateway answered correctly — the external id simply doesn't
      // exist there. That is a HEALTHY interaction, not a gateway failure:
      // counting it toward auto-disable would let a handful of bad ids trip the
      // failure threshold and disable a perfectly healthy gateway for every
      // user. Only genuine call/transport errors feed failure tracking. The
      // error is unrecoverable, so the id isn't asked for again (#970).
      if (err instanceof NotAtDataGatewayError) {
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
    job: SingleFetchJob,
    throttled: DataGatewayThrottledError,
    token: string | undefined,
  ): Promise<never> {
    const { gatewayId, throttle, jobId, externalId } = job.data;
    const { decision, maxWaitHours } = await decideThrottleWait(
      this.db,
      throttled.retryAfterMs,
      throttle,
      job.attemptsMade,
    );

    if (decision.kind === 'give-up') {
      this.logger.warn(
        `${job.name} jobId=${jobId} externalId=${externalId} — gave up: the wait would pass the longest throttled wait of ${maxWaitHours}h`,
      );
      throw new GatewayThrottledTooLongError(gatewayId, maxWaitHours);
    }

    this.logger.log(
      `${job.name} jobId=${jobId} externalId=${externalId} — delayed until ${new Date(decision.until).toISOString()} ` +
        `(throttle ${decision.state.throttleCount} in a row)`,
    );

    return delayJobUntil(job, { ...job.data, throttle: decision.state }, decision.until, token, this.logger);
  }

  @OnWorkerEvent('failed')
  async onFailed(job: FetchQueueJob, error: Error): Promise<void> {
    // Only mark the DB job as failed after all retry attempts are exhausted.
    // BullMQ fires this event on every failed attempt; check attemptsMade vs
    // attempts to distinguish the final failure. An unrecoverable failure is
    // final on any attempt (#928).
    if (!isFinalFailure(job, error)) {
      this.logger.warn(
        `${job.name} id=${job.id} attempt ${job.attemptsMade}/${job.opts.attempts ?? 1} failed: ${error.message}`,
      );
      return;
    }

    if (isBatchedFetchJob(job)) {
      return this.onBatchedFetchFailed(job, error);
    }

    // Attribute the failure DB write to the originating actor, mirroring the
    // CLS scope opened around the successful fetch path in processJob. Guarded
    // so an error in the bookkeeping/emit path can't escape this `failed`
    // listener as an unhandled rejection and crash the worker. processJob has
    // usually failed the row already, and this write finds it Failed; it
    // covers a failure thrown before processJob ran, or a write there that
    // failed.
    await guardWorkerEvent(this.logger, `fetch job ${job.data.jobId} terminal-failure handling`, () =>
      this.runInActorScope(job, () => this.failSingleFetchRow(job, error)),
    );
  }

  /**
   * Fails a fetch job's row with the failure's sanitized code, then emits the
   * failure events, once: the write is guarded, and only the handler that
   * moves the row to Failed emits. The caller opens the actor scope.
   */
  private async failSingleFetchRow(job: SingleFetchJob, error: Error): Promise<void> {
    const { jobId, batchId, gatewayId, externalId, origin } = job.data;

    // The row already holds the failure an earlier attempt wrote, and the log
    // has it; FetchJobFailureService leaves the row alone too (#928). A row
    // that is gone is no failure to report (#122).
    if (!(error instanceof ImportAlreadyFailedError || error instanceof ImportJobGoneError)) {
      this.logger.error(`${job.name} jobId=${jobId} failed permanently`, error.stack);
    }

    await this.failure.fail({ jobId, batchId, gatewayId, externalId, origin, entity: entityOf(job) }, error);
  }

  /**
   * Fails the row of each game a batched fetch still holds. The job narrows
   * its games before it fails, so a game it handed off or failed already is
   * normally not among them. The job's data can still name one an import job
   * owns, such as after a crash between adding the import job and narrowing,
   * or a narrowing write that failed: the queue decides, and a game an import
   * job owns is left to it. Each row is guarded on its own, so one failed
   * write leaves no other row Running.
   *
   * It needs no lock check: BullMQ emits `failed` only once the attempt that
   * holds the lock has failed the job. A LostLockError that gets here comes
   * from a lock check that itself failed. No attempt follows it, so its rows
   * fail like any other's (#928).
   */
  private async onBatchedFetchFailed(job: Job<BatchedFetchJobPayload>, error: Error): Promise<void> {
    this.logger.error(
      `${job.name} id=${job.id} failed permanently with ${job.data.games.length} game(s) left`,
      error.stack,
    );

    for (const game of job.data.games) {
      await guardWorkerEvent(
        this.logger,
        `batched fetch job ${job.id} game ${game.jobId} terminal-failure handling`,
        () =>
          this.runInActorScope(job, async () => {
            if (await this.batchedFetch.isHandedOff(game)) {
              return;
            }

            await this.failure.fail(batchedFetchGameContext(job.data, game), error);
          }),
      );
    }
  }
}
