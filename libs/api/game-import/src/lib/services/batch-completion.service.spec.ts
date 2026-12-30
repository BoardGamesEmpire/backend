import { MutationEvent } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { JobStatus, JobType } from '@bge/database';
import { WebhookEventType } from '@bge/webhooks';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { ImportEvents } from '../constants/queue.constants';
import { ImportBatchStatus } from '../interfaces/import-job.interface';
import { ImportBatchCompletionService } from './batch-completion.service';

describe('ImportBatchCompletionService', () => {
  let service: ImportBatchCompletionService;
  let db: { job: { count: jest.Mock; findMany: jest.Mock } };
  let events: { emit: jest.Mock };

  const baseRow = (status: JobStatus) => ({
    id: 'base-job',
    payload: {},
    status,
    parentJobId: null,
    userId: 'user-7',
    importBatch: { correlationId: 'corr-1' },
  });
  const expansionRow = (status: JobStatus, id = 'exp-job') => ({
    id,
    payload: {},
    status,
    parentJobId: 'base-job',
    userId: 'user-7',
    importBatch: { correlationId: 'corr-1' },
  });

  beforeEach(() => {
    db = { job: { findMany: jest.fn(), count: jest.fn().mockResolvedValue(0) } };
    events = { emit: jest.fn() };
    service = new ImportBatchCompletionService(db as unknown as DatabaseService, events as unknown as EventEmitter2);
  });

  afterEach(() => jest.clearAllMocks());

  it('stays silent while any job is non-terminal, without fetching rows', async () => {
    db.job.count.mockResolvedValue(1);

    await service.checkAndEmit('batch-1');

    expect(db.job.findMany).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('stays silent for an unknown batch', async () => {
    db.job.findMany.mockResolvedValue([]);

    await service.checkAndEmit('batch-1');

    expect(events.emit).not.toHaveBeenCalled();
  });

  it('emits BatchComplete plus the webhook envelope once all jobs are terminal', async () => {
    db.job.findMany.mockResolvedValue([
      baseRow(JobStatus.Completed),
      expansionRow(JobStatus.Failed),
      expansionRow(JobStatus.Completed, 'exp-job-2'),
    ]);

    await service.checkAndEmit('batch-1');

    expect(events.emit).toHaveBeenCalledWith(
      ImportEvents.BatchComplete,
      expect.objectContaining({
        batchId: 'batch-1',
        correlationId: 'corr-1',
        status: ImportBatchStatus.PartiallyCompleted,
        counts: { total: 3, completed: 2, failed: 1, cancelled: 0 },
        userId: 'user-7',
      }),
    );
    expect(events.emit).toHaveBeenCalledWith(
      WebhookEventType.ImportBatchCompleted,
      expect.objectContaining({
        subjectId: 'base-job',
        householdId: null,
        occurrenceId: 'batch-1',
        data: expect.objectContaining({ batchId: 'batch-1', status: ImportBatchStatus.PartiallyCompleted }),
      }),
    );

    // Aggregate signal: deliberately a plain payload, not a MutationEvent —
    // the audit listener ignores it (each Job transition is audited itself).
    const batchCall = events.emit.mock.calls.find(([name]) => name === ImportEvents.BatchComplete);
    expect(batchCall![1]).not.toBeInstanceOf(MutationEvent);
  });

  // One insert writes the requested games' rows, so nothing but their position
  // orders them: they are read here in another order than asked for.
  it('delivers a batch of several requested games once, under the first one asked for (#122)', async () => {
    db.job.findMany.mockResolvedValue([
      { ...baseRow(JobStatus.Completed), id: 'third-requested', payload: { position: 2 } },
      { ...baseRow(JobStatus.Failed), payload: { position: 0 } },
      { ...baseRow(JobStatus.Completed), id: 'second-requested', payload: { position: 1 } },
      expansionRow(JobStatus.Completed),
    ]);

    await service.checkAndEmit('batch-1');

    const deliveries = events.emit.mock.calls.filter(([name]) => name === WebhookEventType.ImportBatchCompleted);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0][1]).toMatchObject({
      subjectId: 'base-job',
      data: { batchId: 'batch-1', status: ImportBatchStatus.PartiallyCompleted },
    });
    expect(deliveries[0][1].data).not.toHaveProperty('baseJobId');
  });

  // A product's job and the games it added are one batch (#1576): a game that
  // fails leaves the product imported without that link.
  it('counts product jobs with the games they add, so a failed game leaves the batch PartiallyCompleted', async () => {
    db.job.findMany.mockResolvedValue([
      { ...baseRow(JobStatus.Completed), id: 'product-job' },
      { ...expansionRow(JobStatus.Failed, 'added-game-job'), parentJobId: 'product-job' },
    ]);

    await service.checkAndEmit('batch-1');

    const types = { in: [JobType.GameImport, JobType.ProductImport] };
    expect(db.job.count).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ batchId: 'batch-1', type: types }) }),
    );
    expect(db.job.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { batchId: 'batch-1', type: types } }),
    );
    expect(events.emit).toHaveBeenCalledWith(
      ImportEvents.BatchComplete,
      expect.objectContaining({ status: ImportBatchStatus.PartiallyCompleted }),
    );
  });

  it('never throws into the caller when the query fails', async () => {
    db.job.findMany.mockRejectedValue(new Error('db down'));

    await expect(service.checkAndEmit('batch-1')).resolves.toBeUndefined();
    expect(events.emit).not.toHaveBeenCalled();
  });
});
