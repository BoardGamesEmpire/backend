import { AuditContextService } from '@bge/actor-context';
import { DatabaseService, DataGatewayCapability, InitiatorType, JobStatus, JobType } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { wrapJobData } from '@bge/queue-actor-context';
import { InjectFlowProducer, InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { FlowProducer, Queue } from 'bullmq';
import * as crypto from 'node:crypto';
import { FlowProducerNames, JobNames, QueueNames } from '../constants/queue.constants';
import { BATCHED_FETCH_JOB_OPTS, buildBaseFlow, priorityOpts } from '../flows/import-flow.builder';
import type {
  BatchedFetchGame,
  BatchedFetchJobPayload,
  GameImportJobPayload,
} from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import { idempotencyKeyFor } from '../utils/idempotency-key';

/** Many games of one DataGateway to import, such as a sync's (#928). */
export interface BatchedImportInput {
  /**
   * Whether the imports are background traffic, run after the ones a user
   * started. The producer decides: a sync sets it.
   */
  background: boolean;

  correlationId: string;

  /** The games to import. A repeated id imports once. */
  externalIds: readonly string[];

  gatewayId: string;
  locale?: string;
  userId: string | null;
}

export interface BatchedImportResult {
  /** One per distinct external id, in the order first given. */
  jobs: BatchedFetchGame[];
}

/**
 * Imports many games from one DataGateway (#928). Each game is its own import
 * batch, as if imported alone, so batch completion, an added base game and
 * the events don't change; the producer decides what to tell its user.
 *
 * A DataGateway that fetches many games in one call (it declares FetchGames,
 * and no admin switched it off) gets one batched fetch job per group of up to
 * its `fetchGamesMaxIds`. Any other gets the ordinary flow per game. Should
 * the DataGateway stop fetching many games before a batched fetch job runs,
 * that job falls back to the ordinary flows itself.
 */
@Injectable()
export class BatchedImportEnqueuerService {
  private readonly logger = new Logger(BatchedImportEnqueuerService.name);

  constructor(
    private readonly db: DatabaseService,
    @InjectQueue(QueueNames.GatewayFetch)
    private readonly fetchQueue: Queue,
    @InjectFlowProducer(FlowProducerNames.GamesImport)
    private readonly flowProducer: FlowProducer,
    private readonly auditContext: AuditContextService,
  ) {}

  async enqueue(input: BatchedImportInput): Promise<BatchedImportResult> {
    const externalIds = [...new Set(input.externalIds)];
    if (externalIds.length === 0) {
      return { jobs: [] };
    }

    // Read before any row is written: a lookup that fails then leaves no
    // Pending row behind with no job to run it (#928).
    const maxIds = await this.batchedFetchLimit(input.gatewayId);

    const initiatorType = input.userId ? InitiatorType.User : InitiatorType.System;
    const games = await this.createJobRows(externalIds, input, initiatorType);

    // Prefer the actor in CLS, API-key actors included, so it survives the
    // queue hop. Outside a request scope, rebuild it from userId, as the
    // coordinator's enqueuer does. input.userId still decides initiatorType
    // and the job rows.
    const meta: JobActorMeta = {
      actor:
        this.auditContext.getActor() ??
        (input.userId ? { kind: 'user', userId: input.userId } : { kind: 'system', reason: 'game-import' }),
      correlationId: input.correlationId,
    };

    if (maxIds === null) {
      await this.flowProducer.addBulk(
        games.map((game) => buildBaseFlow(this.importPayload(input, initiatorType, game), meta)),
      );
      this.logger.log(`Enqueued ${games.length} import(s) for gateway=${input.gatewayId}, one flow each`);
      return { jobs: games };
    }

    const groups = chunk(games, maxIds);
    await this.fetchQueue.addBulk(
      groups.map((group) => {
        const payload: BatchedFetchJobPayload = {
          gatewayId: input.gatewayId,
          correlationId: input.correlationId,
          locale: input.locale,
          background: input.background,
          initiatorType,
          userId: input.userId,
          games: group,
        };

        return {
          name: JobNames.GamesFetch,
          data: wrapJobData(payload, meta),
          opts: { ...BATCHED_FETCH_JOB_OPTS, ...priorityOpts(payload) },
        };
      }),
    );

    this.logger.log(
      `Enqueued ${games.length} import(s) for gateway=${input.gatewayId} in ${groups.length} batched fetch(es)`,
    );

    return { jobs: games };
  }

  /**
   * The most games one FetchGames call takes, or null when the DataGateway
   * doesn't fetch many games: it doesn't declare FetchGames, an admin
   * switched it off, or the row is gone (the ordinary flows then refuse it
   * one game at a time). The interview drops FetchGames when a DataGateway
   * declares no usable limit, so a declared FetchGames comes with one.
   */
  private async batchedFetchLimit(gatewayId: string): Promise<number | null> {
    const gateway = await this.db.dataGateway.findUnique({
      where: { id: gatewayId },
      select: { capabilities: true, disabledCapabilities: true, fetchGamesMaxIds: true },
    });

    if (
      !gateway?.capabilities.includes(DataGatewayCapability.FetchGames) ||
      gateway.disabledCapabilities.includes(DataGatewayCapability.FetchGames) ||
      !gateway.fetchGamesMaxIds ||
      gateway.fetchGamesMaxIds < 1
    ) {
      return null;
    }

    return gateway.fetchGamesMaxIds;
  }

  /**
   * One Pending Job row per game, each in an import batch of its own, as the
   * game the batch asked for. The batches come first, since their jobs
   * point to them. `$transaction` keeps the order, so row i is external id i.
   */
  private async createJobRows(
    externalIds: readonly string[],
    input: BatchedImportInput,
    initiatorType: InitiatorType,
  ): Promise<BatchedFetchGame[]> {
    const batchIds = externalIds.map(() => crypto.randomUUID());

    const [, ...rows] = await this.db.$transaction([
      this.db.importBatch.createMany({
        data: batchIds.map((id) => ({ id, correlationId: input.correlationId, userId: input.userId })),
      }),
      ...externalIds.map((externalId, index) =>
        this.db.job.create({
          data: {
            type: JobType.GameImport,
            status: JobStatus.Pending,
            initiatorType,
            userId: input.userId,
            batchId: batchIds[index],
            parentJobId: null,
            idempotencyKey: idempotencyKeyFor(batchIds[index], 'base', externalId),
            payload: {
              correlationId: input.correlationId,
              gatewayId: input.gatewayId,
              externalId,
              expansionExternalIds: [],
              origin: ImportJobOrigin.Requested,
            },
          },
          select: { id: true },
        }),
      ),
    ]);

    return rows.map((row, index) => ({ externalId: externalIds[index], batchId: batchIds[index], jobId: row.id }));
  }

  private importPayload(
    input: BatchedImportInput,
    initiatorType: InitiatorType,
    game: BatchedFetchGame,
  ): GameImportJobPayload {
    return {
      jobId: game.jobId,
      background: input.background,
      batchId: game.batchId,
      correlationId: input.correlationId,
      gatewayId: input.gatewayId,
      externalId: game.externalId,
      initiatorType,
      userId: input.userId,
      expansionExternalIds: [],
      locale: input.locale,
      origin: ImportJobOrigin.Requested,
    };
  }
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let start = 0; start < items.length; start += size) {
    groups.push(items.slice(start, start + size));
  }

  return groups;
}
