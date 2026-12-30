import { DatabaseService, DataGatewayCapability, JobStatus } from '@bge/database';
import type { GatewayResolution } from '@bge/gateway-registry';
import { GatewayRegistryService, GatewayRoutingRefusedError } from '@bge/gateway-registry';
import { SearchLanguageService } from '@bge/language';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { extractJobMeta, wrapJobData } from '@bge/queue-actor-context';
import { GRPC_STATUS_INVALID_ARGUMENT, throttledError } from '@boardgamesempire/gateway-driver-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { InjectFlowProducer, InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { FlowProducer, Job, Queue } from 'bullmq';
import { FlowProducerNames, JobNames, QueueNames } from '../constants/queue.constants';
import { buildBaseFlow, IMPORT_JOB_OPTS, priorityOpts } from '../flows/import-flow.builder';
import type {
  BatchedFetchGame,
  BatchedFetchJobPayload,
  GameImportJobPayload,
} from '../interfaces/import-job.interface';
import { ImportEntity, ImportJobOrigin } from '../interfaces/import-job.interface';
import type { JobFailureContext } from '../utils/emit-job-failed';
import { GatewayFetchFailedError } from '../utils/gateway-fetch-failed.error';
import { GatewayThrottledTooLongError } from '../utils/gateway-throttled-too-long.error';
import { holdsLock } from '../utils/holds-lock';
import { LostLockError } from '../utils/lost-lock.error';
import { NotAtDataGatewayError } from '../utils/not-at-data-gateway.error';
import { startFetchJobRow } from '../utils/start-fetch-job-row';
import { decideThrottleWait, delayJobUntil } from '../utils/throttle-wait';
import { FetchJobFailureService } from './fetch-job-failure.service';

/** What one FetchGames call left the job holding, and why. */
interface CallOutcome {
  /** A failed call: the stream's error, or the first game answered ERROR. Unset when nothing failed. */
  failure?: unknown;

  /**
   * Whether the call was refused through no fault of the DataGateway: the
   * process it was relayed to refused it partway (#1083), or the driver
   * refused it as too many ids (#928).
   */
  refused: boolean;

  /** The games the call left unanswered, throttled or answered ERROR, in the job's order. */
  remaining: BatchedFetchGame[];

  /** Whether the call handed off or failed any game: the upstream answered. */
  settledAny: boolean;

  /** The waits the throttled games asked for; undefined where one named none. */
  throttledWaits: (number | undefined)[];
}

/**
 * Runs a batched fetch job (`JobNames.GamesFetch`) in the gateway worker: one
 * FetchGames call for many games of one DataGateway (#928).
 *
 * Each game answered is handed to its own import job, with the game in its
 * payload and no fetch child. A game answered not found fails its row, a
 * healthy answer. The games left (throttled, answered ERROR, or never answered
 * because the stream errored) stay in the job, which narrows its data to them
 * as soon as the call's answers are acted on. While any of them is throttled,
 * the job then delays itself until the longest wait they asked for, whether or
 * not the call also failed (#1575). Otherwise it fails for BullMQ's retry.
 *
 * A game belongs to its import job once that job exists: both a hand-off and
 * an ordinary flow add the import job under the game's Job row id. The queue
 * records that durably, where the job's data can miss it, such as after a
 * crash between adding the import job and narrowing. So each run first drops
 * the games an import job owns, or whose row is no longer Running, and the
 * job's `failed` handler fails no game an import job owns.
 */
@Injectable()
export class BatchedFetchService {
  private readonly logger = new Logger(BatchedFetchService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly gatewayRegistry: GatewayRegistryService,
    private readonly events: EventEmitter2,
    private readonly failure: FetchJobFailureService,
    private readonly searchLanguages: SearchLanguageService,
    @InjectQueue(QueueNames.GamesImport)
    private readonly importQueue: Queue,
    @InjectFlowProducer(FlowProducerNames.GamesImport)
    private readonly flowProducer: FlowProducer,
  ) {}

