import { AuditContextService } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import {
  createOrReplay,
  DatabaseService,
  InitiatorType,
  JobStatus,
  JobType,
  normalizeClientRequestId,
} from '@bge/database';
import type { RequestedGame } from '@bge/game-import';
import { buildBaseFlow, FlowProducerNames, importJobKey, ImportJobOrigin, mergeRequestedGames } from '@bge/game-import';
import { logFailure } from '@bge/logger';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { InjectFlowProducer } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { FlowProducer } from 'bullmq';
import * as crypto from 'node:crypto';

/** An import batch as a request reads it back: its requested games' jobs, not the ones those added. */
const REQUESTED_JOB_SELECT = { id: true, idempotencyKey: true, payload: true, status: true } satisfies Prisma.JobSelect;

interface RequestedBatch {
  id: string;
  jobs: Prisma.JobGetPayload<{ select: typeof REQUESTED_JOB_SELECT }>[];

  /** Null until every job of the batch is with Redis. */
  queuedAt: Date | null;
}

@Injectable()
export class GameImportEnqueuerService {
  private readonly logger = new Logger(GameImportEnqueuerService.name);

  constructor(
    private readonly db: DatabaseService,
    @InjectFlowProducer(FlowProducerNames.GamesImport)
    private readonly flowProducer: FlowProducer,
    private readonly auditContext: AuditContextService,
  ) {}

  /**
   * Starts one import batch for the requested games (#122): a job for each,
   * and its import flow.
   *
   *   GameImport (requested game) — persists the game, then spawns expansion flows
   *   └── GameFetch — fetches the game's data, returns GameData
   *
   * Expansions are deliberately NOT enqueued here. The import processor
   * spawns one expansion flow per id *after* its game's GameSource exists, so
   * an expansion can never run before its base (the ordering bug this fixes).
   * No gateway calls happen here — fetches run in the gateway-worker.
   *
   * A user's request is keyed by its correlation id, so sending it again
   * starts nothing and answers the first batch (#900). A batch the server
   * starts itself has no user and no key.
   *
   * The first batch is only answered once it is known to be queued. Its first
   * send may have stopped after writing it, or may still be queueing it and
   * about to fail, so a repeat that finds it unqueued queues it too.
   */
  async enqueue(input: StartGameImportInput): Promise<EnqueueResult> {
    const games = mergeRequestedGames(input.games);
    const { userId } = input;
    const clientRequestId = userId === null ? undefined : normalizeClientRequestId(input.correlationId);

    const { row: batch, replayed } = await createOrReplay<RequestedBatch>({
      clientRequestId,
      create: () => this.createBatch(games, input, clientRequestId),
      find: (key) =>
        this.db.importBatch.findFirst({
          where: { clientRequestId: key, userId },
          select: { id: true, jobs: { where: { parentJobId: null }, select: REQUESTED_JOB_SELECT }, queuedAt: true },
        }),
      label: 'game import',
      logger: this.logger,
    });

    if (replayed && !holdsExactly(batch, games)) {
      return { kind: 'correlation-id-reused' };
    }

    const jobs = games.map(({ externalId, gatewayId }) => ({
      externalId,
      gatewayId,
      jobId: jobOf(batch, { externalId, gatewayId }).id,
    }));

    if (!replayed) {
      await this.queueOrDelete(batch, games, input);
    } else if (batch.queuedAt === null) {
      await this.queue(batch, games, input);
    }

    return { batchId: batch.id, jobs, kind: 'queued' };
  }

  /**
   * Queues a batch this request made. If that fails, the batch is deleted: the
   * caller is told the import failed, and no batch is left in their list that
   * nothing will run. Redis may have taken the jobs, or some of them, so a
   * worker leaves out a game whose row is gone.
   *
   * A repeat may have queued the batch meanwhile and answered with it, so only
   * a batch still not queued is deleted. When the delete fails, a repeat
   * finds the batch unqueued and queues it.
   */
  private async queueOrDelete(
    batch: RequestedBatch,
    games: readonly RequestedGame[],
    input: StartGameImportInput,
  ): Promise<void> {
    try {
      await this.queue(batch, games, input);
    } catch (error) {
      await this.db.importBatch
        .deleteMany({ where: { id: batch.id, queuedAt: null } })
        .catch((deleteError: unknown) => {
          logFailure(this.logger, `Could not delete import batchId=${batch.id} after queueing it failed`, deleteError);
        });

      throw error;
    }
  }

