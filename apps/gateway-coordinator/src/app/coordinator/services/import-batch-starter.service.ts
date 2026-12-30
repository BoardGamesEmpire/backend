import { AuditContextService } from '@bge/actor-context';
import type { JobType } from '@bge/database';
import {
  createOrReplay,
  DatabaseService,
  InitiatorType,
  JobStatus,
  normalizeClientRequestId,
  Prisma,
} from '@bge/database';
import { logFailure } from '@bge/logger';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'node:crypto';

/** An import batch as a request reads it back: the jobs it asked for, not the ones those added. */
const REQUESTED_JOB_SELECT = { id: true, idempotencyKey: true, payload: true, status: true } satisfies Prisma.JobSelect;

export interface RequestedBatch {
  id: string;
  jobs: Prisma.JobGetPayload<{ select: typeof REQUESTED_JOB_SELECT }>[];

  /** Null until every job of the batch is with Redis. */
  queuedAt: Date | null;
}

/** The Job row of one requested thing, without what every row of a batch shares. */
export interface ImportBatchRow {
  idempotencyKey: string;
  payload: Prisma.InputJsonObject;
  type: JobType;
}

export interface ImportBatchRequest {
  correlationId: string;

  /** Queues the batch's jobs, leaving out what has started. */
  dispatch(batch: RequestedBatch, meta: JobActorMeta): Promise<void>;

  /** Whether a batch an earlier send of the correlation id started is for what this request asks. */
  holds(batch: RequestedBatch): boolean;

  /** Names the write in log lines, such as 'game import'. */
  label: string;

  /** One per requested thing, in the order requested. */
  rows(batchId: string): ImportBatchRow[];

  /** What the batch holds, for the line logged once it is queued. */
  summary: string;

  /** The reason of the system actor, for a call made with no actor and no user. */
  systemReason: 'game-import' | 'product-import';

  userId: string | null;
}

export type StartedImportBatch =
  | { batch: RequestedBatch; kind: 'queued' }
  | {
      /** The user already started an import of something else with this correlation id (#900). */
      kind: 'correlation-id-reused';
    };

/** An import batch that can't be deleted, because its jobs may still run: rolls the delete back. */
class BatchInUseError extends Error {
  constructor(batchId: string) {
    super(`Import batchId=${batchId} is kept after queueing it failed: a repeat queued it, or a job of it has started`);
  }
}

/**
 * Starts an import batch, whatever it imports (#122, #1576): writes it and its
 * jobs, queues them, and answers a request sent again with the first batch.
 */
@Injectable()
export class ImportBatchStarterService {
  private readonly logger = new Logger(ImportBatchStarterService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly auditContext: AuditContextService,
  ) {}

  /**
   * A user's request is keyed by its correlation id, so sending it again
   * starts nothing and answers the first batch (#900). A batch the server
   * starts itself has no user and no key.
   *
   * The first batch is only answered once it is known to be queued. Its first
   * send may have stopped after writing it, or may still be queueing it and
   * about to fail, so a repeat that finds it unqueued queues it too.
   */
  async start(request: ImportBatchRequest): Promise<StartedImportBatch> {
    const { userId } = request;
    const clientRequestId = userId === null ? undefined : normalizeClientRequestId(request.correlationId);

    const { row: batch, replayed } = await createOrReplay<RequestedBatch>({
      clientRequestId,
      create: () => this.createBatch(request, clientRequestId),
      find: (key) =>
        this.db.importBatch.findFirst({
          where: { clientRequestId: key, userId },
          select: { id: true, jobs: { where: { parentJobId: null }, select: REQUESTED_JOB_SELECT }, queuedAt: true },
        }),
      label: request.label,
      logger: this.logger,
    });

    if (replayed && !request.holds(batch)) {
      return { kind: 'correlation-id-reused' };
    }

    if (!replayed) {
      await this.queueOrDelete(batch, request);
    } else if (batch.queuedAt === null) {
      await this.queue(batch, request);
    }

    return { batch, kind: 'queued' };
  }

