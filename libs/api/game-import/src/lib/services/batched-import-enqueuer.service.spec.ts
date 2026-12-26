import type { Actor, AuditContextService } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { DataGatewayCapability, InitiatorType, JobStatus, JobType } from '@bge/database';
import { extractJobMeta } from '@bge/queue-actor-context';
import type { FlowJob, FlowProducer, Queue } from 'bullmq';
import type { BatchedFetchJobPayload } from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import { importJobKey } from '../utils/idempotency-key';
import type { BatchedImportInput } from './batched-import-enqueuer.service';
import { BatchedImportEnqueuerService } from './batched-import-enqueuer.service';
import { ImportDispatcherService } from './import-dispatcher.service';

interface BulkJob {
  data: BatchedFetchJobPayload;
}

describe('BatchedImportEnqueuerService (#928)', () => {
  let service: BatchedImportEnqueuerService;
  let create: jest.Mock;
  let createBatches: jest.Mock;
  let findMany: jest.Mock;
  let fetchQueue: { addBulk: jest.Mock };
  let flowProducer: { addBulk: jest.Mock };
  let getActor: jest.Mock;

  const input: BatchedImportInput = {
    gatewayId: 'bgg',
    externalIds: ['a', 'b', 'c', 'd', 'e'],
    searchLanguage: 'en',
    userId: 'user-7',
    correlationId: 'corr-1',
    background: false,
  };

  const batchedFetchGateway = {
    id: 'bgg',
    capabilities: [DataGatewayCapability.Fetch, DataGatewayCapability.FetchGames],
    disabledCapabilities: [],
    fetchGamesMaxIds: 2,
  };

  const bulkJobs = (): BulkJob[] => fetchQueue.addBulk.mock.calls.flatMap(([jobs]) => jobs);
  const flows = (): FlowJob[] => flowProducer.addBulk.mock.calls.flatMap(([added]) => added);

  beforeEach(() => {
    let row = 0;
    create = jest.fn().mockImplementation(async () => ({ id: `row-${++row}` }));
    createBatches = jest.fn().mockResolvedValue({ count: 0 });
    findMany = jest.fn().mockResolvedValue([batchedFetchGateway]);
    fetchQueue = { addBulk: jest.fn().mockResolvedValue([]) };
    flowProducer = { addBulk: jest.fn().mockResolvedValue([]) };
    getActor = jest.fn().mockReturnValue(null);

    const db = {
      $transaction: jest.fn((operations: Promise<unknown>[]) => Promise.all(operations)),
      dataGateway: { findMany },
      importBatch: { createMany: createBatches },
      job: { create },
    };

    // The real dispatcher, so a sync's games are followed to the queue.
    const dispatcher = new ImportDispatcherService(
      db as unknown as DatabaseService,
      fetchQueue as unknown as Queue,
      flowProducer as unknown as FlowProducer,
    );
    service = new BatchedImportEnqueuerService(db as unknown as DatabaseService, dispatcher, {
      getActor,
    } as unknown as AuditContextService);
  });

  afterEach(() => jest.clearAllMocks());

  it('imports each distinct external id once', async () => {
    const result = await service.enqueue({ ...input, externalIds: ['a', 'b', 'a', 'c', 'b'] });

    expect(create).toHaveBeenCalledTimes(3);
    expect(result.jobs.map(({ externalId }) => externalId)).toEqual(['a', 'b', 'c']);
  });

  it('does nothing for no external ids', async () => {
    await expect(service.enqueue({ ...input, externalIds: [] })).resolves.toEqual({ jobs: [] });

    expect(create).not.toHaveBeenCalled();
    expect(fetchQueue.addBulk).not.toHaveBeenCalled();
    expect(flowProducer.addBulk).not.toHaveBeenCalled();
  });

  // Rows written first would stay Pending with no job to run them.
  it('writes no row when the DataGateway lookup fails', async () => {
    const dbDown = new Error('connection reset');
    findMany.mockRejectedValue(dbDown);

    await expect(service.enqueue(input)).rejects.toBe(dbDown);

    expect(create).not.toHaveBeenCalled();
  });

  // Each game is its own import batch, as if imported alone, so batch
  // completion, an added base game and the events don't change.
  it('creates one Pending Job row per game, each in its own import batch, as the game the batch asked for', async () => {
    const result = await service.enqueue(input);

    expect(create).toHaveBeenCalledTimes(5);
    const batchIds = create.mock.calls.map(([args]) => args.data.batchId);
    expect(new Set(batchIds).size).toBe(5);
    expect(create.mock.calls[0][0]).toEqual({
      data: {
        type: JobType.GameImport,
        status: JobStatus.Pending,
        initiatorType: InitiatorType.User,
        userId: 'user-7',
        batchId: batchIds[0],
        parentJobId: null,
        idempotencyKey: importJobKey(batchIds[0], 'bgg', 'a'),
        payload: {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          externalId: 'a',
          expansionExternalIds: [],
          origin: ImportJobOrigin.Requested,
        },
      },
      select: { id: true },
    });
    expect(result.jobs[0]).toEqual({ externalId: 'a', batchId: batchIds[0], jobId: 'row-1' });
    expect(result.jobs.map(({ jobId }) => jobId)).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
  });

  // No clientRequestId: the batches of one sync share a correlationId, and a
  // key would refuse the second game (#900).
  it('writes an import batch for each job, before it, with no client request id (#122)', async () => {
    const { jobs } = await service.enqueue(input);

    expect(createBatches).toHaveBeenCalledTimes(1);
    expect(createBatches).toHaveBeenCalledWith({
      data: jobs.map(({ batchId }) => ({ id: batchId, correlationId: 'corr-1', userId: 'user-7' })),
    });
    expect(createBatches.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
  });

  it('marks a job with no user as started by the system', async () => {
    await service.enqueue({ ...input, userId: null });

    expect(create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ initiatorType: InitiatorType.System, userId: null }),
    );
  });

  // How they are grouped is ImportDispatcherService's, and its spec's.
  it('fetches its games together where the DataGateway can, with no expansions', async () => {
    await service.enqueue({ ...input, background: true });

    expect(flowProducer.addBulk).not.toHaveBeenCalled();
    expect(bulkJobs().map(({ data }) => data.games.map(({ externalId }) => externalId))).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e'],
    ]);
    expect(bulkJobs()[0].data).toMatchObject({ background: true, searchLanguage: 'en' });
    expect(bulkJobs()[0].data.games[0]).toEqual({
      batchId: expect.any(String),
      expansionExternalIds: [],
      externalId: 'a',
      jobId: 'row-1',
    });
  });

  it('adds one ordinary flow per game where it cannot', async () => {
    findMany.mockResolvedValue([{ ...batchedFetchGateway, capabilities: [DataGatewayCapability.Fetch] }]);

    await service.enqueue(input);

    expect(fetchQueue.addBulk).not.toHaveBeenCalled();
    expect(flows().map((flow) => flow.opts?.jobId)).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
  });

  describe('the actor the jobs run as', () => {
    it('is the actor of the call, an API key included', async () => {
      const actor: Actor = { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-7' } as Actor;
      getActor.mockReturnValue(actor);

      await service.enqueue(input);

      expect(extractJobMeta(bulkJobs()[0].data)).toEqual({ actor, correlationId: 'corr-1' });
    });

    it('falls back on the user when the call carries no actor', async () => {
      await service.enqueue(input);

      expect(extractJobMeta(bulkJobs()[0].data)).toEqual({
        actor: { kind: 'user', userId: 'user-7' },
        correlationId: 'corr-1',
      });
    });

    it('falls back on the system when there is no user either', async () => {
      await service.enqueue({ ...input, userId: null });

      expect(extractJobMeta(bulkJobs()[0].data)).toEqual({
        actor: { kind: 'system', reason: 'game-import' },
        correlationId: 'corr-1',
      });
    });
  });
});