  async run(job: Job<BatchedFetchJobPayload>, token: string | undefined): Promise<void> {
    const initiatedAt = new Date();
    const { gatewayId, games } = job.data;
    const meta = extractJobMeta(job.data);

    if (!meta) {
      // Unreachable in practice: ActorAwareWorkerHost.process rejects a job
      // lacking the envelope before this runs. The import jobs it adds would
      // lose the actor.
      throw new Error(`Batched fetch job ${job.id} has no actor meta envelope`);
    }

    this.logger.log(`${job.name} id=${job.id} gatewayId=${gatewayId} — fetching ${games.length} game(s)`);

    const held = await this.claimGames(job, initiatedAt);
    await this.narrow(job, held, token);

    if (held.length === 0) {
      this.logger.log(`${job.name} id=${job.id} gatewayId=${gatewayId} — no game left to fetch`);
      return;
    }

    // As for a fetch job, a resolve that fails for any other reason fails the
    // job for BullMQ to retry, and connect() already counts it.
    const resolution = await this.resolveDriver(gatewayId);
    if (!resolution) {
      await this.fallBackToOrdinaryFlows(job, held, meta, token);
      return;
    }

    const outcome = await this.fetchGames(job, resolution, meta, token);

    // Narrowed before anything else can fail, such as the settings read or a
    // report: the job's retry and its `failed` handler then hold only the
    // games this call left. A call that left none completes the job, and a
    // rerun after a crash finds each game owned by its import job (#928).
    if (outcome.remaining.length > 0) {
      await this.narrow(job, outcome.remaining, token);
    }

    if (outcome.refused) {
      // The answers that came stand. The DataGateway did nothing wrong, so
      // nothing is reported, and the games left import the ordinary way.
      await this.fallBackToOrdinaryFlows(job, outcome.remaining, meta, token);
      return;
    }

    if (outcome.failure !== undefined) {
      await this.gatewayRegistry.reportFailure(gatewayId, outcome.failure);

      // A stream can answer every game and then fail. The call failed, so it
      // counts toward auto-disable, but no game is left to retry (#928).
      if (outcome.remaining.length === 0) {
        this.logger.warn(
          `${job.name} id=${job.id} gatewayId=${gatewayId} — the call failed after answering every game`,
        );
        return;
      }

      // BullMQ retries within seconds. With a game throttled, that would spend
      // the job's attempts inside the wait it was asked for, and fail a game
      // that was only throttled, so the wait comes first (#1575).
      if (outcome.throttledWaits.length === 0) {
        this.logger.warn(
          `${job.name} id=${job.id} gatewayId=${gatewayId} — the call failed; ${outcome.remaining.length} game(s) left for a retry`,
        );

        throw outcome.failure;
      }
    }

    if (outcome.remaining.length === 0) {
      this.gatewayRegistry.reportSuccess(gatewayId);
      this.logger.log(`${job.name} id=${job.id} gatewayId=${gatewayId} — fetch complete`);
      return;
    }

    await this.waitOutThrottle(job, outcome, token);
  }

  /**
   * Whether an import job owns the game: a hand-off or an ordinary flow added
   * it, under the game's Job row id. Once it ends, BullMQ may remove it, but
   * its row is then no longer Running, and nothing fails a row that isn't
   * (#928).
   */
  async isHandedOff(game: BatchedFetchGame): Promise<boolean> {
    return (await this.importQueue.getJob(game.jobId)) !== undefined;
  }

  /**
   * Starts each game's row, and answers the games the job still holds: the
   * ones whose row is Running and that no import job owns. An earlier attempt
   * that stopped before narrowing can leave a game handed off, failed or
   * imported in the job's data. Fetching it again could fail a row its import
   * job is about to complete, or import a game whose failure the user was told
   * of (#928).
   */
  private async claimGames(job: Job<BatchedFetchJobPayload>, initiatedAt: Date): Promise<BatchedFetchGame[]> {
    const running: BatchedFetchGame[] = [];

    for (const game of job.data.games) {
      const status = await startFetchJobRow(
        this.db,
        this.events,
        batchedFetchGameContext(job.data, game),
        job.id?.toString(),
        initiatedAt,
      );

      if (status === JobStatus.Running) {
        running.push(game);
      }
    }

    const handedOff = await Promise.all(running.map((game) => this.isHandedOff(game)));

    return running.filter((_, index) => !handedOff[index]);
  }

