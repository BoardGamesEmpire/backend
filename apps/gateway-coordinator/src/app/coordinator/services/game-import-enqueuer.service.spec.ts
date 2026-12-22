import type { Actor, AuditContextService } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { BACKGROUND_JOB_PRIORITY } from '@bge/game-import';
import { extractJobMeta } from '@bge/queue-actor-context';
import type { FlowJob, FlowProducer } from 'bullmq';
import type { StartGameImportInput } from './game-import-enqueuer.service';
import { GameImportEnqueuerService } from './game-import-enqueuer.service';

describe('GameImportEnqueuerService', () => {
  let service: GameImportEnqueuerService;
  let add: jest.Mock;
  let create: jest.Mock;
  let createBatch: jest.Mock;
  let getActor: jest.Mock;

  const baseInput: StartGameImportInput = {
    correlationId: 'corr-1',
    gatewayId: 'bgg',
    externalId: 'ext-base',
    expansionExternalIds: ['ext-exp-1', 'ext-exp-2'],
    locale: 'en',
    userId: 'user-7',
  };

  beforeEach(() => {
    add = jest.fn().mockResolvedValue(undefined);
    create = jest.fn().mockResolvedValue({ id: 'job-base' });

    createBatch = jest.fn().mockResolvedValue({ id: 'batch-row' });

    const db = {
      $transaction: jest.fn((operations: Promise<unknown>[]) => Promise.all(operations)),
      importBatch: { create: createBatch },
      job: { create },
    };
    getActor = jest.fn().mockReturnValue(null);
    service = new GameImportEnqueuerService(
      db as unknown as DatabaseService,
      { add } as unknown as FlowProducer,
      { getActor } as unknown as AuditContextService,
    );
  });

  afterEach(() => jest.clearAllMocks());

  it('enqueues a base-only flow (base import + its fetch child) — expansions are deferred to the worker', async () => {
    const result = await service.enqueue(baseInput);

    expect(add).toHaveBeenCalledTimes(1);
    const flow = add.mock.calls[0][0] as FlowJob;
    expect(flow.name).toBe('game.import');
    expect(flow.children).toHaveLength(1); // only the base fetch — no expansion children
    expect(flow.children?.[0]?.name).toBe('game.fetch');
    // The base import node carries the spawn list the worker reads after persist.
    expect((flow.data as { expansionExternalIds?: string[] }).expansionExternalIds).toEqual(['ext-exp-1', 'ext-exp-2']);
    // expansionJobIds is empty: expansion rows are created later, by the base processor.
    expect(result).toEqual({ batchId: expect.any(String), baseJobId: 'job-base', expansionJobIds: [] });
  });

  it('creates only the base Job row, with an idempotency key and the requested-expansions snapshot', async () => {
    await service.enqueue(baseInput);

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({
        parentJobId: null,
        batchId: expect.any(String),
        idempotencyKey: expect.stringMatching(/:ext-base$/),
        payload: expect.objectContaining({
          externalId: 'ext-base',
          expansionExternalIds: ['ext-exp-1', 'ext-exp-2'],
        }),
      }),
    );
  });

  it('writes the import batch before its job, with its user and correlation id (#122)', async () => {
    const { batchId } = await service.enqueue(baseInput);

    expect(createBatch).toHaveBeenCalledWith({
      data: { id: batchId, correlationId: 'corr-1', userId: 'user-7' },
      select: { id: true },
    });
    expect(createBatch.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
    expect(create.mock.calls[0][0].data.batchId).toBe(batchId);
  });

  it("marks the requested game's job row and both flow nodes as Requested (#971)", async () => {
    await service.enqueue(baseInput);

    const flow = add.mock.calls[0][0] as FlowJob;
    expect(create.mock.calls[0][0].data.payload).toEqual(expect.objectContaining({ origin: 'Requested' }));
    expect((flow.data as { origin?: string }).origin).toBe('Requested');
    expect((flow.children?.[0]?.data as { origin?: string }).origin).toBe('Requested');
  });

  it('enqueues a background import at the background priority on both nodes, carrying the flag (#928)', async () => {
    await service.enqueue({ ...baseInput, background: true });

    const flow = add.mock.calls[0][0] as FlowJob;
    expect(flow.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
    expect(flow.children?.[0]?.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
    expect(flow.data).toMatchObject({ background: true });
    expect(flow.children?.[0]?.data).toMatchObject({ background: true });
  });

  it('enqueues a user-started import with no priority (#928)', async () => {
    await service.enqueue(baseInput);

    const flow = add.mock.calls[0][0] as FlowJob;
    expect(flow.opts).not.toHaveProperty('priority');
    expect(flow.children?.[0]?.opts).not.toHaveProperty('priority');
  });

  it('falls back to a user actor from userId when CLS holds none (#650)', async () => {
    await service.enqueue(baseInput);

    const flow = add.mock.calls[0][0] as FlowJob;
    const expected = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };
    expect(extractJobMeta(flow.data)).toEqual(expected); // base import
    expect(extractJobMeta(flow.children?.[0]?.data)).toEqual(expected); // base fetch
  });

  it('stamps both flow nodes with the API-key actor in CLS (#650)', async () => {
    const actor: Actor = { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-7' };
    getActor.mockReturnValue(actor);

    await service.enqueue(baseInput);

    const flow = add.mock.calls[0][0] as FlowJob;
    const expected = { actor, correlationId: 'corr-1' };
    expect(extractJobMeta(flow.data)).toEqual(expected);
    expect(extractJobMeta(flow.children?.[0]?.data)).toEqual(expected);
    expect(create.mock.calls[0][0].data.initiatorType).toBe('User');
  });

  it('falls back to a system actor when no userId is present', async () => {
    await service.enqueue({ ...baseInput, userId: null });

    const flow = add.mock.calls[0][0] as FlowJob;
    expect(extractJobMeta(flow.data)).toEqual({
      actor: { kind: 'system', reason: 'game-import' },
      correlationId: 'corr-1',
    });
  });
});
