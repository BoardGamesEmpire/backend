import type { Prisma } from '@bge/database';
import { DatabaseService, InitiatorType, JobStatus, JobType } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { InjectFlowProducer } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { FlowProducer } from 'bullmq';
import { FlowProducerNames } from '../constants/queue.constants';
import { buildBaseFlow, buildExpansionFlow } from '../flows/import-flow.builder';
import type { GameImportJobPayload } from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import { importJobKey } from '../utils/idempotency-key';

export interface SpawnExpansionsInput {
  /** Whether the import is background traffic; its expansion flows inherit it (#928). */
  background?: boolean;

  batchId: string;
  correlationId: string;
  expansionExternalIds: string[];
  gatewayId: string;
  initiatorType: InitiatorType;

  /** The requested game's Job row id — becomes each expansion row's parentJobId. */
  parentJobId: string;

  searchLanguage?: string;
  userId: string | null;
}

export interface SpawnBaseGameInput {
  /** Whether the import is background traffic; the added base game inherits it (#928). */
  background?: boolean;

  batchId: string;
  correlationId: string;

  /** External id of the base game to add. */
  externalId: string;

  gatewayId: string;
  initiatorType: InitiatorType;

  /** The Job row id of the game that needs the base game — becomes its parentJobId. */
  parentJobId: string;

  searchLanguage?: string;
  userId: string | null;
}

export interface SpawnLinkedGamesInput {
  /** Whether the import is background traffic; the added games inherit it (#928). */
  background?: boolean;

  batchId: string;
  correlationId: string;

  /** External ids of the games to add. */
  externalIds: readonly string[];

  gatewayId: string;
  initiatorType: InitiatorType;

  /** The Job row id of the product linked to them — becomes their parentJobId. */
  parentJobId: string;

  searchLanguage?: string;
  userId: string | null;
}

interface ClaimInput {
  batchId: string;
  correlationId: string;
  externalIds: readonly string[];
  gatewayId: string;
  initiatorType: InitiatorType;
  origin: ImportJobOrigin;
  parentJobId: string;
  userId: string | null;
}

/** One game of an import batch. */
export interface BatchGame {
  batchId: string;
  externalId: string;
  gatewayId: string;
}

/** Games of an import batch, all of one DataGateway. */
export interface BatchGames {
  batchId: string;
  externalIds: readonly string[];
  gatewayId: string;
}

/** A row this job added to the batch whose flow has yet to run. */
interface ClaimedRow {
  externalId: string;
  id: string;
}

/**
 * Creates and enqueues the flows of the expansions chosen with a requested
 * game, once its DataGateway link exists, the flow of a base game that a game
 * in the batch needs (#971), and the flows of the games a product is linked to
 * (#1576). Runs in apps/worker (a *producer* to the fetch queue — it never
 * consumes fetch jobs, so the worker still never calls a gateway).
 *
 * A game has one job per batch, and the job that added it first owns it
 * (#122). Two requested games can share an expansion, and an expansion or a
 * base game can also be one the batch asked for. Whoever comes second finds
 * the row and leaves it to its owner, so nothing is imported twice. The row
 * says only why its owner added it. Who else wanted the game is read from the
 * requested games' rows, which hold their choices from the start.
 *
 * Idempotent by construction, so a retry of the owner's import re-runs it
 * harmlessly:
 *   1. a row that exists is left untouched rather than duplicated;
 *   2. only this job's rows still Pending are (re-)enqueued — a terminal one
 *      from a prior attempt must not be resurrected;
 *   3. each flow's jobId is pinned to its Job row id, so a re-add of a
 *      still-queued job de-dupes at BullMQ.
 */
@Injectable()
export class ExpansionSpawnerService {
  private readonly logger = new Logger(ExpansionSpawnerService.name);

  constructor(
    private readonly db: DatabaseService,
    @InjectFlowProducer(FlowProducerNames.GamesImport)
    private readonly flowProducer: FlowProducer,
  ) {}