  /**
   * Queues a batch this request made. If that fails, the batch is deleted: the
   * caller is told the import failed, and no batch is left in their list that
   * nothing will run. Redis may have taken the jobs, or some of them, so a
   * worker leaves out one whose row is gone.
   *
   * A batch that is in use is kept: a repeat may have queued it meanwhile and
   * answered with it, or a worker may have started a job Redis did take, which
   * would then import something no batch accounts for. When the batch is kept
   * or the delete fails, a repeat finds it unqueued and queues it.
   */
  private async queueOrDelete(batch: RequestedBatch, request: ImportBatchRequest): Promise<void> {
    try {
      await this.queue(batch, request);
    } catch (error) {
      await this.deleteUnused(batch.id).catch((deleteError: unknown) => {
        if (deleteError instanceof BatchInUseError) {
          this.logger.warn(deleteError.message);
          return;
        }

        logFailure(this.logger, `Could not delete import batchId=${batch.id} after queueing it failed`, deleteError);
      });

      throw error;
    }
  }

  /**
   * Deletes a batch no repeat has queued and no worker has started. Its jobs go
   * first, each only while it is Pending. A worker starts a job by moving its
   * row off Pending, so of the two writes the second waits for the first and
   * then finds the row changed: either the worker finds the row gone and does
   * nothing, or the row is left here. The batch then can't go, and the error
   * rolls the delete back, so a repeat finds every job the batch had.
   */
  private async deleteUnused(batchId: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      await tx.job.deleteMany({ where: { batchId, status: JobStatus.Pending } });

      const { count } = await tx.importBatch.deleteMany({
        where: { id: batchId, jobs: { none: {} }, queuedAt: null },
      });

      if (count === 0) {
        throw new BatchInUseError(batchId);
      }
    });
  }

  /**
   * Queues the batch's jobs, then marks it queued. Doing so twice, even at the
   * same moment, runs each job once (ImportDispatcherService).
   *
   * Fails when the batch is gone by then: the send that made it failed to
   * queue it and deleted it, so its jobs will do nothing.
   */
  private async queue(batch: RequestedBatch, request: ImportBatchRequest): Promise<void> {
    const batchId = batch.id;

    await request.dispatch(batch, this.actorMeta(request));

    const { count } = await this.db.importBatch.updateMany({
      where: { id: batchId },
      data: { queuedAt: new Date() },
    });

    if (count === 0) {
      throw new Error(`Import batchId=${batchId} was deleted while it was being queued`);
    }

    this.logger.log(`Enqueued import batchId=${batchId}: ${request.summary}`);
  }

  /**
   * The global GrpcInternalActorInterceptor puts the request's actor in CLS
   * from x-bge-actor, API-key actors included (#650). Prefer it, so the key
   * survives the queue hop into the worker's ActorAwareWorkerHost and onto
   * the flows the import processor spawns. The interceptor refuses a call with
   * no actor, so the fallback below serves only a call made outside a gRPC
   * scope: it rebuilds the actor from userId. The userId still decides
   * initiatorType and the job rows.
   */
  private actorMeta({ correlationId, systemReason, userId }: ImportBatchRequest): JobActorMeta {
    return {
      actor:
        this.auditContext.getActor() ?? (userId ? { kind: 'user', userId } : { kind: 'system', reason: systemReason }),
      correlationId,
    };
  }

  /**
   * Creates the import batch and its Job rows together, so neither exists
   * without the other. Status starts Pending; the fetch processor transitions
   * it to Running on first attempt.
   */
  private async createBatch(request: ImportBatchRequest, clientRequestId: string | undefined): Promise<RequestedBatch> {
    const { correlationId, userId } = request;
    const batchId = crypto.randomUUID();

    const [batch, jobs] = await this.db.$transaction([
      this.db.importBatch.create({
        data: { id: batchId, clientRequestId, correlationId, userId },
        select: { id: true, queuedAt: true },
      }),
      this.db.job.createManyAndReturn({
        data: request.rows(batchId).map((row) => ({
          ...row,
          status: JobStatus.Pending,
          initiatorType: initiatorTypeOf(userId),
          userId,
          batchId,
          parentJobId: null,
        })),
        select: REQUESTED_JOB_SELECT,
      }),
    ]);

    return { ...batch, jobs };
  }
}

export function initiatorTypeOf(userId: string | null): InitiatorType {
  return userId ? InitiatorType.User : InitiatorType.System;
}
