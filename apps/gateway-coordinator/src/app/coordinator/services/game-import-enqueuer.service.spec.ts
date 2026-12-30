import type { Actor, AuditContextService } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { DataGatewayCapability, JobStatus, Prisma } from '@bge/database';
import { BACKGROUND_JOB_PRIORITY, ImportDispatcherService } from '@bge/game-import';
import { extractJobMeta } from '@bge/queue-actor-context';
import { Logger } from '@nestjs/common';
import type { FlowJob, FlowProducer, Queue } from 'bullmq';
import type { EnqueueResult, StartGameImportInput } from './game-import-enqueuer.service';
import { GameImportEnqueuerService } from './game-import-enqueuer.service';
import { ImportBatchStarterService } from './import-batch-starter.service';

describe('GameImportEnqueuerService', () => {
  let service: GameImportEnqueuerService;
  let addBulk: jest.Mock;
  let addFetches: jest.Mock;
  let createJobs: jest.Mock;
  let createBatch: jest.Mock;
  let deleteBatch: jest.Mock;
  let deleteJobs: jest.Mock;
  let findBatch: jest.Mock;
  let findGateways: jest.Mock;
  let getActor: jest.Mock;
  let markQueued: jest.Mock;
  let transaction: jest.Mock;

  const catan = { gatewayId: 'bgg', externalId: 'ext-base', expansionExternalIds: ['ext-exp-1', 'ext-exp-2'] };
  const root = { gatewayId: 'bgg', externalId: 'ext-root', expansionExternalIds: [] };
  const catanElsewhere = { gatewayId: 'igdb', externalId: 'ext-base', expansionExternalIds: [] };

  const baseInput: StartGameImportInput = {
    correlationId: 'corr-1',
    games: [catan],
    searchLanguage: 'en',
    userId: 'user-7',
  };

  interface CreatedRow {
    batchId: string;
    idempotencyKey: string;
    initiatorType: string;
    parentJobId: string | null;
    payload: Record<string, unknown>;
  }

  const createdRows = (): CreatedRow[] => createJobs.mock.calls[0][0].data;
  const flows = (): FlowJob[] => addBulk.mock.calls[0][0];

  /** The batch an earlier send of `input` started and queued, as a lookup by its key finds it. */
  const startedBy = async (input: StartGameImportInput) => {
    const first = await service.enqueue(input);
    const jobs = await createJobs.mock.results[0].value;
    jest.clearAllMocks();

    return { first, row: { id: (first as { batchId: string }).batchId, jobs, queuedAt: new Date() } };
  };

  const uniqueViolation = () =>
    new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

  beforeEach(() => {
    addBulk = jest.fn().mockResolvedValue([]);
    // The database answers in no promised order, so this one answers backwards.
    createJobs = jest.fn(async ({ data }: { data: CreatedRow[] }) =>
      data
        .map(({ idempotencyKey, payload }) => ({
          id: `job:${payload['gatewayId']}:${payload['externalId']}`,
          idempotencyKey,
          payload,
          status: JobStatus.Pending,
        }))
        .reverse(),
    );
    createBatch = jest.fn(async ({ data }: { data: { id: string } }) => ({ id: data.id, queuedAt: null }));
    deleteBatch = jest.fn().mockResolvedValue({ count: 1 });
    deleteJobs = jest.fn().mockResolvedValue({ count: 1 });
    markQueued = jest.fn().mockResolvedValue({ count: 1 });
    addFetches = jest.fn().mockResolvedValue([]);
    findGateways = jest.fn().mockResolvedValue([]);
    findBatch = jest.fn().mockResolvedValue(null);

    // Writing the batch runs the array form, deleting it an interactive transaction.
    transaction = jest.fn((work: ((tx: unknown) => Promise<unknown>) | Promise<unknown>[]): Promise<unknown> =>
      Array.isArray(work) ? Promise.all(work) : work(db),
    );
    const db = {
      $transaction: transaction,
      importBatch: { create: createBatch, deleteMany: deleteBatch, findFirst: findBatch, updateMany: markQueued },
      dataGateway: { findMany: findGateways },
      job: { createManyAndReturn: createJobs, deleteMany: deleteJobs },
    };
    getActor = jest.fn().mockReturnValue(null);
    // The real dispatcher, so each game is followed to the queue. No DataGateway
    // here fetches many games unless a test says so.
    const dispatcher = new ImportDispatcherService(
      db as unknown as DatabaseService,
      { addBulk: addFetches } as unknown as Queue,
      { addBulk } as unknown as FlowProducer,
    );
    service = new GameImportEnqueuerService(
      dispatcher,
      new ImportBatchStarterService(db as unknown as DatabaseService, { getActor } as unknown as AuditContextService),
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('starts one batch with a job and a flow for each requested game (#122)', async () => {
    const result = await service.enqueue({ ...baseInput, games: [catan, root, catanElsewhere] });

    expect(createBatch).toHaveBeenCalledTimes(1);
    expect(new Set(createdRows().map((row) => row.batchId)).size).toBe(1);
    expect(createdRows().map((row) => row.parentJobId)).toEqual([null, null, null]);

    expect(addBulk).toHaveBeenCalledTimes(1);
    expect(flows().map((flow) => flow.opts?.jobId)).toEqual([
      'job:bgg:ext-base',
      'job:bgg:ext-root',
      'job:igdb:ext-base',
    ]);

    // In the order asked for, whatever order the database answered in.
    expect(result).toEqual({
      kind: 'queued',
      batchId: createdRows()[0].batchId,
      jobs: [
        { gatewayId: 'bgg', externalId: 'ext-base', jobId: 'job:bgg:ext-base' },
        { gatewayId: 'bgg', externalId: 'ext-root', jobId: 'job:bgg:ext-root' },
        { gatewayId: 'igdb', externalId: 'ext-base', jobId: 'job:igdb:ext-base' },
      ],
    });
  });

  // Rows of one insert carry nothing else to order them by.
  it("keeps each game's place in the request on its row (#122)", async () => {
    await service.enqueue({ ...baseInput, games: [catan, root, catan] });

    expect(createdRows().map(({ payload }) => [payload['externalId'], payload['position']])).toEqual([
      ['ext-base', 0],
      ['ext-root', 1],
    ]);
  });

  it('fails for a request that names no game, and writes nothing (#122)', async () => {
    await expect(service.enqueue({ ...baseInput, games: [] })).rejects.toThrow('at least one game');

    expect(findBatch).not.toHaveBeenCalled();
    expect(createBatch).not.toHaveBeenCalled();
    expect(addBulk).not.toHaveBeenCalled();
  });

  it("defers each game's expansions to the worker, on its row and its flow", async () => {
    await service.enqueue({ ...baseInput, games: [catan, root] });

    expect(createdRows().map((row) => row.payload['expansionExternalIds'])).toEqual([['ext-exp-1', 'ext-exp-2'], []]);
    expect(flows().map((flow) => (flow.data as { expansionExternalIds?: string[] }).expansionExternalIds)).toEqual([
      ['ext-exp-1', 'ext-exp-2'],
      [],
    ]);
    // Only the game's own fetch: no expansion is a child of its flow.
    expect(flows()[0].children).toEqual([expect.objectContaining({ name: 'game.fetch' })]);
  });

  // The spawner leaves it to the requested game's own job.
  it('keeps a requested game among the expansions another chose', async () => {
    await service.enqueue({ ...baseInput, games: [{ ...catan, expansionExternalIds: ['ext-root'] }, root] });

    expect(createdRows()).toHaveLength(2);
    expect(createdRows()[0].payload['expansionExternalIds']).toEqual(['ext-root']);
  });

  it("writes the batch before its jobs, keyed by the request's correlation id (#900)", async () => {
    await service.enqueue(baseInput);

    expect(createBatch.mock.calls[0][0].data).toEqual({
      id: createdRows()[0].batchId,
      clientRequestId: 'corr-1',
      correlationId: 'corr-1',
      userId: 'user-7',
    });
    expect(createBatch.mock.invocationCallOrder[0]).toBeLessThan(createJobs.mock.invocationCallOrder[0]);
  });

  const fetchesMany = {
    id: 'bgg',
    capabilities: [DataGatewayCapability.FetchGames],
    disabledCapabilities: [],
    fetchGamesMaxIds: 20,
  };

  it('fetches the games of a DataGateway that can in one job, in the one batch (#122)', async () => {
    findGateways.mockResolvedValue([fetchesMany]);

    const result = await service.enqueue({ ...baseInput, games: [catan, root, catanElsewhere] });

    const [fetch] = addFetches.mock.calls[0][0];
    const { batchId } = result as { batchId: string };
    expect(fetch.data.games).toEqual([
      { batchId, expansionExternalIds: ['ext-exp-1', 'ext-exp-2'], externalId: 'ext-base', jobId: 'job:bgg:ext-base' },
      { batchId, expansionExternalIds: [], externalId: 'ext-root', jobId: 'job:bgg:ext-root' },
    ]);
    expect(flows().map((flow) => flow.opts?.jobId)).toEqual(['job:igdb:ext-base']);
  });

  it('writes nothing when it cannot read what the DataGateways offer', async () => {
    const dbDown = new Error('db down');
    findGateways.mockRejectedValue(dbDown);

    await expect(service.enqueue(baseInput)).rejects.toBe(dbDown);

    expect(createBatch).not.toHaveBeenCalled();
  });

  describe('a request sent again (#900)', () => {
    const input = { ...baseInput, games: [catan, root] };

    it('answers the first batch and starts nothing', async () => {
      const { first, row } = await startedBy(input);
      findBatch.mockResolvedValue(row);

      expect(await service.enqueue(input)).toEqual(first);
      expect(createBatch).not.toHaveBeenCalled();
      expect(addBulk).not.toHaveBeenCalled();
    });

    it('is a repeat in another order and search language, and answers in its own order', async () => {
      const { first, row } = await startedBy(input);
      findBatch.mockResolvedValue(row);

      const repeat = await service.enqueue({
        ...input,
        games: [root, { ...catan, expansionExternalIds: ['ext-exp-2', 'ext-exp-1'] }],
        searchLanguage: 'de',
      });

      const { batchId, jobs } = first as Extract<EnqueueResult, { kind: 'queued' }>;
      expect(repeat).toEqual({ kind: 'queued', batchId, jobs: [...jobs].reverse() });
      expect(addBulk).not.toHaveBeenCalled();
    });

    it.each([
      ['another game', [catan, catanElsewhere]],
      ['a game more', [catan, root, catanElsewhere]],
      ['a game fewer', [catan]],
      ['an expansion fewer', [{ ...catan, expansionExternalIds: ['ext-exp-1'] }, root]],
      ['another expansion', [{ ...catan, expansionExternalIds: ['ext-exp-1', 'ext-exp-3'] }, root]],
    ])('is refused when it asks for %s', async (_case, games) => {
      const { row } = await startedBy(input);
      findBatch.mockResolvedValue(row);

      expect(await service.enqueue({ ...input, games })).toEqual({ kind: 'correlation-id-reused' });
      expect(createBatch).not.toHaveBeenCalled();
      expect(addBulk).not.toHaveBeenCalled();
    });

    it('answers the batch of the one that won, when two arrive at the same moment', async () => {
      const { first, row } = await startedBy(input);
      findBatch.mockResolvedValueOnce(null).mockResolvedValueOnce(row);
      createBatch.mockRejectedValueOnce(uniqueViolation());

      expect(await service.enqueue(input)).toEqual(first);
      expect(addBulk).not.toHaveBeenCalled();
    });

    it.each([
      ['no user', { ...input, userId: null }],
      ['a blank correlation id', { ...input, correlationId: ' ' }],
    ])('has no key with %s, so each send starts a batch', async (_case, keyless) => {
      await service.enqueue(keyless);
      await service.enqueue(keyless);

      expect(findBatch).not.toHaveBeenCalled();
      expect(createBatch).toHaveBeenCalledTimes(2);
      expect(createBatch.mock.calls[0][0].data.clientRequestId).toBeUndefined();
    });
  });

  it('marks the batch queued once its jobs are with Redis (#900)', async () => {
    const { batchId } = (await service.enqueue(baseInput)) as { batchId: string };

    expect(markQueued).toHaveBeenCalledWith({ where: { id: batchId }, data: { queuedAt: expect.any(Date) } });
    expect(addBulk.mock.invocationCallOrder[0]).toBeLessThan(markQueued.mock.invocationCallOrder[0]);
  });

  // Its first send stopped between writing the batch and queueing it, or is
  // still queueing it. Either way nothing says its jobs will run.
  describe('a request sent again before its batch is known to be queued (#900)', () => {
    const input = { ...baseInput, games: [catan, root] };

    const unqueued = async () => {
      const { first, row } = await startedBy(input);
      findBatch.mockResolvedValue({ ...row, queuedAt: null });

      return { first, row };
    };

    it('queues the first batch, under the ids its jobs have, and answers it', async () => {
      const { first } = await unqueued();

      expect(await service.enqueue(input)).toEqual(first);

      expect(createBatch).not.toHaveBeenCalled();
      expect(flows().map((flow) => flow.opts?.jobId)).toEqual(['job:bgg:ext-base', 'job:bgg:ext-root']);
      expect(markQueued).toHaveBeenCalledTimes(1);
    });

    it('leaves out a game whose job has started', async () => {
      const { row } = await startedBy(input);
      const jobs = row.jobs.map((job: { id: string }) => ({
        ...job,
        status: job.id === 'job:bgg:ext-base' ? JobStatus.Running : JobStatus.Pending,
      }));
      findBatch.mockResolvedValue({ ...row, jobs, queuedAt: null });

      await service.enqueue(input);

      expect(flows().map((flow) => flow.opts?.jobId)).toEqual(['job:bgg:ext-root']);
    });

    // The send that made the batch may still queue it.
    it('fails without deleting the batch when it cannot queue it either', async () => {
      await unqueued();
      const redisDown = new Error('redis down');
      addBulk.mockRejectedValue(redisDown);

      await expect(service.enqueue(input)).rejects.toBe(redisDown);

      expect(deleteBatch).not.toHaveBeenCalled();
    });

    it('fails when the first send deleted the batch meanwhile, so nobody follows a batch that is gone', async () => {
      const { first } = await unqueued();
      markQueued.mockResolvedValue({ count: 0 });

      await expect(service.enqueue(input)).rejects.toThrow((first as { batchId: string }).batchId);
    });

    it('is still refused for different games', async () => {
      await unqueued();

      expect(await service.enqueue({ ...input, games: [catan] })).toEqual({ kind: 'correlation-id-reused' });
      expect(addBulk).not.toHaveBeenCalled();
    });
  });

  describe('when queueing fails (#900)', () => {
    const redisDown = new Error('redis down');

    // The two kinds of job go to Redis in two calls, so the other may be queued.
    it.each([
      ['ordinary flows', () => addBulk],
      ['batched fetches', () => addFetches],
    ])('of the %s, deletes the batch and passes the error on', async (_kind, failing) => {
      findGateways.mockResolvedValue([fetchesMany]);
      failing().mockRejectedValue(redisDown);

      await expect(service.enqueue({ ...baseInput, games: [catan, root, catanElsewhere] })).rejects.toBe(redisDown);

      const { batchId } = createdRows()[0];
      expect(deleteJobs).toHaveBeenCalledWith({ where: { batchId, status: JobStatus.Pending } });
      expect(deleteBatch).toHaveBeenCalledWith({ where: { id: batchId, jobs: { none: {} }, queuedAt: null } });
      expect(deleteJobs.mock.invocationCallOrder[0]).toBeLessThan(deleteBatch.mock.invocationCallOrder[0]);
      expect(markQueued).not.toHaveBeenCalled();
    });

    // BullMQ answers so once its producer is closing, without queueing anything.
    it('deletes the batch when the queue takes nothing because the coordinator is stopping', async () => {
      addBulk.mockResolvedValue(undefined);

      await expect(service.enqueue(baseInput)).rejects.toThrow('the server is stopping');

      expect(markQueued).not.toHaveBeenCalled();
      expect(deleteBatch).toHaveBeenCalledTimes(1);
    });

    it('keeps a batch that is in use, says so, and still passes the error on', async () => {
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      addBulk.mockRejectedValue(redisDown);
      deleteBatch.mockResolvedValue({ count: 0 });

      await expect(service.enqueue(baseInput)).rejects.toBe(redisDown);

      const { batchId } = createdRows()[0];
      expect(warned.mock.calls[0][0]).toContain(batchId);
      expect(logged).not.toHaveBeenCalled();
      // The delete's own transaction fails, which puts back the Pending jobs it
      // had deleted, so a repeat still finds every game of the batch.
      await expect(transaction.mock.results.at(-1)?.value).rejects.toThrow(batchId);
    });

    it('logs a delete that fails too, and still passes on the first error', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      addBulk.mockRejectedValue(redisDown);
      deleteBatch.mockRejectedValue(new Error('db down'));

      await expect(service.enqueue(baseInput)).rejects.toBe(redisDown);

      expect(logged.mock.calls[0][0]).toContain(createdRows()[0].batchId);
      expect(logged.mock.calls[0][0]).toContain('db down');
    });
  });

  it("marks the requested game's job row and both flow nodes as Requested (#971)", async () => {
    await service.enqueue(baseInput);

    const [flow] = flows();
    expect(createdRows()[0].payload).toEqual(expect.objectContaining({ origin: 'Requested' }));
    expect((flow.data as { origin?: string }).origin).toBe('Requested');
    expect((flow.children?.[0]?.data as { origin?: string }).origin).toBe('Requested');
  });

  it('enqueues a background import at the background priority on both nodes, carrying the flag (#928)', async () => {
    await service.enqueue({ ...baseInput, background: true });

    const [flow] = flows();
    expect(flow.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
    expect(flow.children?.[0]?.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
    expect(flow.data).toMatchObject({ background: true });
    expect(flow.children?.[0]?.data).toMatchObject({ background: true });
  });

  it('enqueues a user-started import with no priority (#928)', async () => {
    await service.enqueue(baseInput);

    const [flow] = flows();
    expect(flow.opts).not.toHaveProperty('priority');
    expect(flow.children?.[0]?.opts).not.toHaveProperty('priority');
  });

  it('falls back to a user actor from userId when CLS holds none (#650)', async () => {
    await service.enqueue(baseInput);

    const [flow] = flows();
    const expected = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };
    expect(extractJobMeta(flow.data)).toEqual(expected); // base import
    expect(extractJobMeta(flow.children?.[0]?.data)).toEqual(expected); // base fetch
  });

  it('stamps both flow nodes with the API-key actor in CLS (#650)', async () => {
    const actor: Actor = { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-7' };
    getActor.mockReturnValue(actor);

    await service.enqueue(baseInput);

    const [flow] = flows();
    const expected = { actor, correlationId: 'corr-1' };
    expect(extractJobMeta(flow.data)).toEqual(expected);
    expect(extractJobMeta(flow.children?.[0]?.data)).toEqual(expected);
    expect(createdRows()[0].initiatorType).toBe('User');
  });

  it('falls back to a system actor when no userId is present', async () => {
    await service.enqueue({ ...baseInput, userId: null });

    const [flow] = flows();
    expect(extractJobMeta(flow.data)).toEqual({
      actor: { kind: 'system', reason: 'game-import' },
      correlationId: 'corr-1',
    });
  });
});