  /**
   * Narrows the job's data to `games`, the ones it still holds, when that
   * drops any. An attempt that lost its lock stops instead, so it can't write
   * over a newer attempt's games (#928).
   */
  private async narrow(
    job: Job<BatchedFetchJobPayload>,
    games: readonly BatchedFetchGame[],
    token: string | undefined,
  ): Promise<void> {
    if (games.length === job.data.games.length) {
      return;
    }

    await this.assertHoldsLock(job, token);
    await job.updateData({ ...job.data, games: [...games] });
  }

  /**
   * Throws LostLockError when this attempt no longer holds the job's lock. A
   * check before each write the newer attempt could make too: handing off
   * or failing games, adding their ordinary flows, and narrowing the job's
   * data (#928).
   */
  private async assertHoldsLock(job: Job<BatchedFetchJobPayload>, token: string | undefined): Promise<void> {
    if (!(await holdsLock(job, token, this.logger))) {
      throw new LostLockError(job.name, job.id);
    }
  }

  /**
   * The DataGateway's driver, with how it reads the search language, or null
   * when the gateway registry won't route FetchGames to the DataGateway: it
   * declared FetchGames when the games were enqueued and no longer does, an
   * admin switched it off, or the DataGateway is refused for any other
   * reason. The games then import the ordinary way, where a refusal is
   * handled per game. A refusal never counts toward auto-disable.
   */
  private async resolveDriver(gatewayId: string): Promise<GatewayResolution | null> {
    try {
      return await this.gatewayRegistry.resolveWithFormats(gatewayId, DataGatewayCapability.FetchGames);
    } catch (err) {
      if (err instanceof GatewayRoutingRefusedError) {
        this.logger.warn(`Batched fetch for gatewayId=${gatewayId} refused: ${err.message}`);
        return null;
      }

      throw err;
    }
  }

  /**
   * Calls FetchGames once, collects its answers until the stream ends or
   * errors, then acts on each. An answer with a game hands the game off,
   * whatever its status (#925). One with no game is read by its status:
   * throttled, NOT_FOUND (a missing game, a healthy answer), or anything else,
   * a failed call for that game that never reads as not found (#970).
   *
   * The language is translated for this call only. The job keeps the tag,
   * since each ordinary flow it may fall back to translates it again (#39).
   */
  private async fetchGames(
    job: Job<BatchedFetchJobPayload>,
    { driver, languageFormats }: GatewayResolution,
    meta: JobActorMeta,
    token: string | undefined,
  ): Promise<CallOutcome> {
    const { gatewayId, games, correlationId, searchLanguage } = job.data;
    const sentLanguage = await this.searchLanguages.translate(gatewayId, searchLanguage, languageFormats);
    const settled = new Set<string>();
    const throttledWaits: (number | undefined)[] = [];
    let failure: unknown;
    let refused = false;

    const answers: proto.FetchGamesResponse[] = [];
    try {
      await driver
        .fetchGames({
          correlationId,
          externalIds: [...new Set(games.map(({ externalId }) => externalId))],
          searchLanguage: sentLanguage,
          // Every import is background, even one a user started: the queue's
          // priority, not the traffic class, puts user-started imports first
          // (#925, #928).
          trafficClass: proto.TrafficClass.TRAFFIC_CLASS_BACKGROUND,
        })
        .forEach((answer) => answers.push(answer));
    } catch (err) {
      // The answers already sent stand; an id with none is asked for again.
      if (err instanceof GatewayRoutingRefusedError || isTooManyIdsRefusal(err)) {
        this.logger.warn(`${job.name} id=${job.id} — refused: ${err instanceof Error ? err.message : String(err)}`);
        refused = true;
      } else {
        failure = err;
      }
    }

    // The call can outlast the lock. An attempt that lost it acts on none of
    // its answers: the attempt that holds the lock asks for them again.
    await this.assertHoldsLock(job, token);

    try {
      for (const answer of answers) {
        const answerFailure = await this.settle(job, answer, meta, settled, throttledWaits);
        failure ??= answerFailure;
      }
    } catch (err) {
      // Adding an import job or failing a row threw. Narrow the job to the
      // games not yet settled before failing it, so neither its retry nor its
      // `failed` handler touches a game already handed off.
      await this.narrow(
        job,
        games.filter(({ jobId }) => !settled.has(jobId)),
        token,
      ).catch((narrowError: unknown) =>
        this.logger.error(
          `${job.name} id=${job.id} — couldn't narrow its games after a failure: ${String(narrowError)}`,
        ),
      );

      throw err;
    }

    const remaining = games.filter(({ jobId }) => !settled.has(jobId));
    const unanswered = remaining.filter(
      ({ externalId }) => !answers.some((answer) => answer.externalId === externalId),
    );

    // A stream that ends without answering every id broke the FetchGames
    // contract, so the call failed. It wasn't throttled: waiting would read a
    // broken DataGateway as a busy one.
    if (failure === undefined && !refused && unanswered.length > 0) {
      failure = new Error(
        `FetchGames for gatewayId=${job.data.gatewayId} ended without answering ${unanswered.length} external id(s)`,
      );
    }

    return { failure, remaining, refused, settledAny: settled.size > 0, throttledWaits };
  }