  /**
   * Queues the batch's games, then marks it queued. Doing so twice, even at the
   * same moment, runs each game once, since a flow's ids are its Job row's.
   *
   * Fails when the batch is gone by then: the send that made it failed to
   * queue it and deleted it, so its jobs will do nothing.
   */
  private async queue(
    batch: RequestedBatch,
    games: readonly RequestedGame[],
    input: StartGameImportInput,
  ): Promise<void> {
    const batchId = batch.id;

    const meta = this.actorMeta(input);
    const flows = games.flatMap((game) => {
      const { id, status } = jobOf(batch, game);

      // BullMQ drops a flow whose id it holds, but forgets a finished job in
      // time. Added again then, the fetch of a game that has started would
      // become a child its running import has to wait for.
      if (status !== JobStatus.Pending) {
        return [];
      }

      return [
        buildBaseFlow(
          {
            jobId: id,
            background: input.background,
            batchId,
            correlationId: input.correlationId,
            gatewayId: game.gatewayId,
            externalId: game.externalId,
            initiatorType: initiatorTypeOf(input),
            userId: input.userId,
            expansionExternalIds: [...game.expansionExternalIds],
            locale: input.locale,
            origin: ImportJobOrigin.Requested,
          },
          meta,
        ),
      ];
    });

    await this.flowProducer.addBulk(flows);

    const { count } = await this.db.importBatch.updateMany({
      where: { id: batchId },
      data: { queuedAt: new Date() },
    });

    if (count === 0) {
      throw new Error(`Import batchId=${batchId} was deleted while it was being queued`);
    }

    const expansions = games.reduce((sum, game) => sum + game.expansionExternalIds.length, 0);
    this.logger.log(`Enqueued import batchId=${batchId}: games=${games.length} deferred expansions=${expansions}`);
  }

  /**
   * The global GrpcInternalActorInterceptor puts the request's actor in CLS
   * from x-bge-actor, API-key actors included (#650). Prefer it, so the key
   * survives the queue hop into the worker's ActorAwareWorkerHost and onto
   * the expansion flows the import processor spawns. The interceptor refuses a
   * call with no actor, so the fallback below serves only a call made
   * outside a gRPC scope: it rebuilds the actor from userId. input.userId
   * still decides initiatorType and the job rows.
   */
  private actorMeta({ correlationId, userId }: StartGameImportInput): JobActorMeta {
    return {
      actor:
        this.auditContext.getActor() ?? (userId ? { kind: 'user', userId } : { kind: 'system', reason: 'game-import' }),
      correlationId,
    };
  }

  /**
   * Creates the import batch and a Job row per requested game together, so
   * neither exists without the other. Status starts Pending; the fetch
   * processor transitions it to Running on first attempt. The
   * `expansionExternalIds` snapshot lets the status endpoint render the full
   * requested graph (including expansions not yet spawned), and tells a repeat
   * of the request from another request with the same correlation id.
   */
  private async createBatch(
    games: readonly RequestedGame[],
    input: StartGameImportInput,
    clientRequestId: string | undefined,
  ): Promise<RequestedBatch> {
    const { correlationId, userId } = input;
    const batchId = crypto.randomUUID();

    const [batch, jobs] = await this.db.$transaction([
      this.db.importBatch.create({
        data: { id: batchId, clientRequestId, correlationId, userId },
        select: { id: true, queuedAt: true },
      }),
      this.db.job.createManyAndReturn({
        data: games.map(({ expansionExternalIds, externalId, gatewayId }) => ({
          type: JobType.GameImport,
          status: JobStatus.Pending,
          initiatorType: initiatorTypeOf(input),
          userId,
          batchId,
          parentJobId: null,
          idempotencyKey: importJobKey(batchId, gatewayId, externalId),
          payload: {
            correlationId,
            gatewayId,
            externalId,
            expansionExternalIds: [...expansionExternalIds],
            origin: ImportJobOrigin.Requested,
          },
        })),
        select: REQUESTED_JOB_SELECT,
      }),
    ]);

    return { ...batch, jobs };
  }
}

function initiatorTypeOf({ userId }: StartGameImportInput): InitiatorType {
  return userId ? InitiatorType.User : InitiatorType.System;
}

type GameKey = Pick<RequestedGame, 'externalId' | 'gatewayId'>;

function findJob({ id, jobs }: RequestedBatch, { externalId, gatewayId }: GameKey) {
  const key = importJobKey(id, gatewayId, externalId);

  return jobs.find((job) => job.idempotencyKey === key);
}

function jobOf(batch: RequestedBatch, game: GameKey) {
  const job = findJob(batch, game);

  if (job === undefined) {
    throw new Error(`Import batchId=${batch.id} has no job for a game it was asked for`);
  }

  return job;
}

/** Whether the batch was started for just these games and expansions, in any order. */
function holdsExactly(batch: RequestedBatch, games: readonly RequestedGame[]): boolean {
  return (
    batch.jobs.length === games.length &&
    games.every((game) => {
      const job = findJob(batch, game);
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma types a JSON column as JsonValue; createBatch writes the job's payload in this shape (#1321)
      const payload = (job?.payload ?? {}) as { expansionExternalIds?: string[] };
      const chosen = new Set(payload.expansionExternalIds);

      return (
        job !== undefined &&
        chosen.size === game.expansionExternalIds.length &&
        game.expansionExternalIds.every((externalId) => chosen.has(externalId))
      );
    })
  );
}

export interface StartGameImportInput {
  /**
   * Whether the import is background traffic, run after the ones a user
   * started. The producer decides: a sync or a re-import sweep sets it, and the
   * flows the import spawns inherit it (#928).
   */
  background?: boolean;

  correlationId: string;
  games: readonly RequestedGame[];
  locale?: string;
  userId: string | null;
}

export interface RequestedGameJob {
  externalId: string;
  gatewayId: string;
  jobId: string;
}

export type EnqueueResult =
  | {
      batchId: string;

      /** One per requested game, in the order requested. */
      jobs: RequestedGameJob[];

      kind: 'queued';
    }
  | {
      /** The user already started an import of different games with this correlation id (#900). */
      kind: 'correlation-id-reused';
    };
