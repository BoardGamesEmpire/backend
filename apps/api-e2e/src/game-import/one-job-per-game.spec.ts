import type { DatabaseService } from '@bge/database';
import { InitiatorType, JobStatus, JobType } from '@bge/database';
import { ExpansionSpawnerService, importJobKey, ImportJobOrigin, productImportJobKey } from '@bge/game-import';
import type { FlowJob, FlowProducer } from 'bullmq';
import { randomUUID } from 'node:crypto';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * One job per game in an import batch, against Postgres (#122).
 *
 * Two requested games can share an expansion, and their imports add it from
 * two worker jobs at the same moment. Which row wins, and that neither insert
 * fails or deadlocks, is the database's answer and not a mock's, so this runs
 * the worker's own service on the harness database with a queue that only
 * records what it is given.
 */
describe('one job per game in an import batch', () => {
  const GATEWAY = 'gateway-1';
  const meta = { actor: { kind: 'system', reason: 'game-import' }, correlationId: 'corr-1' } as const;

  let db: TestDatabase;
  let started: FlowJob[];
  let spawner: ExpansionSpawnerService;

  beforeAll(() => {
    db = createTestDatabase();
  });

  beforeEach(() => {
    started = [];
    const producer = {
      add: async (flow: FlowJob) => started.push(flow),
      addBulk: async (flows: FlowJob[]) => started.push(...flows),
    };
    spawner = new ExpansionSpawnerService(db.client as unknown as DatabaseService, producer as unknown as FlowProducer);
  });

  afterAll(async () => {
    await db.close();
  });

  /** A batch that asked for these games, each with a job already running. */
  const arrangeBatch = async (...externalIds: string[]) => {
    const { id: batchId } = await db.client.importBatch.create({
      data: { correlationId: randomUUID() },
      select: { id: true },
    });
    const jobIds: string[] = [];
    for (const externalId of externalIds) {
      const { id } = await db.client.job.create({
        data: {
          type: JobType.GameImport,
          status: JobStatus.Running,
          initiatorType: InitiatorType.System,
          batchId,
          idempotencyKey: importJobKey(batchId, GATEWAY, externalId),
          payload: { externalId, gatewayId: GATEWAY, origin: ImportJobOrigin.Requested },
        },
        select: { id: true },
      });
      jobIds.push(id);
    }

    return { batchId, jobIds };
  };

  /** A batch that asked for these products, each with a job already running (#1576). */
  const arrangeProducts = async (...externalIds: string[]) => {
    const { id: batchId } = await db.client.importBatch.create({
      data: { correlationId: randomUUID() },
      select: { id: true },
    });
    const jobIds: string[] = [];
    for (const externalId of externalIds) {
      const { id } = await db.client.job.create({
        data: {
          type: JobType.ProductImport,
          status: JobStatus.Running,
          initiatorType: InitiatorType.System,
          batchId,
          idempotencyKey: productImportJobKey(batchId, GATEWAY, externalId),
          payload: { externalId, gatewayId: GATEWAY, origin: ImportJobOrigin.Requested },
        },
        select: { id: true },
      });
      jobIds.push(id);
    }

    return { batchId, jobIds };
  };

  const shared = (batchId: string, parentJobId: string) => ({
    batchId,
    correlationId: 'corr-1',
    gatewayId: GATEWAY,
    initiatorType: InitiatorType.System,
    parentJobId,
    userId: null,
  });

  const choose = (batchId: string, parentJobId: string, expansionExternalIds: string[]) =>
    spawner.spawn({ ...shared(batchId, parentJobId), expansionExternalIds }, meta);

  const needBase = (batchId: string, parentJobId: string, externalId: string) =>
    spawner.spawnBaseGame({ ...shared(batchId, parentJobId), externalId }, meta);

  const startedGames = () => started.map((flow) => (flow.data as { externalId: string }).externalId).sort();

  it('starts an expansion two requested games share once, when both add it at the same moment', async () => {
    for (let round = 0; round < 20; round += 1) {
      started.length = 0;
      const { batchId, jobIds } = await arrangeBatch('1', '2');

      await Promise.all([choose(batchId, jobIds[0], ['b', 'a', 'c']), choose(batchId, jobIds[1], ['c', 'a', 'b'])]);

      expect(startedGames()).toEqual(['a', 'b', 'c']);
      expect(await db.client.job.count({ where: { batchId } })).toBe(5);
    }
  });

  it('leaves a chosen expansion the batch also asked for to its own job', async () => {
    const { batchId, jobIds } = await arrangeBatch('1', '2');

    await choose(batchId, jobIds[0], ['2', '3']);

    expect(startedGames()).toEqual(['3']);
    expect(await db.client.job.count({ where: { batchId } })).toBe(3);
  });

  it('adds no base game the batch asked for, or another job already added', async () => {
    const { batchId, jobIds } = await arrangeBatch('1', '2');

    await needBase(batchId, jobIds[0], '2');
    expect(startedGames()).toEqual([]);

    await needBase(batchId, jobIds[0], '9');
    await needBase(batchId, jobIds[1], '9');
    expect(startedGames()).toEqual(['9']);
  });

  it('starts nothing twice when a game is both chosen and then needed as a base game', async () => {
    const { batchId, jobIds } = await arrangeBatch('1');

    await choose(batchId, jobIds[0], ['3']);
    await needBase(batchId, jobIds[0], '3');

    expect(started).toHaveLength(1);
    expect(started[0].data).toMatchObject({ externalId: '3', origin: ImportJobOrigin.ChosenExpansion });
  });

  // An RPG line adds its game from every product of the line (#1576).
  it('adds one job for a line two products share, when both add it at the same moment', async () => {
    for (let round = 0; round < 20; round += 1) {
      started.length = 0;
      const { batchId, jobIds } = await arrangeProducts('book-1', 'book-2');

      await Promise.all(
        jobIds.map((parentJobId) =>
          spawner.spawnLinkedGames({ ...shared(batchId, parentJobId), externalIds: ['family:line'] }, meta),
        ),
      );

      expect(startedGames()).toEqual(['family:line']);
      expect(await db.client.job.count({ where: { batchId, type: JobType.GameImport } })).toBe(1);
    }
  });

  // A flow is added under its row's id, so BullMQ drops the second add.
  it('starts its own Pending expansions again on a retry, and no finished one', async () => {
    const { batchId, jobIds } = await arrangeBatch('1');
    await choose(batchId, jobIds[0], ['3', '4']);
    await db.client.job.update({
      where: { idempotencyKey: importJobKey(batchId, GATEWAY, '3') },
      data: { status: JobStatus.Completed },
    });
    const [, fourth] = started;
    started.length = 0;

    await choose(batchId, jobIds[0], ['3', '4']);

    expect(startedGames()).toEqual(['4']);
    expect(started[0].opts?.jobId).toBe(fourth.opts?.jobId);
  });

  /** A batch of requested games, each with the expansions chosen with it. */
  const arrangeChoices = async (games: { chose: string[]; externalId: string; gatewayId: string }[]) => {
    const { id: batchId } = await db.client.importBatch.create({
      data: { correlationId: randomUUID() },
      select: { id: true },
    });
    await db.client.job.createMany({
      data: games.map(({ chose, externalId, gatewayId }) => ({
        type: JobType.GameImport,
        status: JobStatus.Running,
        initiatorType: InitiatorType.System,
        batchId,
        idempotencyKey: importJobKey(batchId, gatewayId, externalId),
        payload: { externalId, expansionExternalIds: chose, gatewayId, origin: ImportJobOrigin.Requested },
      })),
    });

    return batchId;
  };

  it('finds every requested game that chose an expansion, in its own batch and at its own DataGateway', async () => {
    const batchId = await arrangeChoices([
      { externalId: '1', gatewayId: GATEWAY, chose: ['9', '8'] },
      { externalId: '2', gatewayId: GATEWAY, chose: ['9'] },
      { externalId: '3', gatewayId: GATEWAY, chose: ['99'] },
      { externalId: '4', gatewayId: GATEWAY, chose: [] },
      { externalId: '5', gatewayId: 'gateway-2', chose: ['9'] },
    ]);
    await arrangeChoices([{ externalId: '6', gatewayId: GATEWAY, chose: ['9'] }]);

    const chosenBy = await spawner.requestedGamesThatChose({ batchId, externalId: '9', gatewayId: GATEWAY });

    expect(chosenBy.sort()).toEqual(['1', '2']);
    expect(await spawner.requestedGamesThatChose({ batchId, externalId: '1', gatewayId: GATEWAY })).toEqual([]);
  });

  it('imports one external id at two DataGateways as two games', async () => {
    const { batchId, jobIds } = await arrangeBatch('1');

    await choose(batchId, jobIds[0], ['3']);
    await spawner.spawnBaseGame({ ...shared(batchId, jobIds[0]), externalId: '3', gatewayId: 'gateway-2' }, meta);

    expect(startedGames()).toEqual(['3', '3']);
  });
});
