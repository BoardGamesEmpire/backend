import type { DatabaseService } from '@bge/database';
import { DataGatewayCapability, InitiatorType, JobStatus, ResourceType } from '@bge/database';
import type { GatewayRegistryService } from '@bge/gateway-registry';
import { GatewayRoutingRefusedError } from '@bge/gateway-registry';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { wrapJobData } from '@bge/queue-actor-context';
import { WebhookEventType } from '@bge/webhooks';
import { DataGatewayThrottledError } from '@boardgamesempire/gateway-driver-contract';
import * as proto from '@boardgamesempire/proto-gateway';
import { NotFoundException } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { Job } from 'bullmq';
import { of, throwError } from 'rxjs';
import { JobNames } from '../constants/queue.constants';
import { ImportJobFailedEvent, ImportJobStartedEvent } from '../events/import.events';
import type { GameFetchJobPayload } from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import type { ImportBatchCompletionService } from '../services/batch-completion.service';
import { GatewayFetchFailedError } from '../utils/gateway-fetch-failed.error';
import { GameFetchProcessor } from './game-fetch.processor';

describe('GameFetchProcessor', () => {
  let processor: GameFetchProcessor;
  let db: { job: { findFirst: jest.Mock; update: jest.Mock; updateMany: jest.Mock } };
  let gatewayRegistry: jest.Mocked<Pick<GatewayRegistryService, 'resolve' | 'reportSuccess' | 'reportFailure'>>;
  let events: { emit: jest.Mock };
  let batchCompletion: { checkAndEmit: jest.Mock };
  let runWith: jest.Mock;
  let fetchGame: jest.Mock;

  const payload: GameFetchJobPayload = {
    jobId: 'job-1',
    batchId: 'batch-1',
    correlationId: 'corr-1',
    gatewayId: 'bgg',
    externalId: 'ext-1',
    initiatorType: InitiatorType.User,
    userId: 'user-7',
    locale: 'en',
    origin: ImportJobOrigin.Requested,
  };
  const meta: JobActorMeta = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };

  const makeJob = (over: { attempts?: number; attemptsMade?: number } = {}): Job<GameFetchJobPayload> =>
    ({
      name: 'GameFetch',
      id: '1',
      queueName: 'gateway-fetch',
      data: wrapJobData(payload, meta),
      attemptsMade: over.attemptsMade ?? 0,
      opts: { attempts: over.attempts ?? 5 },
    }) as unknown as Job<GameFetchJobPayload>;

  beforeEach(() => {
    db = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue(undefined),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    fetchGame = jest.fn();
    gatewayRegistry = {
      resolve: jest.fn().mockResolvedValue({ fetchGame }),
      reportSuccess: jest.fn(),
      reportFailure: jest.fn().mockResolvedValue(undefined),
    };
    events = { emit: jest.fn() };
    batchCompletion = { checkAndEmit: jest.fn().mockResolvedValue(undefined) };
    runWith = jest.fn((_init: unknown, fn: () => unknown) => fn());

    processor = new GameFetchProcessor(
      db as unknown as DatabaseService,
      gatewayRegistry as unknown as GatewayRegistryService,
      events as unknown as EventEmitter2,
      batchCompletion as unknown as ImportBatchCompletionService,
    );
    // ActorAwareWorkerHost injects auditContext as a property; set it directly.
    (processor as unknown as { auditContext: { runWith: typeof runWith } }).auditContext = { runWith };
  });

  afterEach(() => jest.clearAllMocks());

  describe('process', () => {
    it('opens a CLS scope with the job actor, fetches, reports success, and returns the game', async () => {
      const game = { title: 'Catan', externalId: 'ext-1' } as proto.GameData;
      fetchGame.mockReturnValue(of({ game }));

      const result = await processor.process(makeJob());

      expect(runWith).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'queue',
          actor: { kind: 'user', userId: 'user-7' },
          correlationId: 'corr-1',
        }),
        expect.any(Function),
      );
      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'job-1', status: JobStatus.Pending } }),
      );
      expect(fetchGame).toHaveBeenCalledWith(
        expect.objectContaining({ correlationId: 'corr-1', externalId: 'ext-1', locale: 'en' }),
      );
      expect(gatewayRegistry.reportSuccess).toHaveBeenCalledWith('bgg');
      expect(result).toBe(game);
    });

    // Every import is background, even one a user started: the queue's
    // priority, not the traffic class, puts user-started imports first (#925).
    it('sends every fetch as background, even one a user started', async () => {
      fetchGame.mockReturnValue(of({ game: { title: 'Catan' } as proto.GameData }));

      await processor.process(makeJob());

      expect(fetchGame).toHaveBeenCalledWith(
        expect.objectContaining({ trafficClass: proto.TrafficClass.TRAFFIC_CLASS_BACKGROUND }),
      );
    });

    // A throttled answer carries no game, so it once read as "not found" and
    // reported success. A throttled DataGateway is healthy: the job fails as
    // throttled, for BullMQ to retry, and nothing is reported (#925).
    it('a throttled answer fails the job as throttled and reports nothing', async () => {
      fetchGame.mockReturnValue(
        of({ correlationId: 'corr-1', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs: 10_000 }),
      );

      const failure = await processor.process(makeJob()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(DataGatewayThrottledError);
      expect((failure as DataGatewayThrottledError).retryAfterMs).toBe(10_000);
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
      expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
    });

    // The coordinator makes its own routing decision on a call the gateway
    // worker relays to a plugin DataGateway, and refuses one whose plugin or
    // capability was switched off since this process's decision (#1083).
    it('a refusal from the process the call was relayed to fails the job and reports nothing (#1083)', async () => {
      const refusal = new GatewayRoutingRefusedError('bgg', 'switched_off', DataGatewayCapability.Fetch);
      fetchGame.mockReturnValue(throwError(() => refusal));

      await expect(processor.process(makeJob())).rejects.toBe(refusal);
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
      expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
    });

    // With a game it was found, whatever the status says (#925).
    it('keeps a game sent with RATE_LIMITED, and reports success', async () => {
      const game = { title: 'Catan', externalId: 'ext-1' } as proto.GameData;
      fetchGame.mockReturnValue(
        of({
          correlationId: 'corr-1',
          status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
          retryAfterMs: 10_000,
          game,
        }),
      );

      await expect(processor.process(makeJob())).resolves.toBe(game);
      expect(gatewayRegistry.reportSuccess).toHaveBeenCalledWith('bgg');
    });

    it('emits an ImportJobStartedEvent exactly on the Pending → Running transition', async () => {
      fetchGame.mockReturnValue(of({ game: { title: 'Catan' } as proto.GameData }));

      await processor.process(makeJob());

      const startedCall = events.emit.mock.calls.find(([name]) => name === ImportJobStartedEvent.eventName);
      expect(startedCall).toBeDefined();
      const started = startedCall![1] as ImportJobStartedEvent;
      expect(started).toBeInstanceOf(ImportJobStartedEvent);
      expect(started.action).toBe('update');
      expect(started.subject).toBe(ResourceType.Job);
      expect(started.subjectId).toBe('job-1');
      expect(started.before).toEqual({ id: 'job-1', status: JobStatus.Pending });
      expect(started.after).toEqual({ id: 'job-1', status: JobStatus.Running });
      expect(started).toMatchObject({ batchId: 'batch-1', gatewayId: 'bgg', externalId: 'ext-1', origin: 'Requested' });
      // No link exists before the game persists, so the start says why the job
      // is in its batch, not whether the game is an expansion (#971).
      expect(started).not.toHaveProperty('isExpansion');
      // The acting user rides CLS, never the payload.
      expect(started).not.toHaveProperty('userId');
      expect(events.emit).toHaveBeenCalledWith(
        WebhookEventType.ImportJobStarted,
        expect.objectContaining({
          data: { jobId: 'job-1', batchId: 'batch-1', gatewayId: 'bgg', externalId: 'ext-1', origin: 'Requested' },
        }),
      );

      // Retry attempt: the row is already Running, so no started events fire.
      events.emit.mockClear();
      db.job.updateMany.mockResolvedValue({ count: 0 });
      await processor.process(makeJob({ attemptsMade: 1 }));
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('reads a NOT_FOUND answer as not found and reports success (#970)', async () => {
      // The gateway answered correctly; the id just doesn't exist there. This
      // must NOT count toward auto-disable, or a few bad ids would disable a
      // healthy gateway for everyone.
      fetchGame.mockReturnValue(
        of({ correlationId: 'corr-1', status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND, message: 'nope' }),
      );

      await expect(processor.process(makeJob())).rejects.toBeInstanceOf(NotFoundException);
      expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
      expect(gatewayRegistry.reportSuccess).toHaveBeenCalledWith('bgg');
    });

    // The DataGateway's own error answer once read as "not found" and reported
    // success, hiding a failing upstream from auto-disable (#970).
    it.each([
      ['ERROR', proto.ResultStatus.RESULT_STATUS_ERROR],
      ['UNAVAILABLE', proto.ResultStatus.RESULT_STATUS_UNAVAILABLE],
    ])('reads an %s answer with no game as a failed call and reports failure (#970)', async (_name, status) => {
      fetchGame.mockReturnValue(of({ correlationId: 'corr-1', status, message: 'upstream 500' }));

      const failure = await processor.process(makeJob()).catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(GatewayFetchFailedError);
      expect(failure).not.toBeInstanceOf(NotFoundException);
      expect(gatewayRegistry.reportFailure).toHaveBeenCalledWith('bgg', failure);
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
    });

    it('asks the gateway registry for the job’s DataGateway to fetch', async () => {
      fetchGame.mockReturnValue(of({ game: { title: 'Catan' } as proto.GameData }));

      await processor.process(makeJob());

      expect(gatewayRegistry.resolve).toHaveBeenCalledWith('bgg', DataGatewayCapability.Fetch);
    });

    it('fails the job without fetching when the gateway registry refuses the DataGateway, and never counts that as a failure', async () => {
      gatewayRegistry.resolve.mockRejectedValue(
        new GatewayRoutingRefusedError('bgg', 'disabled', DataGatewayCapability.Fetch),
      );

      await expect(processor.process(makeJob())).rejects.toBeInstanceOf(GatewayRoutingRefusedError);
      expect(fetchGame).not.toHaveBeenCalled();
      expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
    });

    it('reports a genuine gateway/transport error as a failure (feeds auto-disable)', async () => {
      fetchGame.mockReturnValue(throwError(() => new Error('14 UNAVAILABLE')));

      await expect(processor.process(makeJob())).rejects.toThrow('14 UNAVAILABLE');
      expect(gatewayRegistry.reportFailure).toHaveBeenCalledWith('bgg', expect.any(Error));
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
    });

    it('rejects a job missing the __meta envelope (no fallback actor)', async () => {
      const unwrapped = {
        name: 'GameFetch',
        id: '2',
        queueName: 'gateway-fetch',
        data: payload,
        attemptsMade: 0,
        opts: { attempts: 5 },
      } as unknown as Job<GameFetchJobPayload>;

      await expect(processor.process(unwrapped)).rejects.toThrow(/__meta/);
      expect(runWith).not.toHaveBeenCalled();
    });
  });

  describe('onFailed', () => {
    it('does not fail the Job row while retries remain', async () => {
      await processor.onFailed(makeJob({ attemptsMade: 2, attempts: 5 }), new Error('boom'));
      expect(db.job.update).not.toHaveBeenCalled();
      expect(runWith).not.toHaveBeenCalled();
    });

    it('marks the Job row Failed once attempts are exhausted, inside the actor scope', async () => {
      await processor.onFailed(makeJob({ attemptsMade: 5, attempts: 5 }), new Error('gateway down'));
      expect(runWith).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'queue',
          actor: { kind: 'user', userId: 'user-7' },
          correlationId: 'corr-1',
        }),
        expect.any(Function),
      );
      expect(db.job.updateMany).toHaveBeenCalledWith({
        where: { id: 'job-1', status: { in: [JobStatus.Pending, JobStatus.Running] } },
        data: {
          status: JobStatus.Failed,
          error: 'gateway down',
          result: { errorCode: 'GATEWAY_ERROR', error: 'Fetching game data from the gateway failed.' },
        },
      });

      const failedCall = events.emit.mock.calls.find(([name]) => name === ImportJobFailedEvent.eventName);
      expect(failedCall).toBeDefined();
      const failed = failedCall![1] as ImportJobFailedEvent;
      expect(failed).toBeInstanceOf(ImportJobFailedEvent);
      expect(failed.action).toBe('update');
      expect(failed.subject).toBe(ResourceType.Job);
      expect(failed.subjectId).toBe('job-1');
      expect(failed.before).toEqual({ id: 'job-1' }); // prior status unknown at the shared emit point — identity only
      // after carries the sanitized classification persisted to Job.result.
      expect(failed.after).toEqual({
        id: 'job-1',
        status: JobStatus.Failed,
        result: { errorCode: 'GATEWAY_ERROR', error: 'Fetching game data from the gateway failed.' },
      });
      expect(failed).toMatchObject({ batchId: 'batch-1', gatewayId: 'bgg', externalId: 'ext-1', origin: 'Requested' });
      expect(failed).not.toHaveProperty('isExpansion');
      expect(failed).not.toHaveProperty('userId');
      expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
    });

    it('backfills only the raw error column — never result — without re-emitting when the import-side cascade won the race', async () => {
      // First updateMany (guarded transition) loses; second is the error backfill.
      db.job.updateMany.mockResolvedValueOnce({ count: 0 });

      await processor.onFailed(makeJob({ attemptsMade: 5, attempts: 5 }), new Error('gateway down'));

      expect(db.job.updateMany).toHaveBeenLastCalledWith({
        where: { id: 'job-1', status: JobStatus.Failed },
        data: { error: 'gateway down' },
      });
      // result must NOT be rewritten: the winning process already persisted its
      // classification and emitted the webhook/notification off it. Overwriting
      // result here would desync the REST status endpoint from those payloads.
      expect(db.job.updateMany.mock.calls.at(-1)![0].data).not.toHaveProperty('result');
      expect(events.emit).not.toHaveBeenCalled();
      expect(batchCompletion.checkAndEmit).not.toHaveBeenCalled();
    });

    it("carries the job's origin, not its job name, in the failure event and webhook (#971)", async () => {
      const expansionJob = {
        name: JobNames.ExpansionFetch,
        id: '9',
        queueName: 'gateway-fetch',
        data: wrapJobData(
          { ...payload, jobId: 'exp-job', requestedExternalId: 'base-ext', origin: ImportJobOrigin.ChosenExpansion },
          meta,
        ),
        attemptsMade: 5,
        opts: { attempts: 5 },
      } as unknown as Job<GameFetchJobPayload>;

      await processor.onFailed(expansionJob, new Error('gateway down'));

      const failedCall = events.emit.mock.calls.find(([name]) => name === ImportJobFailedEvent.eventName);
      expect(failedCall).toBeDefined();
      const failed = failedCall![1] as ImportJobFailedEvent;
      expect(failed).toBeInstanceOf(ImportJobFailedEvent);
      expect(failed.subjectId).toBe('exp-job');
      expect(failed.origin).toBe(ImportJobOrigin.ChosenExpansion);
      expect(events.emit).toHaveBeenCalledWith(
        WebhookEventType.ImportJobFailed,
        expect.objectContaining({ data: expect.objectContaining({ origin: 'ChosenExpansion' }) }),
      );
      expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
    });

    it('classifies a failed DataGateway call as GATEWAY_ERROR on its final attempt (#970)', async () => {
      await processor.onFailed(
        makeJob({ attemptsMade: 5, attempts: 5 }),
        new GatewayFetchFailedError(proto.ResultStatus.RESULT_STATUS_ERROR, 'upstream 500'),
      );

      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            result: { errorCode: 'GATEWAY_ERROR', error: 'Fetching game data from the gateway failed.' },
          }),
        }),
      );
    });

    it('sanitizes the webhook payload — raw gateway/transport error text never reaches subscribers', async () => {
      await processor.onFailed(
        makeJob({ attemptsMade: 5, attempts: 5 }),
        new Error('14 UNAVAILABLE: Name resolution failed for target dns:internal-gateway.svc.cluster.local:50051'),
      );

      expect(events.emit).toHaveBeenCalledWith(
        WebhookEventType.ImportJobFailed,
        expect.objectContaining({
          data: expect.objectContaining({
            errorCode: 'GATEWAY_ERROR',
            error: 'Fetching game data from the gateway failed.',
          }),
        }),
      );
    });
  });
});