  async spawn(input: SpawnExpansionsInput, meta: JobActorMeta): Promise<void> {
    const { batchId, parentJobId } = input;
    const rows = await this.claimRows({
      batchId,
      correlationId: input.correlationId,
      externalIds: input.expansionExternalIds,
      gatewayId: input.gatewayId,
      initiatorType: input.initiatorType,
      origin: ImportJobOrigin.ChosenExpansion,
      parentJobId,
      userId: input.userId,
    });

    if (rows.length === 0) {
      return;
    }

    await this.flowProducer.addBulk(
      rows.map(({ externalId, id }) =>
        buildExpansionFlow(
          {
            jobId: id,
            background: input.background,
            batchId,
            correlationId: input.correlationId,
            gatewayId: input.gatewayId,
            externalId,
            initiatorType: input.initiatorType,
            userId: input.userId,
            searchLanguage: input.searchLanguage,
            origin: ImportJobOrigin.ChosenExpansion,
          } satisfies GameImportJobPayload,
          meta,
        ),
      ),
    );

    this.logger.log(`Spawned ${rows.length} expansion flow(s) for jobId=${parentJobId} batchId=${batchId}`);
  }

  /**
   * The external ids of the batch's requested games that chose the game as an
   * expansion, at the DataGateway they share. The game's own row can't say:
   * it may be there as a requested game or an added base game, and it names
   * one parent where several can have chosen it (#122).
   */
  async requestedGamesThatChose({ batchId, externalId, gatewayId }: BatchGame): Promise<string[]> {
    const choosers = await this.db.job.findMany({
      where: {
        batchId,
        type: JobType.GameImport,
        parentJobId: null,
        AND: [
          { payload: { path: ['gatewayId'], equals: gatewayId } },
          { payload: { path: ['expansionExternalIds'], array_contains: [externalId] } },
        ],
      },
      select: { payload: true },
      orderBy: { id: 'asc' },
    });

    return choosers.flatMap(({ payload }) => {
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma types a JSON column as JsonValue; every producer writes a job's payload in this shape (#1321)
      const { externalId: chooser } = (payload ?? {}) as { externalId?: string };

      return chooser === undefined ? [] : [chooser];
    });
  }

  /**
   * Those of the games that the batch has finished importing, so the game
   * catalog holds what their DataGateway says of them now (#122).
   */
  async importedGames({ batchId, externalIds, gatewayId }: BatchGames): Promise<string[]> {
    if (externalIds.length === 0) {
      return [];
    }

    const externalIdByKey = new Map(
      externalIds.map((externalId) => [importJobKey(batchId, gatewayId, externalId), externalId]),
    );
    const rows = await this.db.job.findMany({
      where: { idempotencyKey: { in: [...externalIdByKey.keys()] }, status: JobStatus.Completed },
      select: { idempotencyKey: true },
    });

    return rows.flatMap(({ idempotencyKey }) => externalIdByKey.get(idempotencyKey ?? '') ?? []);
  }

  /**
   * Adds a base game to the import batch, for a game whose DataGateway names
   * base games none of which is in the game catalog (#971). The base game is
   * imported as any game is, and adds no base game of its own. Nothing is
   * added when the batch already imports the game, however it came into it.
   */
  async spawnBaseGame(input: SpawnBaseGameInput, meta: JobActorMeta): Promise<void> {
    const [row] = await this.claimRows({
      batchId: input.batchId,
      correlationId: input.correlationId,
      externalIds: [input.externalId],
      gatewayId: input.gatewayId,
      initiatorType: input.initiatorType,
      origin: ImportJobOrigin.AddedBaseGame,
      parentJobId: input.parentJobId,
      userId: input.userId,
    });

    if (row === undefined) {
      this.logger.log(
        `Base game externalId=${input.externalId} for jobId=${input.parentJobId} is already in batchId=${input.batchId}`,
      );
      return;
    }

    await this.flowProducer.add(
      buildBaseFlow(
        {
          jobId: row.id,
          background: input.background,
          batchId: input.batchId,
          correlationId: input.correlationId,
          gatewayId: input.gatewayId,
          externalId: input.externalId,
          initiatorType: input.initiatorType,
          userId: input.userId,
          searchLanguage: input.searchLanguage,
          origin: ImportJobOrigin.AddedBaseGame,
        } satisfies GameImportJobPayload,
        meta,
      ),
    );

    this.logger.log(
      `Added base game externalId=${input.externalId} for jobId=${input.parentJobId} batchId=${input.batchId}`,
    );
  }