  /**
   * Acts on one answer. Marks each game it settles (handed off or failed not
   * found), notes a throttled wait, and returns the failure for a game
   * answered ERROR, or undefined.
   */
  private async settle(
    job: Job<BatchedFetchJobPayload>,
    answer: proto.FetchGamesResponse,
    meta: JobActorMeta,
    settled: Set<string>,
    throttledWaits: (number | undefined)[],
  ): Promise<GatewayFetchFailedError | undefined> {
    const answered = job.data.games.filter(({ externalId }) => externalId === answer.externalId);

    if (answer.game) {
      for (const game of answered) {
        await this.handOff(job, game, answer.game, meta);
        settled.add(game.jobId);
      }

      return undefined;
    }

    const throttled = throttledError(answer);
    if (throttled) {
      throttledWaits.push(throttled.retryAfterMs);
      return undefined;
    }

    if (answer.status === proto.ResultStatus.RESULT_STATUS_NOT_FOUND) {
      for (const game of answered) {
        await this.failure.fail(
          batchedFetchGameContext(job.data, game),
          new NotAtDataGatewayError(ImportEntity.Game, job.data.gatewayId, game.externalId, answer.message),
        );
        settled.add(game.jobId);
      }

      return undefined;
    }

    // One game the DataGateway couldn't read, such as one its mapper threw
    // on. The call failed for that game, which stays for the retry (#970).
    return new GatewayFetchFailedError(answer.status, answer.message);
  }

  /**
   * Adds the game's import job, with the game in its payload: one BullMQ flow
   * child can't feed several import jobs. Its BullMQ jobId is its Job row id,
   * as in an ordinary flow, so adding it again finds the job already there.
   */
  private async handOff(
    job: Job<BatchedFetchJobPayload>,
    game: BatchedFetchGame,
    gameData: proto.GameData,
    meta: JobActorMeta,
  ): Promise<void> {
    const payload: GameImportJobPayload = { ...this.importPayload(job, game), gameData };

    await this.importQueue.add(JobNames.GameImport, wrapJobData(payload, meta), {
      jobId: game.jobId,
      ...IMPORT_JOB_OPTS,
      ...priorityOpts(payload),
    });
  }

  /**
   * Imports each game the ordinary way: one flow per game, an import job with
   * its own fetch child. The rows are already Running, so the fetch jobs emit
   * no second started event.
   *
   * The caller narrowed the job to these games first, so a retry after a
   * failed addBulk never adds a handed-off game's import job again or fails a
   * settled row. An attempt that lost its lock adds nothing: a flow added over
   * an import job the newer attempt handed off gives that import a fetch child
   * to wait for, and BullMQ fails it for the pending dependency (#928).
   */
  private async fallBackToOrdinaryFlows(
    job: Job<BatchedFetchJobPayload>,
    games: readonly BatchedFetchGame[],
    meta: JobActorMeta,
    token: string | undefined,
  ): Promise<void> {
    if (games.length === 0) {
      return;
    }

    await this.assertHoldsLock(job, token);
    await this.flowProducer.addBulk(games.map((game) => buildBaseFlow(this.importPayload(job, game), meta)));

    this.logger.log(
      `${job.name} id=${job.id} gatewayId=${job.data.gatewayId} — fell back to ${games.length} ordinary flow(s)`,
    );
  }

