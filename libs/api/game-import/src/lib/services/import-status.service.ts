import { Action, DatabaseService, JobStatus, JobType, Prisma, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { AbilityService, resolveScopeSubjectId, ScopeComposer } from '@bge/permissions';
import type { PaginatedRows, PaginationQueryDto } from '@bge/shared';
import { Injectable, NotFoundException } from '@nestjs/common';
import { IMPORT_JOB_TYPES } from '../constants/import-job-types';
import type { ImportBatchStatusResponseDto, ImportJobStatusDto } from '../dto/import-status.dto';
import type {
  ImportJobOrigin,
  PersistedJobFailure,
  PersistedJobResult,
  PersistedProductJobResult,
} from '../interfaces/import-job.interface';
import { ImportEntity } from '../interfaces/import-job.interface';
import { deriveBatchStatus } from '../utils/batch-status';
import { importErrorMarker } from '../utils/sanitize-import-error';

/**
 * Deliberately omits Job.error: that column holds the raw failure text
 * (gRPC transport detail, Prisma error text, internal hostnames) written for
 * operator debugging only. GET /games/import/:batchId is not owner-scoped,
 * so it must serve only the sanitized {errorCode, error} the processors
 * persist into `result` on failure — never selecting the raw column makes
 * that a structural guarantee rather than a per-call discipline.
 */
const JOB_SELECT = {
  id: true,
  type: true,
  batchId: true,
  status: true,
  parentJobId: true,
  gameId: true,
  productId: true,
  result: true,
  payload: true,
  startedAt: true,
  completedAt: true,
} satisfies Prisma.JobSelect;

type JobRow = Prisma.JobGetPayload<{ select: typeof JOB_SELECT }>;

/** A batch's jobs: games and products (#1576). */
const ANY_IMPORT = { in: [...IMPORT_JOB_TYPES] } satisfies Prisma.EnumJobTypeFilter<'Job'>;

/**
 * Requested games and products first (parentJobId null), then the games their jobs added.
 * Rows of one insert share a createdAt, so it does not order them among
 * themselves; id breaks ties deterministically.
 */
const BATCH_JOB_ORDER = [
  { parentJobId: { sort: 'asc', nulls: 'first' } },
  { id: 'asc' },
] satisfies Prisma.JobOrderByWithRelationInput[];

/**
 * Read side of the async import flow: resolves batchIds (returned by
 * POST /games/import) to the per-job states persisted on the Job rows,
 * plus a derived batch rollup. Runs in the API process against Postgres
 * only — the polling hot path touches neither Redis nor the coordinator,
 * and queries are covered by the ImportBatch.[userId, createdAt, id] and
 * Job.batchId indexes.
 */
@Injectable()
export class GameImportStatusService {
  constructor(
    private readonly db: DatabaseService,
    private readonly abilityService: AbilityService,
    private readonly scopeComposer: ScopeComposer,
  ) {}

  /**
   * Every job of one import batch. Not scoped to the acting user: any
   * signed-in user may poll any batch, and a session's `Job` ceiling admits
   * every import job. The ceiling still clips the read (#515), so an actor it
   * admits none of the batch's jobs to gets the same 404 as an unknown batch.
   */
  async getBatchStatus(batchId: string): Promise<ImportBatchStatusResponseDto> {
    const jobs = await this.db.job.findMany({
      where: this.readableBatchJobsWhere(batchId),
      orderBy: BATCH_JOB_ORDER,
      select: { ...JOB_SELECT, importBatch: { select: { correlationId: true } } },
    });

    if (jobs.length === 0) {
      throw new NotFoundException(t('errors.game_import.batch_not_found', { batchId }));
    }

    return this.toBatchDto(batchId, jobs[0].importBatch?.correlationId ?? '', jobs);
  }

  /**
   * Whether the acting actor may read every job of the batch, including any
   * job the batch gains later. The import progress live topic admits only
   * whoever this says yes to (#1541). It reads the ambient ability, which the
   * live namespace primes as the subscriber.
   *
   * This is narrower than `getBatchStatus`, which serves any actor who may
   * read one job of the batch and leaves out the jobs that actor may not read.
   * A live frame can't be clipped that way: it goes to every subscriber of the
   * batch, whichever job it names. So an actor whose ceiling admits only some
   * of the batch's jobs, through a direct permission pinned to one job, is
   * refused the topic and still reads the batch over REST.
   *
   * Two checks, because a pinned permission can narrow the ceiling either way:
   * - Every job the batch has now must be readable. That catches a denial
   *   pinned to one of them. The counts and the requested jobs come from one
   *   snapshot, so a job created between them can't skew the comparison.
   * - A game job that each requested job could spawn next must be
   *   readable: an expansion of a game, or a game a product is linked to
   *   (#1576). It has no id yet, so an allow pinned to an existing job's id
   *   can't admit it. Each is asked about, because a permission pinned to one
   *   parent job says nothing of what the others spawn (#122).
   */
  async isWholeBatchReadable(batchId: string): Promise<boolean> {
    const batchJobs = { batchId, type: ANY_IMPORT } satisfies Prisma.JobWhereInput;
    const [total, readable, requested] = await this.db.$transaction(
      [
        this.db.job.count({ where: batchJobs }),
        this.db.job.count({ where: this.readableBatchJobsWhere(batchId) }),
        this.db.job.findMany({
          where: { ...batchJobs, parentJobId: null },
          select: { id: true, initiatorType: true, userId: true },
        }),
      ],
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );

    if (requested.length === 0 || readable !== total) {
      return false;
    }

    // The game job each requested job would spawn next. Its id is empty, so it
    // matches no rule pinned to a job that exists.
    return requested.every(({ id, initiatorType, userId }) =>
      this.abilityService.currentActorCan(Action.read, ResourceType.Job, {
        id: '',
        type: JobType.GameImport,
        status: JobStatus.Pending,
        initiatorType,
        userId,
        batchId,
        parentJobId: id,
      }),
    );
  }

  /**
   * The acting user's import batches, most recently started first. This is how
   * a client recovers batch/job ids it no longer holds (page refresh,
   * reinstall) — the create-time response is the only other place they appear.
   *
   * A batch is listed when the `Job` ceiling admits at least one of its jobs
   * (#411, #515), which is also when `getBatchStatus` answers for it. For a
   * session that is every batch. For an API key scoped to some jobs, the page
   * lists only those jobs' batches, each with only the jobs the key may read,
   * and `total` counts just those batches. A batch with no jobs left is not
   * listed.
   *
   * `resolveScopeSubjectId` refuses `plugin`, `system` and `external` actors:
   * "my imports" has no meaning without a user, and the refusal must never
   * soften into an empty page. PROVISIONAL — #395.
   */
  async listBatchesForUser(pagination: PaginationQueryDto): Promise<PaginatedRows<ImportBatchStatusResponseDto>> {
    const userId = resolveScopeSubjectId(this.abilityService);
    // The ceiling sits inside a relation filter, where Prisma would drop a
    // deny-all's empty `OR` and so list every batch. The CASL extension on
    // DatabaseService restores it, from anywhere in a top-level `where`.
    const readableBatches = {
      userId,
      jobs: { some: this.scopeComposer.compose(ResourceType.Job, Action.read, { type: ANY_IMPORT }) },
    } satisfies Prisma.ImportBatchWhereInput;

    /**
     * All three statements run in ONE interactive REPEATABLE READ transaction,
     * rather than the array form the other paginated reads use, because the
     * third depends on the first: the job rows are fetched by the batches the
     * page resolved. Under separate snapshots a job deleted between them would
     * yield a batch with no jobs. One snapshot removes the possibility instead
     * of tolerating it, and it is also what makes `total` describe the same set
     * of batches the rows came from.
     */
    return this.db.$transaction(
      async (tx) => {
        const batches = await tx.importBatch.findMany({
          where: readableBatches,
          select: { id: true, correlationId: true },
          // `id` breaks ties, so batches started in the same millisecond hold
          // their place across page boundaries.
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: pagination.skip,
          take: pagination.pageSize,
        });

        const total = await tx.importBatch.count({ where: readableBatches });

        if (batches.length === 0) {
          return { rows: [], total };
        }

        const jobs = await tx.job.findMany({
          where: this.scopeComposer.compose(ResourceType.Job, Action.read, {
            batchId: { in: batches.map((batch) => batch.id) },
            type: ANY_IMPORT,
          }),
          orderBy: BATCH_JOB_ORDER,
          select: JOB_SELECT,
        });

        const jobsByBatch = new Map<string | null, JobRow[]>();
        for (const job of jobs) {
          const bucket = jobsByBatch.get(job.batchId) ?? [];
          bucket.push(job);
          jobsByBatch.set(job.batchId, bucket);
        }

        // `batches` carries the page's order. The ceiling admitted at least one
        // job of each in this same snapshot, and it clips the job fetch the
        // same way, so no lookup comes back empty.
        return {
          rows: batches.map(({ id, correlationId }) => this.toBatchDto(id, correlationId, jobsByBatch.get(id) ?? [])),
          total,
        };
      },
      // Prisma's default 5 s timeout is plenty: for a user with 2,000 batches
      // the three statements took about 2 ms together (#411).
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }

  /**
   * The one access function for a batch's jobs, which `getBatchStatus` and
   * `isWholeBatchReadable` both read through, so the REST route and the live
   * topic read a job through the same ceiling (#1541).
   */
  private readableBatchJobsWhere(batchId: string) {
    return this.scopeComposer.compose(ResourceType.Job, Action.read, { batchId, type: ANY_IMPORT });
  }

  private toBatchDto(batchId: string, correlationId: string, jobs: JobRow[]): ImportBatchStatusResponseDto {
    return {
      batchId,
      correlationId,
      status: deriveBatchStatus(jobs.map((job) => job.status)),
      jobs: jobs.map((job) => this.toJobDto(job)),
    };
  }

  private toJobDto(job: JobRow): ImportJobStatusDto {
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma types a JSON column as JsonValue; this lib's producers write the job's payload in this shape (#1321)
    const payload = (job.payload ?? {}) as {
      expansionExternalIds?: string[];
      externalId?: string;
      gatewayId?: string;
      origin: ImportJobOrigin;
    };
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Prisma types a JSON column as JsonValue; this lib's processors write the job's result in this shape (#1321)
    const result = (job.result ?? undefined) as
      Partial<PersistedJobResult & PersistedProductJobResult & PersistedJobFailure> | undefined;

    return {
      jobId: job.id,
      entity: job.type === JobType.ProductImport ? ImportEntity.Product : ImportEntity.Game,
      status: job.status,
      // Every producer stamps it on the row's payload (#971).
      origin: payload.origin,
      parentJobId: job.parentJobId,
      // Present on the requested game's row (the coordinator snapshots the
      // chosen set on its payload). Lets the graph show expansions not yet
      // spawned — or never spawned, if it failed — as pending/skipped nodes.
      requestedExpansions: payload.expansionExternalIds,
      externalId: payload.externalId ?? '',
      gatewayId: payload.gatewayId ?? '',
      gameId: job.gameId ?? result?.gameId,
      gameTitle: result?.gameTitle,
      thumbnail: result?.thumbnail,
      platformGames: result?.platformGames,
      productId: job.productId ?? result?.productId,
      productTitle: result?.productTitle,
      errorCode: result?.errorCode,
      // Translated from the machine-readable `errorCode`, not the English `error`
      // the worker persisted at failure time, so it renders in the reader's
      // locale. The marker fills the DTO's string field: I18nResponseInterceptor
      // renders it to a string before serialization, so the wire value is a string.
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- an I18nMessage marker the response interceptor renders to a string; the marker type shares nothing with string, so the cast goes through unknown (#1321)
      error: result?.errorCode ? (importErrorMarker(result.errorCode) as unknown as string) : undefined,
      startedAt: job.startedAt,
      completedAt: job.completedAt,
    };
  }
}