  /**
   * Adds the games a product is linked to and the game catalog lacks (#1576),
   * as `spawnBaseGame` adds one. A game the batch already imports, for another
   * product or for itself, is left to its job, so a line two products share is
   * imported once. An added game adds no base game of its own.
   */
  async spawnLinkedGames(input: SpawnLinkedGamesInput, meta: JobActorMeta): Promise<void> {
    const rows = await this.claimRows({
      batchId: input.batchId,
      correlationId: input.correlationId,
      externalIds: input.externalIds,
      gatewayId: input.gatewayId,
      initiatorType: input.initiatorType,
      origin: ImportJobOrigin.AddedLinkedGame,
      parentJobId: input.parentJobId,
      userId: input.userId,
    });

    if (rows.length === 0) {
      return;
    }

    await this.flowProducer.addBulk(
      rows.map(({ externalId, id }) =>
        buildBaseFlow(
          {
            jobId: id,
            background: input.background,
            batchId: input.batchId,
            correlationId: input.correlationId,
            gatewayId: input.gatewayId,
            externalId,
            initiatorType: input.initiatorType,
            userId: input.userId,
            searchLanguage: input.searchLanguage,
            origin: ImportJobOrigin.AddedLinkedGame,
          } satisfies GameImportJobPayload,
          meta,
        ),
      ),
    );

    this.logger.log(`Added ${rows.length} linked game(s) for jobId=${input.parentJobId} batchId=${input.batchId}`);
  }

  /**
   * Adds a row for each game the batch does not import yet, and answers the
   * rows whose flows this job has to start: its own, of this origin, still
   * Pending.
   *
   * The insert skips rows that exist. An upsert would raise a unique violation
   * when two games add the same one at the same moment, and fail an import
   * that has a single attempt. It is one statement, over sorted keys, in no
   * wider transaction: two inserts taking the same keys in different orders
   * would deadlock.
   */
  private async claimRows(input: ClaimInput): Promise<ClaimedRow[]> {
    const externalIdByKey = new Map(
      input.externalIds.map((externalId) => [importJobKey(input.batchId, input.gatewayId, externalId), externalId]),
    );
    const keys = [...externalIdByKey.keys()].sort();

    if (keys.length === 0) {
      return [];
    }

    await this.db.job.createMany({
      data: keys.map((key) => ({
        type: JobType.GameImport,
        status: JobStatus.Pending,
        initiatorType: input.initiatorType,
        userId: input.userId,
        batchId: input.batchId,
        parentJobId: input.parentJobId,
        idempotencyKey: key,
        payload: {
          correlationId: input.correlationId,
          gatewayId: input.gatewayId,
          externalId: externalIdByKey.get(key),
          origin: input.origin,
        } satisfies Prisma.InputJsonObject,
      })),
      skipDuplicates: true,
    });

    const rows = await this.db.job.findMany({
      where: {
        idempotencyKey: { in: keys },
        parentJobId: input.parentJobId,
        payload: { path: ['origin'], equals: input.origin },
        status: JobStatus.Pending,
      },
      select: { id: true, idempotencyKey: true },
      orderBy: { idempotencyKey: 'asc' },
    });

    return rows.flatMap(({ id, idempotencyKey }) => {
      const externalId = externalIdByKey.get(idempotencyKey ?? '');

      return externalId === undefined ? [] : [{ externalId, id }];
    });
  }
}
