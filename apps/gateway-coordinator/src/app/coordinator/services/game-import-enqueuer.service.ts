import { JobStatus, JobType } from '@bge/database';
import type { FetchPlan, RequestedGame } from '@bge/game-import';
import { ImportDispatcherService, importJobKey, ImportJobOrigin, mergeRequestedGames } from '@bge/game-import';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { Injectable } from '@nestjs/common';
import type { RequestedBatch } from './import-batch-starter.service';
import { ImportBatchStarterService, initiatorTypeOf } from './import-batch-starter.service';

@Injectable()
export class GameImportEnqueuerService {
  constructor(
    private readonly dispatcher: ImportDispatcherService,
    private readonly starter: ImportBatchStarterService,
  ) {}

  /**
   * Starts one import batch for the requested games (#122): a job for each,
   * and its import flow. A DataGateway that can fetch several in one call does
   * (ImportDispatcherService).
   *
   *   GameImport (requested game) — persists the game, then spawns expansion flows
   *   └── GameFetch — fetches the game's data, returns GameData
   *
   * Expansions are deliberately NOT enqueued here. The import processor
   * spawns one expansion flow per id *after* its game's GameSource exists, so
   * an expansion can never run before its base (the ordering bug this fixes).
   * No gateway calls happen here — fetches run in the gateway-worker.
   *
   * A request is keyed by its correlation id and safe to send again
   * (ImportBatchStarterService).
   *
   * Fails for a request with no games, before anything is written. The API
   * refuses one itself, but gRPC reads a list it doesn't know as an empty one,
   * so a caller of another version can send it. Its batch would have no job to
   * finish it, and would hold the correlation id (#122).
   *
   * Each job row's payload holds the `expansionExternalIds` snapshot, which
   * lets the status endpoint render the full requested graph (including
   * expansions not yet spawned) and tells a repeat of the request from another
   * request with the same correlation id. The `position` is the game's place in
   * the request, which nothing else on the row gives: the rows of one insert
   * share a createdAt, and their ids are random.
   */
  async enqueue(input: StartGameImportInput): Promise<EnqueueResult> {
    const games = mergeRequestedGames(input.games);

    if (games.length === 0) {
      throw new Error('An import needs at least one game, and the request names none');
    }

    const { correlationId, userId } = input;

    // Read before any row is written, so a lookup that fails leaves no batch.
    const plan = await this.dispatcher.plan(games.map((game) => game.gatewayId));
    const expansions = games.reduce((sum, game) => sum + game.expansionExternalIds.length, 0);

    const started = await this.starter.start({
      correlationId,
      userId,
      label: 'game import',
      summary: `games=${games.length} deferred expansions=${expansions}`,
      systemReason: 'game-import',
      rows: (batchId) =>
        games.map(({ expansionExternalIds, externalId, gatewayId }, position) => ({
          type: JobType.GameImport,
          idempotencyKey: importJobKey(batchId, gatewayId, externalId),
          payload: {
            correlationId,
            gatewayId,
            externalId,
            expansionExternalIds: [...expansionExternalIds],
            origin: ImportJobOrigin.Requested,
            position,
          },
        })),
      holds: (batch) => holdsExactly(batch, games),
      dispatch: (batch, meta) => this.dispatch(batch, games, plan, input, meta),
    });

    if (started.kind !== 'queued') {
      return started;
    }

    const jobs = games.map(({ externalId, gatewayId }) => ({
      externalId,
      gatewayId,
      jobId: jobOf(started.batch, { externalId, gatewayId }).id,
    }));

    return { batchId: started.batch.id, jobs, kind: 'queued' };
  }

  private async dispatch(
    batch: RequestedBatch,
    games: readonly RequestedGame[],
    plan: FetchPlan,
    input: StartGameImportInput,
    meta: JobActorMeta,
  ): Promise<void> {
    await this.dispatcher.dispatch(
      games.map((game) => {
        const { id, status } = jobOf(batch, game);

        return { ...game, batchId: batch.id, jobId: id, started: status !== JobStatus.Pending };
      }),
      plan,
      {
        background: input.background,
        correlationId: input.correlationId,
        initiatorType: initiatorTypeOf(input.userId),
        searchLanguage: input.searchLanguage,
        userId: input.userId,
      },
      meta,
    );
  }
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
  searchLanguage?: string;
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
