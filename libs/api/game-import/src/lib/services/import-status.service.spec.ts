import type { DatabaseService } from '@bge/database';
import { Action, JobStatus, JobType, Prisma, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import type { AbilityService } from '@bge/permissions';
import { ScopeComposer } from '@bge/permissions';
import type { MockAbilityService } from '@bge/testing';
import { createMockAbilityService, MOCK_RESOURCE_CONDITION, paginationQuery } from '@bge/testing';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ImportBatchStatus, ImportEntity, ImportJobOrigin } from '../interfaces/import-job.interface';
import { GameImportStatusService } from './import-status.service';

const ME = 'user-7';
const COND = MOCK_RESOURCE_CONDITION;

/** The job types a batch holds (#1576). */
const ANY_IMPORT = { in: [JobType.GameImport, JobType.ProductImport] };

describe('GameImportStatusService', () => {
  let service: GameImportStatusService;
  /**
   * A narrow fake rather than `createMockDatabaseService()`: this suite drives
   * the service directly. `$transaction` runs the callback against the fake,
   * so the batch list's one interactive transaction executes.
   */
  let db: {
    $transaction: jest.Mock;
    importBatch: { count: jest.Mock; findMany: jest.Mock };
    job: { count: jest.Mock; findFirst: jest.Mock; findMany: jest.Mock };
  };
  let ability: MockAbilityService;
  let compose: jest.SpyInstance;

  const startedAt = new Date('2026-07-06T10:00:00Z');
  const completedAt = new Date('2026-07-06T10:00:05Z');

  beforeEach(() => {
    db = {
      importBatch: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
      job: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        count: jest.fn().mockResolvedValue(0),
      },
      // The batch list runs an interactive transaction; the whole-batch check
      // runs the array form.
      $transaction: jest.fn((work: ((tx: unknown) => Promise<unknown>) | Promise<unknown>[]) =>
        Array.isArray(work) ? Promise.all(work) : work(db),
      ),
    };
    ability = createMockAbilityService();
    ability.getActingUserId.mockReturnValue(ME);
    // The REAL composer, over the mocked ability service, so the where clauses
    // asserted below are the merge the reads actually run.
    const scopeComposer = new ScopeComposer(ability as unknown as AbilityService);
    compose = jest.spyOn(scopeComposer, 'compose');
    service = new GameImportStatusService(
      db as unknown as DatabaseService,
      ability as unknown as AbilityService,
      scopeComposer,
    );
  });

  afterEach(() => jest.clearAllMocks());

  /**
   * #515. A batch's jobs are read through the `Job` read ceiling, so an actor
   * whose ceiling admits none of them gets the same 404 as an unknown batch.
   * Any signed-in user may still poll any batch: a session's ceiling admits
   * every import job.
   */
  it("asks the composer for the batch's import jobs", async () => {
    db.job.findMany.mockResolvedValue([]);

    await service.getBatchStatus('batch-1').catch(() => undefined);

    expect(compose).toHaveBeenCalledWith(ResourceType.Job, Action.read, {
      batchId: 'batch-1',
      type: ANY_IMPORT,
    });
  });

  /**
   * #1541. The import progress live topic admits only a reader of the whole
   * batch: a frame goes to every subscriber, so it can't leave out the jobs one
   * of them may not read, as the status route does.
   */
  describe('isWholeBatchReadable', () => {
    const BASE = { id: 'job-base', initiatorType: 'User', userId: ME };

    /** One count of the batch's jobs, one of those the actor may read, and the requested jobs. */
    const arrangeSnapshot = (total: number, readable: number, requested: (typeof BASE)[] = [BASE]): void => {
      db.job.count.mockResolvedValueOnce(total).mockResolvedValueOnce(readable);
      db.job.findMany.mockResolvedValueOnce(requested);
    };

    it('counts the readable jobs through the same composed where as the status route', async () => {
      db.job.findMany.mockResolvedValueOnce([]);
      await service.getBatchStatus('batch-1').catch(() => undefined);
      const statusCall = compose.mock.calls[0];
      compose.mockClear();
      arrangeSnapshot(2, 2);

      await service.isWholeBatchReadable('batch-1');

      expect(compose.mock.calls[0]).toEqual(statusCall);
      expect(db.job.count).toHaveBeenNthCalledWith(1, { where: { batchId: 'batch-1', type: ANY_IMPORT } });
      expect(db.job.count).toHaveBeenNthCalledWith(2, {
        where: { batchId: 'batch-1', type: ANY_IMPORT, AND: [COND] },
      });
    });

    it('reads the counts and the requested jobs in one repeatable-read snapshot, so a new job cannot skew them', async () => {
      arrangeSnapshot(2, 2);

      await service.isWholeBatchReadable('batch-1');

      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Array), {
        isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
      });
    });

    it('is true when every job is readable and so is the expansion the batch could gain next', async () => {
      arrangeSnapshot(2, 2);

      await expect(service.isWholeBatchReadable('batch-1')).resolves.toBe(true);
      expect(ability.currentActorCan).toHaveBeenCalledWith(Action.read, ResourceType.Job, {
        id: '',
        type: JobType.GameImport,
        status: JobStatus.Pending,
        initiatorType: BASE.initiatorType,
        userId: ME,
        batchId: 'batch-1',
        parentJobId: BASE.id,
      });
    });

    it('is false for an unknown batch, without asking about a job it could gain', async () => {
      arrangeSnapshot(0, 0, []);

      await expect(service.isWholeBatchReadable('nope')).resolves.toBe(false);
      expect(ability.currentActorCan).not.toHaveBeenCalled();
    });

    it('is false when the actor may read some of the batch but not all of it, as a job-pinned denial leaves it', async () => {
      arrangeSnapshot(3, 2);

      await expect(service.isWholeBatchReadable('batch-1')).resolves.toBe(false);
      expect(ability.currentActorCan).not.toHaveBeenCalled();
    });

    it('is false when the actor may read every job now but not one the batch gains, as a job-pinned allow leaves it', async () => {
      arrangeSnapshot(1, 1);
      ability.currentActorCan.mockReturnValueOnce(false);

      await expect(service.isWholeBatchReadable('batch-1')).resolves.toBe(false);
    });

    it('is false when one requested game could spawn an expansion the actor may not read (#122)', async () => {
      arrangeSnapshot(2, 2, [BASE, { ...BASE, id: 'job-second' }]);
      ability.currentActorCan.mockImplementation(
        (_action: unknown, _type: unknown, job: { parentJobId: string }) => job.parentJobId === BASE.id,
      );

      await expect(service.isWholeBatchReadable('batch-1')).resolves.toBe(false);
    });
  });

  it('throws NotFound for an unknown batchId', async () => {
    db.job.findMany.mockResolvedValue([]);

    await expect(service.getBatchStatus('nope')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps Job rows to per-job DTOs with a derived batch rollup', async () => {
    const platformGames = [{ platformId: 'plat-1', platformGameId: 'pg-1' }];
    db.job.findMany.mockResolvedValue([
      {
        id: 'base-job',
        status: JobStatus.Completed,
        parentJobId: null,
        gameId: 'game-1',
        result: { gameId: 'game-1', gameTitle: 'Catan', thumbnail: 'http://x/y.png', platformGames },
        importBatch: { correlationId: 'corr-1' },
        payload: { externalId: 'ext-1', expansionExternalIds: ['ext-2'], gatewayId: 'bgg', origin: 'Requested' },
        startedAt,
        completedAt,
      },
      {
        id: 'exp-job',
        status: JobStatus.Running,
        parentJobId: 'base-job',
        gameId: null,
        result: null,
        importBatch: { correlationId: 'corr-1' },
        payload: { externalId: 'ext-2', gatewayId: 'bgg', origin: 'ChosenExpansion' },
        startedAt,
        completedAt: null,
      },
    ]);

    const response = await service.getBatchStatus('batch-1');

    expect(db.job.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { batchId: 'batch-1', type: ANY_IMPORT, AND: [COND] },
        // Expansion rows are created after their base, but createdAt does not
        // order them among themselves, so base-first ordering comes from
        // parentJobId nulls-first and id breaks the rest.
        orderBy: [{ parentJobId: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      }),
    );
    expect(response).toEqual({
      batchId: 'batch-1',
      correlationId: 'corr-1',
      status: ImportBatchStatus.Running,
      jobs: [
        {
          jobId: 'base-job',
          entity: ImportEntity.Game,
          status: JobStatus.Completed,
          origin: ImportJobOrigin.Requested,
          parentJobId: null,
          requestedExpansions: ['ext-2'],
          externalId: 'ext-1',
          gatewayId: 'bgg',
          gameId: 'game-1',
          gameTitle: 'Catan',
          thumbnail: 'http://x/y.png',
          platformGames,
          errorCode: undefined,
          error: undefined,
          startedAt,
          completedAt,
        },
        {
          jobId: 'exp-job',
          entity: ImportEntity.Game,
          status: JobStatus.Running,
          origin: ImportJobOrigin.ChosenExpansion,
          parentJobId: 'base-job',
          requestedExpansions: undefined,
          externalId: 'ext-2',
          gatewayId: 'bgg',
          gameId: undefined,
          gameTitle: undefined,
          thumbnail: undefined,
          platformGames: undefined,
          errorCode: undefined,
          error: undefined,
          startedAt,
          completedAt: null,
        },
      ],
    });
  });

  it('tells apart one external id at two DataGateways (#122)', async () => {
    const job = { status: JobStatus.Pending, parentJobId: null, gameId: null, result: null };
    db.job.findMany.mockResolvedValue([
      { ...job, id: 'job-1', payload: { externalId: '13', gatewayId: 'bgg', origin: 'Requested' } },
      { ...job, id: 'job-2', payload: { externalId: '13', gatewayId: 'igdb', origin: 'Requested' } },
    ]);

    const { jobs } = await service.getBatchStatus('batch-1');

    expect(jobs.map(({ externalId, gatewayId }) => [gatewayId, externalId])).toEqual([
      ['bgg', '13'],
      ['igdb', '13'],
    ]);
  });

  it('surfaces the sanitized failure classification, never a raw Job.error column value', async () => {
    db.job.findMany.mockResolvedValue([
      {
        id: 'base-job',
        status: JobStatus.Failed,
        parentJobId: null,
        gameId: null,
        result: { errorCode: 'GATEWAY_ERROR', error: 'Fetching from the DataGateway failed.' },
        payload: { correlationId: 'corr-1', externalId: 'ext-1' },
        startedAt,
        completedAt: null,
      },
    ]);

    const response = await service.getBatchStatus('batch-1');

    expect(response.status).toBe(ImportBatchStatus.Failed);
    expect(response.jobs[0]).toEqual(
      expect.objectContaining({
        status: JobStatus.Failed,
        errorCode: 'GATEWAY_ERROR',
        // Read-back translates from the machine-readable errorCode (not the
        // English string persisted by the worker); I18nResponseInterceptor
        // renders this marker to a locale-specific string pre-serialization.
        error: t('errors.game_import.failure.gateway_error'),
      }),
    );
  });

  describe('a product job (#1576)', () => {
    const productJob = {
      id: 'product-job',
      type: JobType.ProductImport,
      status: JobStatus.Completed,
      parentJobId: null,
      gameId: null,
      productId: 'product-1',
      result: { productId: 'product-1', productTitle: 'Player Handbook', thumbnail: null },
      importBatch: { correlationId: 'corr-1' },
      payload: { externalId: 'thing:1', gatewayId: 'bgg', origin: 'Requested' },
    };
    const addedGame = {
      id: 'game-job',
      type: JobType.GameImport,
      status: JobStatus.Pending,
      parentJobId: 'product-job',
      gameId: null,
      productId: null,
      result: null,
      importBatch: { correlationId: 'corr-1' },
      payload: { externalId: 'family:1', gatewayId: 'bgg', origin: 'AddedLinkedGame' },
    };

    it("says each job's entity, and names the product where a game job names the game", async () => {
      db.job.findMany.mockResolvedValue([productJob, addedGame]);

      const { jobs } = await service.getBatchStatus('batch-1');

      expect(jobs[0]).toMatchObject({
        entity: ImportEntity.Product,
        productId: 'product-1',
        productTitle: 'Player Handbook',
        thumbnail: null,
      });
      expect(jobs[0]).toMatchObject({ gameId: undefined, gameTitle: undefined, platformGames: undefined });
      expect(jobs[1]).toMatchObject({
        entity: ImportEntity.Game,
        origin: ImportJobOrigin.AddedLinkedGame,
        parentJobId: 'product-job',
        productId: undefined,
        productTitle: undefined,
      });
    });

    it('lists a batch holding only product jobs', async () => {
      db.importBatch.findMany.mockResolvedValue([{ id: 'batch-1', correlationId: 'corr-1' }]);
      db.importBatch.count.mockResolvedValue(1);
      db.job.findMany.mockResolvedValue([{ ...productJob, batchId: 'batch-1' }]);

      const { rows } = await service.listBatchesForUser(paginationQuery());

      expect(rows).toEqual([
        expect.objectContaining({
          batchId: 'batch-1',
          jobs: [expect.objectContaining({ entity: ImportEntity.Product })],
        }),
      ]);
      expect(compose).toHaveBeenCalledWith(ResourceType.Job, Action.read, { type: ANY_IMPORT });
    });
  });

  /**
   * #411, #515. The page is a page of `ImportBatch` rows, and `total` counts
   * them, both through one `where` that asks for a batch with at least one job
   * the `Job` ceiling admits.
   */
  describe('listBatchesForUser', () => {
    const READABLE_BATCHES = { userId: ME, jobs: { some: { type: ANY_IMPORT, AND: [COND] } } };

    const row = (over: Partial<Record<string, unknown>>) => ({
      id: 'job-x',
      batchId: 'batch-1',
      status: JobStatus.Completed,
      parentJobId: null,
      gameId: 'game-1',
      result: null,
      payload: { externalId: 'ext-1' },
      startedAt,
      completedAt,
      ...over,
    });

    const stubPage = (batchIds: string[], jobs: unknown[]) => {
      db.importBatch.findMany.mockResolvedValue(batchIds.map((id) => ({ id, correlationId: `corr-of-${id}` })));
      db.job.findMany.mockResolvedValue(jobs);
    };

    it("pages the acting user's batches with a readable job, newest first", async () => {
      await service.listBatchesForUser(paginationQuery({ page: 2, limit: 5 }));

      expect(compose).toHaveBeenCalledWith(ResourceType.Job, Action.read, { type: ANY_IMPORT });
      expect(db.importBatch.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: READABLE_BATCHES,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: 5,
          take: 5,
        }),
      );
    });

    // `total` is what the envelope pages towards, so it must count exactly the
    // set the page is cut from: a count over a wider `where` advertises pages
    // that come back empty.
    it('counts the same readable batches it pages, and reports that as total', async () => {
      stubPage(['batch-1'], [row({ id: 'job-1' })]);
      db.importBatch.count.mockResolvedValue(9);

      const response = await service.listBatchesForUser(paginationQuery({ limit: 5 }));

      expect(db.importBatch.count).toHaveBeenCalledWith({ where: READABLE_BATCHES });
      expect(response.total).toBe(9);
    });

    it('returns an empty page, and fetches no jobs, when the user has no import batches', async () => {
      await expect(service.listBatchesForUser(paginationQuery())).resolves.toEqual({ rows: [], total: 0 });
      expect(db.job.findMany).not.toHaveBeenCalled();
    });

    // The ceiling clips each batch's jobs too, not only which batches appear:
    // a key scoped to one job lists that batch with that job alone.
    it("fetches the page's jobs through the composed ceiling", async () => {
      stubPage(['batch-2', 'batch-1'], [row({ id: 'job-1' }), row({ id: 'job-2', batchId: 'batch-2' })]);

      await service.listBatchesForUser(paginationQuery());

      expect(db.job.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { batchId: { in: ['batch-2', 'batch-1'] }, type: ANY_IMPORT, AND: [COND] },
          orderBy: [{ parentJobId: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
        }),
      );
    });

    it('returns the batches in page order with derived rollups', async () => {
      stubPage(
        ['batch-2', 'batch-1'],
        [
          row({ id: 'job-1', batchId: 'batch-1' }),
          row({ id: 'job-2', batchId: 'batch-2', status: JobStatus.Running, gameId: null, completedAt: null }),
        ],
      );

      const response = await service.listBatchesForUser(paginationQuery());

      expect(response.rows.map((batch) => batch.batchId)).toEqual(['batch-2', 'batch-1']);
      expect(response.rows[0].status).toBe(ImportBatchStatus.Running);
      expect(response.rows[1].status).toBe(ImportBatchStatus.Completed);
      expect(response.rows[1].jobs[0]).toEqual(expect.objectContaining({ jobId: 'job-1', externalId: 'ext-1' }));
    });

    // A key scoped to one expansion reads none of the requested games, whose
    // payload the correlation id used to be read from.
    it("answers each batch's own correlation id, even when only an expansion is readable", async () => {
      stubPage(['batch-1'], [row({ id: 'expansion', parentJobId: 'unreadable' })]);

      const response = await service.listBatchesForUser(paginationQuery());

      expect(response.rows[0].correlationId).toBe('corr-of-batch-1');
    });

    // PROVISIONAL (#395). "My imports" has no meaning for an actor with no user
    // behind it, and the refusal must not soften into an empty page.
    it('refuses an actor kind with no user behind it, with a message about reading', async () => {
      ability.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException(t('errors.actor_context.not_user_attributable.plugin'));
      });

      const rejection: unknown = await service.listBatchesForUser(paginationQuery()).catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(ForbiddenException);
      expect((rejection as ForbiddenException).getResponse()).toEqual(t('common.forbidden.access'));
      expect(db.importBatch.findMany).not.toHaveBeenCalled();
    });

    /**
     * The third statement depends on the first — job rows are fetched by the
     * batches the page resolved — so they have to share a snapshot. Under
     * separate ones a job deleted in between yields a batch with no jobs, and a
     * `total` describing a different set of batches than the rows.
     */
    it('runs the page, the count and the job fetch in one REPEATABLE READ transaction', async () => {
      stubPage(['batch-1'], [row({ id: 'job-1' })]);

      await service.listBatchesForUser(paginationQuery());

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(db.importBatch.findMany).toHaveBeenCalledTimes(1);
      expect(db.importBatch.count).toHaveBeenCalledTimes(1);
      expect(db.job.findMany).toHaveBeenCalledTimes(1);
      const options = db.$transaction.mock.calls[0][1] as { isolationLevel?: unknown };
      expect(options).toMatchObject({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    });

    // The count is taken even on an empty page, so a client that paged past the
    // end still learns how many batches there are to page back to.
    it('reports the total on a page that came back empty', async () => {
      db.importBatch.count.mockResolvedValue(4);

      await expect(service.listBatchesForUser(paginationQuery({ page: 99 }))).resolves.toEqual({
        rows: [],
        total: 4,
      });
    });
  });
});
