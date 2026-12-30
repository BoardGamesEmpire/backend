import type { InitiatorType } from '@bge/database';
import { DatabaseService, DataGatewayCapability } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { wrapJobData } from '@bge/queue-actor-context';
import { InjectFlowProducer, InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { FlowJob } from 'bullmq';
import { FlowProducer, Queue } from 'bullmq';
import { FlowProducerNames, JobNames, QueueNames } from '../constants/queue.constants';
import { BATCHED_FETCH_JOB_OPTS, buildBaseFlow, buildProductFlow, priorityOpts } from '../flows/import-flow.builder';
import type {
  BatchedFetchJobPayload,
  GameImportJobPayload,
  ProductImportJobPayload,
} from '../interfaces/import-job.interface';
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

/** A requested product whose Job row is written, ready to queue (#1576). */
export interface DispatchedProduct {
  batchId: string;
  externalId: string;
  gatewayId: string;
  jobId: string;

  /** As on {@link DispatchedGame}. */
  started?: boolean;
}

/** What every game or product of one dispatch shares. */
export interface DispatchContext {
  /** Whether the imports are background traffic, run after the ones a user started (#928). */
  background?: boolean;

  correlationId: string;
  initiatorType: InitiatorType;
  searchLanguage?: string;
  userId: string | null;
}

/** The ways a DataGateway can be asked for games now. */
export interface GatewayFetchRoutes {
  /** Whether it can be asked for one game (Fetch). It can offer FetchGames and not this. */
  fetchesOne: boolean;

  /** The most games one FetchGames call takes; null when it can't be asked for many at once. */
  maxPerFetch: number | null;
}

/** How each DataGateway of a dispatch can be asked for games, by its id. */
export type FetchPlan = ReadonlyMap<string, GatewayFetchRoutes>;

/**
 * Queues requested games, the way each one's DataGateway fetches best (#122,
 * #928). A DataGateway that fetches many games in one call (it declares
 * FetchGames, and no admin switched it off) gets one batched fetch job per
 * group of up to its `fetchGamesMaxIds`. Any other gets the ordinary flow per
 * game, and so does a game that is alone at its DataGateway, unless only
 * FetchGames is in use there. Should the DataGateway stop fetching many games
 * before a batched fetch job runs, that job falls back to the ordinary flows
 * itself.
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
   * How each DataGateway can be asked for games, read in one query. Read it
   * before writing any row: a lookup that fails then leaves no Pending row
   * behind with no job to run it (#928).
   *
   * `maxPerFetch` is null when the DataGateway doesn't declare FetchGames, an
   * admin switched it off, or its row is gone (the ordinary flows then refuse
   * it one game at a time). The interview drops FetchGames when a DataGateway
   * declares no usable limit, so a declared FetchGames comes with one.
   */
  async plan(gatewayIds: readonly string[]): Promise<FetchPlan> {
    const ids = [...new Set(gatewayIds)];
    const gateways = await this.db.dataGateway.findMany({
      where: { id: { in: ids } },
      select: { id: true, capabilities: true, disabledCapabilities: true, fetchGamesMaxIds: true },
    });
    const plan = new Map<string, GatewayFetchRoutes>(ids.map((id) => [id, NO_ROUTES]));

    for (const { id, capabilities, disabledCapabilities, fetchGamesMaxIds } of gateways) {
      const offers = (capability: DataGatewayCapability): boolean =>
        capabilities.includes(capability) && !disabledCapabilities.includes(capability);
      const fetchesMany =
        offers(DataGatewayCapability.FetchGames) && fetchGamesMaxIds !== null && fetchGamesMaxIds >= 1;

      plan.set(id, {
        fetchesOne: offers(DataGatewayCapability.Fetch),
        maxPerFetch: fetchesMany ? fetchGamesMaxIds : null,
      });
    }

    return plan;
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
   *
   * The games are grouped in the order of their Job row ids, so a repeat that
   * lists them in another order makes the same batched fetches. A plan that
   * changed in between can still group them differently. Two jobs may then
   * fetch the same game, but it is imported once, since its import job's id is
   * its Job row's.
   */
  async dispatch(
    games: readonly DispatchedGame[],
    plan: FetchPlan,
    context: DispatchContext,
    meta: JobActorMeta,
  ): Promise<void> {
    const alone: DispatchedGame[] = [];
    const groups: { games: DispatchedGame[]; gatewayId: string }[] = [];

    for (const [gatewayId, held] of byDataGateway(games)) {
      const { fetchesOne, maxPerFetch } = plan.get(gatewayId) ?? NO_ROUTES;

      if (maxPerFetch === null || (held.length === 1 && fetchesOne)) {
        alone.push(...held);
      } else {
        groups.push(...chunk([...held].sort(byJobId), maxPerFetch).map((group) => ({ games: group, gatewayId })));
      }
    }

    const notStarted = alone.filter((game) => !game.started);

    if (notStarted.length > 0) {
      await this.addFlows(notStarted.map((game) => buildBaseFlow(importPayload(game, context), meta)));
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

  /**
   * Adds a flow for each product whose job has not started (#1576). There is no
   * batched product fetch. Dispatching again is as safe as for games.
   */
  async dispatchProducts(
    products: readonly DispatchedProduct[],
    context: DispatchContext,
    meta: JobActorMeta,
  ): Promise<void> {
    const notStarted = products.filter((product) => !product.started);

    if (notStarted.length > 0) {
      await this.addFlows(notStarted.map((product) => buildProductFlow(productPayload(product, context), meta)));
    }

    this.logger.log(`Queued ${notStarted.length} of ${products.length} product import(s)`);
  }

  /**
   * A producer that is closing takes nothing and answers undefined. A request
   * still running when the server stops can meet one, and its batch must not
   * read as queued then: nothing would ever run it (#900).
   */
  private async addFlows(flows: FlowJob[]): Promise<void> {
    if ((await this.flowProducer.addBulk(flows)) === undefined) {
      throw new Error(`${flows.length} import(s) were not queued: the server is stopping`);
    }
  }
}

/** A DataGateway that can't be asked for games: its ordinary flows refuse them one at a time. */
const NO_ROUTES: GatewayFetchRoutes = { fetchesOne: false, maxPerFetch: null };

function byJobId(a: DispatchedGame, b: DispatchedGame): number {
  return a.jobId < b.jobId ? -1 : 1;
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
    searchLanguage: context.searchLanguage,
    origin: ImportJobOrigin.Requested,
  };
}

function productPayload(product: DispatchedProduct, context: DispatchContext): ProductImportJobPayload {
  return {
    jobId: product.jobId,
    background: context.background,
    batchId: product.batchId,
    correlationId: context.correlationId,
    gatewayId: product.gatewayId,
    externalId: product.externalId,
    initiatorType: context.initiatorType,
    userId: context.userId,
    searchLanguage: context.searchLanguage,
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
    searchLanguage: context.searchLanguage,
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
    const group = held.get(game.gatewayId);

    if (group) {
      group.push(game);
    } else {
      held.set(game.gatewayId, [game]);
    }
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
