import type { InitiatorType } from '@bge/database';
import { DatabaseService, DataGatewayCapability } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { wrapJobData } from '@bge/queue-actor-context';
import { InjectFlowProducer, InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { FlowProducer, Queue } from 'bullmq';
import { FlowProducerNames, JobNames, QueueNames } from '../constants/queue.constants';
import { BATCHED_FETCH_JOB_OPTS, buildBaseFlow, priorityOpts } from '../flows/import-flow.builder';
import type { BatchedFetchJobPayload, GameImportJobPayload } from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';

/** A requested game whose Job row is written, ready to queue. */
export interface DispatchedGame {
  batchId: string;
  expansionExternalIds: readonly string[];
  externalId: string;
  gatewayId: string;
  jobId: string;

  /** Whether its job has started already, when a batch is queued a second time (#900). */
  started?: boolean;
}

/** What every game of one dispatch shares. */
export interface DispatchContext {
  /** Whether the imports are background traffic, run after the ones a user started (#928). */
  background?: boolean;

  correlationId: string;
  initiatorType: InitiatorType;
  locale?: string;
  userId: string | null;
}

/** The most games one FetchGames call takes, by DataGateway; null where games are fetched one at a time. */
export type BatchedFetchLimits = ReadonlyMap<string, number | null>;

/**
 * Queues requested games, the way each one's DataGateway fetches best (#122,
 * #928). A DataGateway that fetches many games in one call (it declares
 * FetchGames, and no admin switched it off) gets one batched fetch job per
 * group of up to its `fetchGamesMaxIds`. Any other gets the ordinary flow per
 * game, and so does a game that is alone at its DataGateway. Should the
 * DataGateway stop fetching many games before a batched fetch job runs, that
 * job falls back to the ordinary flows itself.
 */
@Injectable()
export class ImportDispatcherService {
  private readonly logger = new Logger(ImportDispatcherService.name);

  constructor(
    private readonly db: DatabaseService,
    @InjectQueue(QueueNames.GatewayFetch)
    private readonly fetchQueue: Queue,
    @InjectFlowProducer(FlowProducerNames.GamesImport)
    private readonly flowProducer: FlowProducer,
  ) {}

  /**
   * Each DataGateway's batched fetch limit, read in one query. Read it before
   * writing any row: a lookup that fails then leaves no Pending row behind
   * with no job to run it (#928).
   *
   * The limit is null when the DataGateway doesn't declare FetchGames, an
   * admin switched it off, or its row is gone (the ordinary flows then refuse
   * it one game at a time). The interview drops FetchGames when a DataGateway
   * declares no usable limit, so a declared FetchGames comes with one.
   */
  async plan(gatewayIds: readonly string[]): Promise<BatchedFetchLimits> {
    const ids = [...new Set(gatewayIds)];
    const gateways = await this.db.dataGateway.findMany({
      where: { id: { in: ids } },
      select: { id: true, capabilities: true, disabledCapabilities: true, fetchGamesMaxIds: true },
    });
    const limits = new Map<string, number | null>(ids.map((id) => [id, null]));

    for (const { id, capabilities, disabledCapabilities, fetchGamesMaxIds } of gateways) {
      const fetchesMany =
        capabilities.includes(DataGatewayCapability.FetchGames) &&
        !disabledCapabilities.includes(DataGatewayCapability.FetchGames);

      if (fetchesMany && fetchGamesMaxIds !== null && fetchGamesMaxIds >= 1) {
        limits.set(id, fetchGamesMaxIds);
      }
    }

    return limits;
  }

  /**
   * Adds the games' jobs. The two kinds go to Redis in two calls, so a failure
   * can leave the first kind queued: a caller that then deletes the rows is
   * safe, because either kind of fetch leaves out a game whose row is gone.
   *
   * Dispatching the same games again is safe too, and adds what is missing
   * (#900). Every BullMQ id follows from the games' Job row ids, and BullMQ
   * drops a job whose id it holds. It forgets finished jobs in time, so the
   * ordinary flow of a game that has started is left out: added again, its
   * fetch would become a child the running import has to wait for. A batched
   * fetch drops the games that finished, or that an import job owns, itself.
   */
  async dispatch(
    games: readonly DispatchedGame[],
    limits: BatchedFetchLimits,
    context: DispatchContext,
    meta: JobActorMeta,
  ): Promise<void> {
    const alone: DispatchedGame[] = [];
    const groups: { games: DispatchedGame[]; gatewayId: string }[] = [];

    for (const [gatewayId, held] of byDataGateway(games)) {
      const limit = limits.get(gatewayId) ?? null;

      if (limit === null || held.length === 1) {
        alone.push(...held);
      } else {
        groups.push(...chunk(held, limit).map((group) => ({ games: group, gatewayId })));
      }
    }

    const notStarted = alone.filter((game) => !game.started);

    if (notStarted.length > 0) {
      const flows = notStarted.map((game) => buildBaseFlow(importPayload(game, context), meta));

      // A producer that is closing takes nothing and answers undefined. A request
      // still running when the server stops can meet one, and its batch must not
      // read as queued then: nothing would ever run it (#900).
      if ((await this.flowProducer.addBulk(flows)) === undefined) {
        throw new Error(`${flows.length} import(s) were not queued: the server is stopping`);
      }
    }

    if (groups.length > 0) {
      await this.fetchQueue.addBulk(
        groups.map((group) => {
          const payload = batchedFetchPayload(group.gatewayId, group.games, context);

          return {
            name: JobNames.GamesFetch,
            data: wrapJobData(payload, meta),
            opts: {
              jobId: batchedFetchJobId(group.games),
              ...BATCHED_FETCH_JOB_OPTS,
              ...priorityOpts(payload),
            },
          };
        }),
      );
    }

    this.logger.log(
      `Queued ${games.length} import(s): ${notStarted.length} ordinary flow(s), ${groups.length} batched fetch(es)`,
    );
  }
}

/**
 * A batched fetch's BullMQ id, from its first game's Job row id. Prefixed,
 * because a game's own fetch job has the row id itself on the same queue. One
 * call adds all of a dispatch's batched fetches or none, so an id already
 * there means every game of that dispatch is in a job.
 */
function batchedFetchJobId([first]: readonly DispatchedGame[]): string {
  return `batched-${first.jobId}`;
}

function importPayload(game: DispatchedGame, context: DispatchContext): GameImportJobPayload {
  return {
    jobId: game.jobId,
    background: context.background,
    batchId: game.batchId,
    correlationId: context.correlationId,
    gatewayId: game.gatewayId,
    externalId: game.externalId,
    initiatorType: context.initiatorType,
    userId: context.userId,
    expansionExternalIds: [...game.expansionExternalIds],
    locale: context.locale,
    origin: ImportJobOrigin.Requested,
  };
}

function batchedFetchPayload(
  gatewayId: string,
  games: readonly DispatchedGame[],
  context: DispatchContext,
): BatchedFetchJobPayload {
  return {
    gatewayId,
    correlationId: context.correlationId,
    locale: context.locale,
    background: context.background,
    initiatorType: context.initiatorType,
    userId: context.userId,
    games: games.map(({ batchId, expansionExternalIds, externalId, jobId }) => ({
      batchId,
      expansionExternalIds: [...expansionExternalIds],
      externalId,
      jobId,
    })),
  };
}

function byDataGateway(games: readonly DispatchedGame[]): Map<string, DispatchedGame[]> {
  const held = new Map<string, DispatchedGame[]>();

  for (const game of games) {
    held.set(game.gatewayId, [...(held.get(game.gatewayId) ?? []), game]);
  }

  return held;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    groups.push(items.slice(start, start + size));
  }

  return groups;
}
