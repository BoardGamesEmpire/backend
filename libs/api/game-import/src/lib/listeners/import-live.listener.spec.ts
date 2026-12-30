import { JobStatus } from '@bge/database';
import type { LivePublisher } from '@bge/live';
import { Logger } from '@nestjs/common';
import { ImportEvents } from '../constants/queue.constants';
import {
  ImportJobCompletedEvent,
  ImportJobFailedEvent,
  ImportJobStartedEvent,
  ProductImportJobCompletedEvent,
} from '../events/import.events';
import type { ImportBatchCompletedEvent } from '../interfaces/import-job.interface';
import { ImportBatchStatus, ImportEntity, ImportJobOrigin } from '../interfaces/import-job.interface';
import { ImportLiveFrames, importBatchTopic } from '../live/import-live.constants';
import { ImportErrorCode } from '../utils/sanitize-import-error';
import { ImportLiveListener } from './import-live.listener';

const CONTEXT = {
  batchId: 'b1',
  entity: ImportEntity.Game,
  externalId: 'ext-1',
  gatewayId: 'bgg',
  origin: ImportJobOrigin.Requested,
};

describe('ImportLiveListener (#1541)', () => {
  let listener: ImportLiveListener;
  let publish: jest.Mock;

  beforeEach(() => {
    publish = jest.fn();
    listener = new ImportLiveListener({ publish } as unknown as LivePublisher);
  });

  afterEach(() => jest.restoreAllMocks());

  it('publishes a started job with its id, external id, entity and status only', async () => {
    const event = new ImportJobStartedEvent(
      { id: 'j1', status: JobStatus.Pending },
      { id: 'j1', status: JobStatus.Running },
      CONTEXT,
      new Date(),
    );

    await listener.handleJobStarted(event);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(importBatchTopic('b1'), ImportLiveFrames.JobStarted, {
      entity: ImportEntity.Game,
      externalId: 'ext-1',
      jobId: 'j1',
      status: JobStatus.Running,
    });
  });

  it('publishes a completed job with its game id, and none of the game data the event carries', async () => {
    const event = new ImportJobCompletedEvent(
      { id: 'j1', status: JobStatus.Running },
      { id: 'j1', status: JobStatus.Completed, gameId: 'game-1' },
      {
        ...CONTEXT,
        baseGameIds: ['base-1'],
        gameCreated: true,
        gameTitle: 'Catan',
        isExpansion: false,
        platformGames: [],
        sourceCreated: true,
        thumbnail: 'http://x/y.png',
      },
      new Date(),
    );

    await listener.handleJobCompleted(event);

    expect(publish).toHaveBeenCalledWith(importBatchTopic('b1'), ImportLiveFrames.JobCompleted, {
      entity: ImportEntity.Game,
      externalId: 'ext-1',
      gameId: 'game-1',
      jobId: 'j1',
      status: JobStatus.Completed,
    });
  });

  it('publishes a completed product with its product id in place of a game id (#1576)', async () => {
    const event = new ProductImportJobCompletedEvent(
      { id: 'j1', status: JobStatus.Running },
      { id: 'j1', status: JobStatus.Completed, productId: 'product-1' },
      {
        ...CONTEXT,
        addedToCatalog: true,
        productId: 'product-1',
        productTitle: 'Player Handbook',
        thumbnail: 'http://x/y.png',
      },
      new Date(),
    );

    await listener.handleProductJobCompleted(event);

    expect(publish).toHaveBeenCalledWith(importBatchTopic('b1'), ImportLiveFrames.JobCompleted, {
      entity: ImportEntity.Product,
      externalId: 'ext-1',
      jobId: 'j1',
      productId: 'product-1',
      status: JobStatus.Completed,
    });
  });

  it('publishes a failed job with its status, and neither the error nor its code', async () => {
    const event = new ImportJobFailedEvent(
      { id: 'j1' },
      {
        id: 'j1',
        result: { error: 'upstream said no', errorCode: ImportErrorCode.GatewayError },
        status: JobStatus.Failed,
      },
      CONTEXT,
      new Date(),
    );

    await listener.handleJobFailed(event);

    expect(publish).toHaveBeenCalledWith(importBatchTopic('b1'), ImportLiveFrames.JobFailed, {
      entity: ImportEntity.Game,
      externalId: 'ext-1',
      jobId: 'j1',
      status: JobStatus.Failed,
    });
  });

  it('publishes a finished batch with its id and status, and none of the counts', async () => {
    const event: ImportBatchCompletedEvent = {
      batchId: 'b1',
      correlationId: 'corr-1',
      counts: { cancelled: 0, completed: 1, failed: 1, total: 2 },
      status: ImportBatchStatus.PartiallyCompleted,
      userId: 'u1',
    };

    await listener.handleBatchCompleted(event);

    expect(publish).toHaveBeenCalledWith(importBatchTopic('b1'), ImportLiveFrames.BatchCompleted, {
      batchId: 'b1',
      status: ImportBatchStatus.PartiallyCompleted,
    });
  });

  it('listens, asynchronously, to every import event', () => {
    // `@OnEvent` records each handler's event names on the method. The worker
    // and the gateway worker each emit some of them, so a missing one drops a
    // frame in one process only.
    const listened = Object.getOwnPropertyNames(ImportLiveListener.prototype).flatMap(
      (name): { event: string; options: { async?: boolean } }[] =>
        Reflect.getMetadata('EVENT_LISTENER_METADATA', Reflect.get(ImportLiveListener.prototype, name)) ?? [],
    );

    expect(listened.map(({ event }) => event).sort()).toEqual(Object.values(ImportEvents).sort());
    expect(listened.every(({ options }) => options.async === true)).toBe(true);
  });

  it('warns on a publish that throws and still resolves, so the import is untouched (#1538)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    publish.mockImplementation(() => {
      throw new Error('redis is down');
    });
    const event = new ImportJobStartedEvent(
      { id: 'j1', status: JobStatus.Pending },
      { id: 'j1', status: JobStatus.Running },
      CONTEXT,
      new Date(),
    );

    await expect(listener.handleJobStarted(event)).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('redis is down'));
    expect(error).not.toHaveBeenCalled();
  });
});