  /**
   * Delays the job until the longest wait its throttled games asked for, or
   * gives up past the longest throttled wait. Either way the caller narrowed
   * the job to the games still unanswered first, so the `failed` handler of a
   * job that gave up fails only those (#928).
   *
   * A call that settled any game wasn't throttled in a row with the one
   * before: the upstream answered, so the count starts again, with the
   * backoff from 5 seconds and a fresh clock for the longest throttled wait.
   *
   * Giving up is final. A call that also failed throws that failure instead,
   * so the games that were never throttled keep their retries (#1575).
   */
  private async waitOutThrottle(
    job: Job<BatchedFetchJobPayload>,
    outcome: CallOutcome,
    token: string | undefined,
  ): Promise<never> {
    const { gatewayId, throttle } = job.data;
    const waits = outcome.throttledWaits.filter((wait): wait is number => wait !== undefined);
    const longest = waits.length > 0 ? Math.max(...waits) : undefined;
    const { decision, maxWaitHours } = await decideThrottleWait(
      this.db,
      longest,
      outcome.settledAny ? undefined : throttle,
      job.attemptsMade,
    );

    if (decision.kind === 'give-up') {
      if (outcome.failure !== undefined) {
        this.logger.warn(
          `${job.name} id=${job.id} gatewayId=${gatewayId} — the call failed, and the wait would pass the longest ` +
            `throttled wait of ${maxWaitHours}h; ${outcome.remaining.length} game(s) left for a retry`,
        );

        throw outcome.failure;
      }

      this.logger.warn(
        `${job.name} id=${job.id} gatewayId=${gatewayId} — gave up on ${outcome.remaining.length} game(s): ` +
          `the wait would pass the longest throttled wait of ${maxWaitHours}h`,
      );

      throw new GatewayThrottledTooLongError(gatewayId, maxWaitHours);
    }

    this.logger.log(
      `${job.name} id=${job.id} gatewayId=${gatewayId} — ${outcome.remaining.length} game(s) delayed until ` +
        `${new Date(decision.until).toISOString()} (throttle ${decision.state.throttleCount} in a row)`,
    );

    return delayJobUntil(job, { ...job.data, throttle: decision.state }, decision.until, token, this.logger);
  }

  /**
   * The ordinary import payload for one game. Every game of a batched fetch
   * is one its import batch asked for, with the expansions chosen with it.
   */
  private importPayload(job: Job<BatchedFetchJobPayload>, game: BatchedFetchGame): GameImportJobPayload {
    const { background, correlationId, gatewayId, initiatorType, searchLanguage, userId } = job.data;

    return {
      jobId: game.jobId,
      background,
      batchId: game.batchId,
      correlationId,
      gatewayId,
      externalId: game.externalId,
      initiatorType,
      userId,
      expansionExternalIds: game.expansionExternalIds,
      searchLanguage,
      origin: ImportJobOrigin.Requested,
    };
  }
}

/**
 * The event context of one game of a batched fetch. Every game of a batched
 * fetch is one its import batch asked for (#928).
 */
export function batchedFetchGameContext(
  data: Pick<BatchedFetchJobPayload, 'gatewayId'>,
  game: BatchedFetchGame,
): JobFailureContext {
  return {
    jobId: game.jobId,
    batchId: game.batchId,
    gatewayId: data.gatewayId,
    externalId: game.externalId,
    origin: ImportJobOrigin.Requested,
    entity: ImportEntity.Game,
  };
}

/**
 * Whether a FetchGames call was refused as too many ids. The job was grouped
 * by the limit the DataGateway declared when it was enqueued; an operator can
 * lower it since (IGDB_FETCH_GAMES_MAX_IDS), and the driver then refuses the
 * call with INVALID_ARGUMENT. That is no fault of the DataGateway, so it must
 * never count toward auto-disable or fail the games (#928). The code arrives
 * on the error, from a driver in this process or over gRPC alike.
 */
function isTooManyIdsRefusal(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === GRPC_STATUS_INVALID_ARGUMENT;
}
