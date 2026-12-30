import type { DatabaseService } from '@bge/database';
import { InitiatorType, JobStatus, JobType } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { extractJobMeta } from '@bge/queue-actor-context';
import type { FlowJob, FlowProducer } from 'bullmq';
import { BACKGROUND_JOB_PRIORITY } from '../constants/queue.constants';
import { importJobKey } from '../utils/idempotency-key';
import type { SpawnBaseGameInput, SpawnExpansionsInput, SpawnLinkedGamesInput } from './expansion-spawner.service';
import { ExpansionSpawnerService } from './expansion-spawner.service';

/**
 * What the spawner asks the database and what it enqueues. Which rows it then
 * finds when two games add the same one is Postgres's answer, so
 * `one-job-per-game.spec.ts` in api-e2e asks a real one (#122).
 */
describe('ExpansionSpawnerService', () => {
  let service: ExpansionSpawnerService;
  let createMany: jest.Mock;
  let findMany: jest.Mock;
  let add: jest.Mock;
  let addBulk: jest.Mock;

  const meta: JobActorMeta = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };

  beforeEach(() => {
    createMany = jest.fn().mockResolvedValue({ count: 0 });
    findMany = jest.fn().mockResolvedValue([]);
    add = jest.fn().mockResolvedValue(undefined);
    addBulk = jest.fn().mockResolvedValue(undefined);
    const db = { job: { createMany, findMany } };
    service = new ExpansionSpawnerService(
      db as unknown as DatabaseService,
      { add, addBulk } as unknown as FlowProducer,
    );
  });

  afterEach(() => jest.clearAllMocks());

  const createdRows = (): Record<string, unknown>[] => createMany.mock.calls[0][0].data;

  describe('spawn', () => {
    const input: SpawnExpansionsInput = {
      parentJobId: 'base-job',
      batchId: 'batch-1',
      correlationId: 'corr-1',
      gatewayId: 'bgg',
      expansionExternalIds: ['exp-1', 'exp-2'],
      searchLanguage: 'en',
      initiatorType: InitiatorType.User,
      userId: 'user-7',
    };

    const bothPending = [
      { id: 'exp-job-1', idempotencyKey: importJobKey('batch-1', 'bgg', 'exp-1') },
      { id: 'exp-job-2', idempotencyKey: importJobKey('batch-1', 'bgg', 'exp-2') },
    ];

    it('is a no-op when there are no expansions', async () => {
      await service.spawn({ ...input, expansionExternalIds: [] }, meta);

      expect(createMany).not.toHaveBeenCalled();
      expect(addBulk).not.toHaveBeenCalled();
    });

    it('adds one row per expansion, skipping any the batch has, and a flow for each row it owns', async () => {
      findMany.mockResolvedValue(bothPending);

      await service.spawn(input, meta);

      expect(createMany).toHaveBeenCalledTimes(1);
      expect(createMany.mock.calls[0][0].skipDuplicates).toBe(true);
      expect(createdRows()[0]).toEqual({
        type: JobType.GameImport,
        status: JobStatus.Pending,
        initiatorType: InitiatorType.User,
        userId: 'user-7',
        batchId: 'batch-1',
        parentJobId: 'base-job',
        idempotencyKey: importJobKey('batch-1', 'bgg', 'exp-1'),
        payload: {
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          externalId: 'exp-1',
          origin: 'ChosenExpansion',
        },
      });

      expect(addBulk).toHaveBeenCalledTimes(1);
      const flows = addBulk.mock.calls[0][0] as FlowJob[];
      // jobId pinned to the row id → idempotent re-add on retry.
      expect(flows.map((flow) => flow.opts?.jobId)).toEqual(['exp-job-1', 'exp-job-2']);
      expect(flows.map((flow) => (flow.data as { externalId: string }).externalId)).toEqual(['exp-1', 'exp-2']);
      expect(flows[0].children?.[0]?.name).toBe('expansion.fetch');
    });

    // The rest are another job's to run, already run, or cancelled (#122).
    it('asks only for the Pending rows this job added as chosen expansions', async () => {
      await service.spawn(input, meta);

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            idempotencyKey: { in: [importJobKey('batch-1', 'bgg', 'exp-1'), importJobKey('batch-1', 'bgg', 'exp-2')] },
            parentJobId: 'base-job',
            payload: { path: ['origin'], equals: 'ChosenExpansion' },
            status: JobStatus.Pending,
          },
        }),
      );
    });

    it('adds no flow for an expansion that is not its to run', async () => {
      findMany.mockResolvedValue([bothPending[1]]);

      await service.spawn(input, meta);

      const flows = addBulk.mock.calls[0][0] as FlowJob[];
      expect(flows.map((flow) => flow.opts?.jobId)).toEqual(['exp-job-2']);
    });

    it('does not enqueue at all when no expansion is its to run', async () => {
      await service.spawn(input, meta);

      expect(addBulk).not.toHaveBeenCalled();
    });

    // Two games adding the same expansions in different orders would deadlock.
    it('adds rows in key order, each once, whatever order the expansions were chosen in (#122)', async () => {
      await service.spawn({ ...input, expansionExternalIds: ['b', 'a', 'b'] }, meta);

      expect(createdRows().map((row) => row['idempotencyKey'])).toEqual([
        importJobKey('batch-1', 'bgg', 'a'),
        importJobKey('batch-1', 'bgg', 'b'),
      ]);
    });

    it("marks each chosen expansion's flow as ChosenExpansion (#971)", async () => {
      findMany.mockResolvedValue(bothPending);

      await service.spawn(input, meta);

      for (const flow of addBulk.mock.calls[0][0] as FlowJob[]) {
        expect((flow.data as { origin?: string }).origin).toBe('ChosenExpansion');
        expect((flow.children?.[0]?.data as { origin?: string }).origin).toBe('ChosenExpansion');
      }
    });

    it('carries a background import to every expansion flow, with the background priority on both nodes (#928)', async () => {
      findMany.mockResolvedValue(bothPending);

      await service.spawn({ ...input, background: true }, meta);

      const flows = addBulk.mock.calls[0][0] as FlowJob[];
      expect(flows).toHaveLength(2);
      for (const flow of flows) {
        expect(flow.data).toMatchObject({ background: true });
        expect(flow.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
        expect(flow.children?.[0]?.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
      }
    });

    it('gives a user-started import’s expansion flows no priority (#928)', async () => {
      findMany.mockResolvedValue([bothPending[0]]);

      await service.spawn({ ...input, expansionExternalIds: ['exp-1'] }, meta);

      const [flow] = addBulk.mock.calls[0][0] as FlowJob[];
      expect(flow.opts).not.toHaveProperty('priority');
      expect(flow.children?.[0]?.opts).not.toHaveProperty('priority');
    });
  });

  /**
   * #971: a game whose DataGateway names base games, none of them in the game
   * catalog, adds the first one to its import batch.
   */
  describe('spawnBaseGame', () => {
    const input: SpawnBaseGameInput = {
      parentJobId: 'exp-job-1',
      batchId: 'batch-1',
      correlationId: 'corr-1',
      gatewayId: 'bgg',
      externalId: '13',
      searchLanguage: 'en',
      initiatorType: InitiatorType.User,
      userId: 'user-7',
    };

    beforeEach(() => {
      findMany.mockResolvedValue([{ id: 'base-job-13', idempotencyKey: importJobKey('batch-1', 'bgg', '13') }]);
    });

    it('adds one base game row and flow under the job that needed it', async () => {
      await service.spawnBaseGame(input, meta);

      expect(createdRows()).toEqual([
        {
          type: JobType.GameImport,
          status: JobStatus.Pending,
          initiatorType: InitiatorType.User,
          userId: 'user-7',
          batchId: 'batch-1',
          parentJobId: 'exp-job-1',
          idempotencyKey: importJobKey('batch-1', 'bgg', '13'),
          payload: { correlationId: 'corr-1', gatewayId: 'bgg', externalId: '13', origin: 'AddedBaseGame' },
        },
      ]);

      expect(add).toHaveBeenCalledTimes(1);
      const flow = add.mock.calls[0][0] as FlowJob;
      expect(flow.name).toBe('game.import');
      expect(flow.opts?.jobId).toBe('base-job-13');
      expect(flow.children?.[0]?.name).toBe('game.fetch');
      expect(flow.data).toEqual(
        expect.objectContaining({
          jobId: 'base-job-13',
          externalId: '13',
          origin: 'AddedBaseGame',
          searchLanguage: 'en',
        }),
      );
      expect(flow.data).not.toHaveProperty('expansionExternalIds');
      expect(extractJobMeta(flow.data)).toEqual(meta);
    });

    it('carries a background import to the added base game, with the background priority on both nodes (#928)', async () => {
      await service.spawnBaseGame({ ...input, background: true }, meta);

      const flow = add.mock.calls[0][0] as FlowJob;
      expect(flow.data).toMatchObject({ background: true });
      expect(flow.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
      expect(flow.children?.[0]?.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
    });

    it('starts nothing for a base game the batch already imports', async () => {
      findMany.mockResolvedValue([]);

      await service.spawnBaseGame(input, meta);

      expect(add).not.toHaveBeenCalled();
    });

    it('passes on a failure to add the row', async () => {
      const boom = new Error('connection reset');
      createMany.mockRejectedValueOnce(boom);

      await expect(service.spawnBaseGame(input, meta)).rejects.toBe(boom);
      expect(add).not.toHaveBeenCalled();
    });
  });

  /**
   * #1576: a product adds the games it is linked to, and the game catalog
   * lacks, to its import batch.
   */
  describe('spawnLinkedGames', () => {
    const input: SpawnLinkedGamesInput = {
      parentJobId: 'product-job',
      batchId: 'batch-1',
      correlationId: 'corr-1',
      gatewayId: 'bgg',
      externalIds: ['13', '14'],
      searchLanguage: 'en',
      initiatorType: InitiatorType.User,
      userId: 'user-7',
    };

    const bothPending = [
      { id: 'game-job-13', idempotencyKey: importJobKey('batch-1', 'bgg', '13') },
      { id: 'game-job-14', idempotencyKey: importJobKey('batch-1', 'bgg', '14') },
    ];

    it('adds a row for each game under the product job, and a base flow for each row it owns', async () => {
      findMany.mockResolvedValue(bothPending);

      await service.spawnLinkedGames(input, meta);

      expect(createMany.mock.calls[0][0].skipDuplicates).toBe(true);
      expect(createdRows()).toHaveLength(2);
      expect(createdRows()[0]).toEqual({
        type: JobType.GameImport,
        status: JobStatus.Pending,
        initiatorType: InitiatorType.User,
        userId: 'user-7',
        batchId: 'batch-1',
        parentJobId: 'product-job',
        idempotencyKey: importJobKey('batch-1', 'bgg', '13'),
        payload: { correlationId: 'corr-1', gatewayId: 'bgg', externalId: '13', origin: 'AddedLinkedGame' },
      });

      expect(addBulk).toHaveBeenCalledTimes(1);
      const flows = addBulk.mock.calls[0][0] as FlowJob[];
      expect(flows.map((flow) => [flow.name, flow.children?.[0]?.name, flow.opts?.jobId])).toEqual([
        ['game.import', 'game.fetch', 'game-job-13'],
        ['game.import', 'game.fetch', 'game-job-14'],
      ]);
      expect(flows[0].data).toEqual(
        expect.objectContaining({
          jobId: 'game-job-13',
          externalId: '13',
          origin: 'AddedLinkedGame',
          searchLanguage: 'en',
        }),
      );
      expect(flows[0].data).not.toHaveProperty('expansionExternalIds');
      expect(extractJobMeta(flows[0].data)).toEqual(meta);
    });

    it('asks only for the Pending rows this job added for its links', async () => {
      await service.spawnLinkedGames(input, meta);

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            idempotencyKey: { in: [importJobKey('batch-1', 'bgg', '13'), importJobKey('batch-1', 'bgg', '14')] },
            parentJobId: 'product-job',
            payload: { path: ['origin'], equals: 'AddedLinkedGame' },
            status: JobStatus.Pending,
          },
        }),
      );
    });

    it('carries a background import to each added game, with the background priority on both nodes (#928)', async () => {
      findMany.mockResolvedValue(bothPending);

      await service.spawnLinkedGames({ ...input, background: true }, meta);

      const flows = addBulk.mock.calls[0][0] as FlowJob[];
      expect(flows).toHaveLength(2);
      for (const flow of flows) {
        expect(flow.data).toMatchObject({ background: true });
        expect(flow.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
        expect(flow.children?.[0]?.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
      }
    });

    it('queues nothing when other jobs hold every row', async () => {
      await service.spawnLinkedGames(input, meta);

      expect(createMany).toHaveBeenCalledTimes(1);
      expect(addBulk).not.toHaveBeenCalled();
    });
  });

  describe('importedGames', () => {
    it('answers which of the games the batch has imported already (#122)', async () => {
      findMany.mockResolvedValue([{ idempotencyKey: importJobKey('batch-1', 'bgg', '2') }]);

      const imported = await service.importedGames({ batchId: 'batch-1', externalIds: ['1', '2'], gatewayId: 'bgg' });

      expect(imported).toEqual(['2']);
      expect(findMany.mock.calls[0][0].where).toEqual({
        idempotencyKey: { in: [importJobKey('batch-1', 'bgg', '1'), importJobKey('batch-1', 'bgg', '2')] },
        status: JobStatus.Completed,
      });
    });

    it('asks nothing about no games', async () => {
      await expect(service.importedGames({ batchId: 'batch-1', externalIds: [], gatewayId: 'bgg' })).resolves.toEqual(
        [],
      );
      expect(findMany).not.toHaveBeenCalled();
    });
  });
});
