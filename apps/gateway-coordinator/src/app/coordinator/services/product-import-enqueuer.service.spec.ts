import type { AuditContextService } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { JobStatus, JobType, Prisma } from '@bge/database';
import { ImportDispatcherService, importJobKey, JobNames, productImportJobKey } from '@bge/game-import';
import { extractJobMeta } from '@bge/queue-actor-context';
import { Logger } from '@nestjs/common';
import type { FlowJob, FlowProducer, Queue } from 'bullmq';
import { ImportBatchStarterService } from './import-batch-starter.service';
import type { StartProductImportInput } from './product-import-enqueuer.service';
import { ProductImportEnqueuerService } from './product-import-enqueuer.service';

describe('ProductImportEnqueuerService (#1576)', () => {
  let service: ProductImportEnqueuerService;
  let addBulk: jest.Mock;
  let createJobs: jest.Mock;
  let createBatch: jest.Mock;
  let deleteBatch: jest.Mock;
  let deleteJobs: jest.Mock;
  let findBatch: jest.Mock;
  let markQueued: jest.Mock;

  const starter = { gatewayId: 'bgg', externalId: 'thing:1' };
  const insert = { gatewayId: 'bgg', externalId: 'thing:2' };
  const elsewhere = { gatewayId: 'other', externalId: 'thing:1' };

  const baseInput: StartProductImportInput = {
    correlationId: 'corr-1',
    products: [starter],
    searchLanguage: 'en',
    userId: 'user-7',
  };

  interface CreatedRow {
    batchId: string;
    idempotencyKey: string;
    payload: Record<string, unknown>;
    type: JobType;
  }

  const createdRows = (): CreatedRow[] => createJobs.mock.calls[0][0].data;
  const flows = (): FlowJob[] => addBulk.mock.calls[0][0];

  /** The batch an earlier send of `input` started and queued, as a lookup by its key finds it. */
  const startedBy = async (input: StartProductImportInput) => {
    const first = await service.enqueue(input);
    const jobs = await createJobs.mock.results[0].value;
    jest.clearAllMocks();

    return { first, row: { id: (first as { batchId: string }).batchId, jobs, queuedAt: new Date() } };
  };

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
    findBatch = jest.fn().mockResolvedValue(null);

    const transaction = jest.fn((work: ((tx: unknown) => Promise<unknown>) | Promise<unknown>[]): Promise<unknown> =>
      Array.isArray(work) ? Promise.all(work) : work(db),
    );
    const db = {
      $transaction: transaction,
      importBatch: { create: createBatch, deleteMany: deleteBatch, findFirst: findBatch, updateMany: markQueued },
      job: { createManyAndReturn: createJobs, deleteMany: deleteJobs },
    } as unknown as DatabaseService;
    // The real dispatcher and starter, so each product is followed to the queue.
    const dispatcher = new ImportDispatcherService(db, {} as Queue, { addBulk } as unknown as FlowProducer);
    service = new ProductImportEnqueuerService(
      dispatcher,
      new ImportBatchStarterService(db, { getActor: () => null } as unknown as AuditContextService),
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('starts one batch with a product import job and flow for each product', async () => {
    const result = await service.enqueue({ ...baseInput, products: [starter, insert, elsewhere] });

    expect(createBatch).toHaveBeenCalledTimes(1);
    expect(createdRows().map((row) => row.type)).toEqual([
      JobType.ProductImport,
      JobType.ProductImport,
      JobType.ProductImport,
    ]);
    expect(createdRows()[1].payload).toEqual({
      correlationId: 'corr-1',
      gatewayId: 'bgg',
      externalId: 'thing:2',
      origin: 'Requested',
      position: 1,
    });
    expect(flows().map((flow) => [flow.name, flow.opts?.jobId])).toEqual([
      [JobNames.ProductImport, 'job:bgg:thing:1'],
      [JobNames.ProductImport, 'job:bgg:thing:2'],
      [JobNames.ProductImport, 'job:other:thing:1'],
    ]);
    // In the order asked for, whatever order the database answered in.
    expect(result).toEqual({
      kind: 'queued',
      batchId: createdRows()[0].batchId,
      jobs: [
        { ...starter, jobId: 'job:bgg:thing:1' },
        { ...insert, jobId: 'job:bgg:thing:2' },
        { ...elsewhere, jobId: 'job:other:thing:1' },
      ],
    });
  });

  it('lists a product asked for twice once', async () => {
    const result = await service.enqueue({ ...baseInput, products: [starter, insert, starter] });

    expect(createdRows().map((row) => row.payload['externalId'])).toEqual(['thing:1', 'thing:2']);
    expect((result as { jobs: unknown[] }).jobs).toHaveLength(2);
  });

  it('refuses a request with no products, and writes nothing', async () => {
    await expect(service.enqueue({ ...baseInput, products: [] })).rejects.toThrow('at least one product');

    expect(findBatch).not.toHaveBeenCalled();
    expect(createBatch).not.toHaveBeenCalled();
    expect(addBulk).not.toHaveBeenCalled();
  });

  it('replays the first batch for the same correlation id', async () => {
    const input = { ...baseInput, products: [starter, insert] };
    const { first, row } = await startedBy(input);
    findBatch.mockResolvedValue(row);

    expect(await service.enqueue({ ...input, searchLanguage: 'de' })).toEqual(first);
    expect(createBatch).not.toHaveBeenCalled();
    expect(addBulk).not.toHaveBeenCalled();
  });

  it.each([
    ['another product', [starter, elsewhere]],
    ['a product more', [starter, insert, elsewhere]],
    ['a product fewer', [starter]],
  ])('is refused when it asks for %s', async (_case, products) => {
    const { row } = await startedBy({ ...baseInput, products: [starter, insert] });
    findBatch.mockResolvedValue(row);

    expect(await service.enqueue({ ...baseInput, products })).toEqual({ kind: 'correlation-id-reused' });
    expect(createBatch).not.toHaveBeenCalled();
    expect(addBulk).not.toHaveBeenCalled();
  });

  it('refuses a correlation id a game import used', async () => {
    findBatch.mockResolvedValue({
      id: 'batch-of-games',
      queuedAt: new Date(),
      jobs: [
        {
          id: 'job-1',
          idempotencyKey: importJobKey('batch-of-games', starter.gatewayId, starter.externalId),
          payload: { ...starter, expansionExternalIds: [] },
          status: JobStatus.Pending,
        },
      ],
    });

    expect(await service.enqueue(baseInput)).toEqual({ kind: 'correlation-id-reused' });
    expect(createBatch).not.toHaveBeenCalled();
  });

  // One batch can hold both: the product, and the game an RPG line adds.
  it('gives a product and a game with one external id different keys', async () => {
    await service.enqueue(baseInput);

    const { batchId, idempotencyKey } = createdRows()[0];
    expect(idempotencyKey).toBe(productImportJobKey(batchId, 'bgg', 'thing:1'));
    expect(idempotencyKey).not.toBe(importJobKey(batchId, 'bgg', 'thing:1'));
  });

  it('names a product import as the system actor of a call with no actor and no user', async () => {
    await service.enqueue({ ...baseInput, userId: null });

    const [flow] = flows();
    const expected = { actor: { kind: 'system', reason: 'product-import' }, correlationId: 'corr-1' };
    expect(extractJobMeta(flow.data)).toEqual(expected);
    expect(extractJobMeta(flow.children?.[0]?.data)).toEqual(expected);
  });

  it('deletes the batch when queueing fails', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const redisDown = new Error('redis down');
    addBulk.mockRejectedValue(redisDown);

    await expect(service.enqueue(baseInput)).rejects.toBe(redisDown);

    const { batchId } = createdRows()[0];
    expect(deleteJobs).toHaveBeenCalledWith({ where: { batchId, status: JobStatus.Pending } });
    expect(deleteBatch).toHaveBeenCalledWith({ where: { id: batchId, jobs: { none: {} }, queuedAt: null } });
    expect(markQueued).not.toHaveBeenCalled();
  });

  it('queues nothing for a job already started', async () => {
    const input = { ...baseInput, products: [starter, insert] };
    const { row } = await startedBy(input);
    const jobs = row.jobs.map((job: { id: string }) => ({
      ...job,
      status: job.id === 'job:bgg:thing:1' ? JobStatus.Running : JobStatus.Pending,
    }));
    findBatch.mockResolvedValue({ ...row, jobs, queuedAt: null });

    await service.enqueue(input);

    expect(flows().map((flow) => flow.opts?.jobId)).toEqual(['job:bgg:thing:2']);
  });

  it('marks the batch queued once its jobs are with Redis', async () => {
    const { batchId } = (await service.enqueue(baseInput)) as { batchId: string };

    expect(markQueued).toHaveBeenCalledWith({ where: { id: batchId }, data: { queuedAt: expect.any(Date) } });
    expect(addBulk.mock.invocationCallOrder[0]).toBeLessThan(markQueued.mock.invocationCallOrder[0]);
  });

  it('keys a repeat that is P2002 to the batch the other send made', async () => {
    const { first, row } = await startedBy(baseInput);
    findBatch.mockResolvedValueOnce(null).mockResolvedValueOnce(row);
    createBatch.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
    );

    expect(await service.enqueue(baseInput)).toEqual(first);
    expect(addBulk).not.toHaveBeenCalled();
  });
});
