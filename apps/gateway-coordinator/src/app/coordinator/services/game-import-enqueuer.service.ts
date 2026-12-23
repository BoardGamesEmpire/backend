import { AuditContextService } from '@bge/actor-context';
import { DatabaseService, InitiatorType, JobStatus, JobType } from '@bge/database';
import type { GameImportJobPayload } from '@bge/game-import';
import { buildBaseFlow, FlowProducerNames, idempotencyKeyFor, ImportJobOrigin } from '@bge/game-import';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { InjectFlowProducer } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { FlowProducer } from 'bullmq';
import * as crypto from 'node:crypto';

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
   * Creates the base Job row and enqueues the base import flow — the base
   * import job plus its single fetch child:
   *
   *   GameImport (base) — persists the base game, then spawns expansion flows
   *   └── GameFetch (base) — fetches base game data, returns GameData
   *
   * Expansions are deliberately NOT enqueued here. The base import processor
   * spawns one expansion flow per id *after* the base GameSource exists, so an
   * expansion can never run before its base (the ordering bug this fixes). No
   * gateway calls happen here — fetches run in the gateway-worker.
   */
  async enqueue(input: StartGameImportInput): Promise<EnqueueResult> {
    const batchId = crypto.randomUUID();
    const initiatorType: InitiatorType = input.userId ? InitiatorType.User : InitiatorType.System;

    const baseJobId = await this.createBaseJobRow(batchId, input, initiatorType);

    // The global GrpcInternalActorInterceptor puts the request's actor in CLS
    // from x-bge-actor, API-key actors included (#650). Prefer it, so the key
    // survives the queue hop into the worker's ActorAwareWorkerHost and onto
    // the expansion flows the base processor spawns. The interceptor refuses a
    // call with no actor, so the fallback below serves only a call made
    // outside a gRPC scope: it rebuilds the actor from userId. input.userId
    // still decides initiatorType and the job rows.
    const meta: JobActorMeta = {
      actor:
        this.auditContext.getActor() ??
        (input.userId ? { kind: 'user', userId: input.userId } : { kind: 'system', reason: 'game-import' }),
      correlationId: input.correlationId,
    };

    const basePayload: GameImportJobPayload = {
      jobId: baseJobId,
      background: input.background,
      batchId,
      correlationId: input.correlationId,
      gatewayId: input.gatewayId,
      externalId: input.externalId,
      initiatorType,
      userId: input.userId,
      expansionExternalIds: [...input.expansionExternalIds],
      locale: input.locale,
      origin: ImportJobOrigin.Requested,
    };

    await this.flowProducer.add(buildBaseFlow(basePayload, meta));

    this.logger.log(
      `Enqueued import batchId=${batchId}: base + ${input.expansionExternalIds.length} deferred expansion(s) for gateway=${input.gatewayId}`,
    );

    // expansionJobIds is intentionally empty: expansion Job rows are created by
    // the base processor once the base persists, and are discovered via
    // GET /games/import/:batchId rather than returned at enqueue time.
    return { batchId, baseJobId, expansionJobIds: [] };
  }

  /**
   * Creates the import batch and the base Job row together, so neither exists
   * without the other. Status starts Pending; the fetch processor
   * transitions it to Running on first attempt. The `expansionExternalIds`
   * snapshot lets the status endpoint render the full requested graph (including
   * expansions not yet spawned) and gives the base processor its spawn list.
   */
  private async createBaseJobRow(
    batchId: string,
    input: StartGameImportInput,
    initiatorType: InitiatorType,
  ): Promise<string> {
    const batch = this.db.importBatch.create({
      data: { id: batchId, correlationId: input.correlationId, userId: input.userId },
      select: { id: true },
    });
    const job = this.db.job.create({
      data: {
        type: JobType.GameImport,
        status: JobStatus.Pending,
        initiatorType,
        userId: input.userId,
        batchId,
        parentJobId: null,
        idempotencyKey: idempotencyKeyFor(batchId, 'base', input.externalId),
        payload: {
          correlationId: input.correlationId,
          gatewayId: input.gatewayId,
          externalId: input.externalId,
          expansionExternalIds: [...input.expansionExternalIds],
          origin: ImportJobOrigin.Requested,
        },
      },
      select: { id: true },
    });

    const [, baseJob] = await this.db.$transaction([batch, job]);

    return baseJob.id;
  }
}

export interface StartGameImportInput {
  /**
   * Whether the import is background traffic, run after the ones a user
   * started. The producer decides: a sync or a re-import sweep sets it, and the
   * flows the import spawns inherit it (#928).
   */
  background?: boolean;

  correlationId: string;
  expansionExternalIds: readonly string[];
  externalId: string;
  gatewayId: string;
  locale?: string;
  userId: string | null;
}

export interface EnqueueResult {
  baseJobId: string;
  batchId: string;
  expansionJobIds: string[];
}
