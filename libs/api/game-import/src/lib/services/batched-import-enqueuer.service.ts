import { AuditContextService } from '@bge/actor-context';
import { DatabaseService, InitiatorType, JobStatus, JobType } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { Injectable } from '@nestjs/common';
import * as crypto from 'node:crypto';
import type { BatchedFetchGame } from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import { importJobKey } from '../utils/idempotency-key';
import { ImportDispatcherService } from './import-dispatcher.service';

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
  searchLanguage?: string;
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
 * ImportDispatcherService decides whether they are fetched together.
 */
@Injectable()
export class BatchedImportEnqueuerService {
  constructor(
    private readonly db: DatabaseService,
    private readonly dispatcher: ImportDispatcherService,
    private readonly auditContext: AuditContextService,
  ) {}

  async enqueue(input: BatchedImportInput): Promise<BatchedImportResult> {
    const externalIds = [...new Set(input.externalIds)];
    if (externalIds.length === 0) {
      return { jobs: [] };
    }

    const plan = await this.dispatcher.plan([input.gatewayId]);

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

    await this.dispatcher.dispatch(
      games.map((game) => ({ ...game, expansionExternalIds: [], gatewayId: input.gatewayId })),
      plan,
      {
        background: input.background,
        correlationId: input.correlationId,
        initiatorType,
        searchLanguage: input.searchLanguage,
        userId: input.userId,
      },
      meta,
    );

    return { jobs: games };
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
            idempotencyKey: importJobKey(batchIds[index], input.gatewayId, externalId),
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
}
