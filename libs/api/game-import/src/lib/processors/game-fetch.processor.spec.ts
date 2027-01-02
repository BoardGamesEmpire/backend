import type { DatabaseService } from '@bge/database';
import { DataGatewayCapability, InitiatorType, JobStatus, LanguageCodeFormat, ResourceType } from '@bge/database';
import type { GatewayRegistryService } from '@bge/gateway-registry';
import { GatewayRoutingRefusedError } from '@bge/gateway-registry';
import type { SearchLanguageFormats, SearchLanguageService } from '@bge/language';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { extractJobMeta, wrapJobData } from '@bge/queue-actor-context';
import { WebhookEventType } from '@bge/webhooks';
import * as proto from '@boardgamesempire/proto-gateway';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { Job } from 'bullmq';
import { DelayedError, UnrecoverableError } from 'bullmq';
import { of, throwError } from 'rxjs';
import { JobNames, QueueNames } from '../constants/queue.constants';
import { ImportJobFailedEvent, ImportJobStartedEvent } from '../events/import.events';
import type { BatchedFetchJobPayload, GameFetchJobPayload } from '../interfaces/import-job.interface';
import { ImportEntity, ImportJobOrigin } from '../interfaces/import-job.interface';
import type { ImportBatchCompletionService } from '../services/batch-completion.service';
import type { BatchedFetchService } from '../services/batched-fetch.service';
import { FetchJobFailureService } from '../services/fetch-job-failure.service';
import { GatewayFetchFailedError } from '../utils/gateway-fetch-failed.error';
import { GatewayThrottledTooLongError } from '../utils/gateway-throttled-too-long.error';
import { ImportAlreadyFailedError } from '../utils/import-already-failed.error';
import { ImportJobGoneError } from '../utils/import-job-gone.error';
import { LostLockError } from '../utils/lost-lock.error';
import { NotAtDataGatewayError } from '../utils/not-at-data-gateway.error';
import type { ThrottleState } from '../utils/throttle-decision';
import { GameFetchProcessor } from './game-fetch.processor';

describe('GameFetchProcessor', () => {
  let processor: GameFetchProcessor;
  let db: {
    job: { findFirst: jest.Mock; findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    systemSetting: { findUnique: jest.Mock };
  };
  let gatewayRegistry: jest.Mocked<
    Pick<GatewayRegistryService, 'resolveWithFormats' | 'reportSuccess' | 'reportFailure'>
  >;
  let events: { emit: jest.Mock };
  let batchCompletion: { checkAndEmit: jest.Mock };
  let runWith: jest.Mock;
  let fetchGame: jest.Mock;
  let fetchProduct: jest.Mock;
  let translate: jest.Mock;
  let batchedFetch: { isHandedOff: jest.Mock; run: jest.Mock };

  const languageFormats: SearchLanguageFormats = {
    acceptedLanguageCodeFormats: [LanguageCodeFormat.Name],
    passthroughSearchLanguage: null,
  };

  const payload: GameFetchJobPayload = {
    jobId: 'job-1',
    batchId: 'batch-1',
    correlationId: 'corr-1',
    gatewayId: 'bgg',
    externalId: 'ext-1',
    initiatorType: InitiatorType.User,
    userId: 'user-7',
    searchLanguage: 'en',
    origin: ImportJobOrigin.Requested,
  };
  const meta: JobActorMeta = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };

  const makeJob = (
    over: { attempts?: number; attemptsMade?: number; searchLanguage?: string; throttle?: ThrottleState } = {},
  ): Job<GameFetchJobPayload> =>
    ({
      name: 'GameFetch',
      id: '1',
      queueName: QueueNames.GatewayFetch,
      data: wrapJobData(
        {
          ...payload,
          ...('searchLanguage' in over && { searchLanguage: over.searchLanguage }),
          ...(over.throttle && { throttle: over.throttle }),
        },
        meta,
      ),
      attemptsMade: over.attemptsMade ?? 0,
      opts: { attempts: over.attempts ?? 5 },
      updateData: jest.fn().mockResolvedValue(undefined),
      moveToDelayed: jest.fn().mockResolvedValue(undefined),
      extendLock: jest.fn().mockResolvedValue(1),
    }) as unknown as Job<GameFetchJobPayload>;

  const makeProductJob = (over: { attempts?: number; attemptsMade?: number } = {}): Job<GameFetchJobPayload> => {
    const job = makeJob(over);
    job.name = JobNames.ProductFetch;

    return job;
  };

  const NOW = 1_800_000_000_000;
  const SECOND = 1000;
  const HOUR = 3_600 * SECOND;
  const throttledAnswer = (retryAfterMs?: number) =>
    of({ correlationId: 'corr-1', status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED, retryAfterMs });

  beforeEach(() => {
    db = {
      job: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue(undefined),
        findFirst: jest.fn().mockResolvedValue(null),
        findUnique: jest.fn().mockResolvedValue({ status: JobStatus.Running }),
      },
      systemSetting: { findUnique: jest.fn().mockResolvedValue({ gatewayThrottleMaxWaitHours: 24 }) },
    };
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    fetchGame = jest.fn();
    fetchProduct = jest.fn();
    gatewayRegistry = {
      resolveWithFormats: jest
        .fn()
        .mockResolvedValue({ driver: { fetchGame, fetchProduct }, contentFormat: null, languageFormats }),
      reportSuccess: jest.fn(),
      reportFailure: jest.fn().mockResolvedValue(undefined),
    };
    events = { emit: jest.fn() };
    batchCompletion = { checkAndEmit: jest.fn().mockResolvedValue(undefined) };
    runWith = jest.fn((_init: unknown, fn: () => unknown) => fn());

    // Sends every language as it came, unless a test translates it.
    translate = jest.fn(async (_gatewayId: string, searchLanguage: string | undefined) => searchLanguage);
    batchedFetch = { isHandedOff: jest.fn().mockResolvedValue(false), run: jest.fn().mockResolvedValue(undefined) };

    processor = new GameFetchProcessor(
      db as unknown as DatabaseService,
      gatewayRegistry as unknown as GatewayRegistryService,
      events as unknown as EventEmitter2,
      new FetchJobFailureService(
        db as unknown as DatabaseService,
        events as unknown as EventEmitter2,
        batchCompletion as unknown as ImportBatchCompletionService,
      ),
      batchedFetch as unknown as BatchedFetchService,
      { translate } as unknown as SearchLanguageService,
    );
    // ActorAwareWorkerHost injects auditContext as a property; set it directly.
    (processor as unknown as { auditContext: { runWith: typeof runWith } }).auditContext = { runWith };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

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
        expect.objectContaining({ correlationId: 'corr-1', externalId: 'ext-1', searchLanguage: 'en' }),
      );
      expect(gatewayRegistry.reportSuccess).toHaveBeenCalledWith('bgg');
      expect(result).toBe(game);
    });

    it("sends the DataGateway the job's language in a code it accepts (#39)", async () => {
      translate.mockResolvedValue('German');
      fetchGame.mockReturnValue(of({ game: { title: 'Catan' } as proto.GameData }));

      await processor.process(makeJob({ searchLanguage: 'de' }));

      expect(translate).toHaveBeenCalledWith('bgg', 'de', languageFormats);
      expect(fetchGame).toHaveBeenCalledWith(expect.objectContaining({ searchLanguage: 'German' }));
    });

    // An import never defaults a language: one that names none asks in none.
    it('sends no language for a job that names none (#39)', async () => {
      fetchGame.mockReturnValue(of({ game: { title: 'Catan' } as proto.GameData }));

      await processor.process(makeJob({ searchLanguage: undefined }));

      expect(fetchGame).toHaveBeenCalledTimes(1);
      expect(fetchGame.mock.calls[0][0].searchLanguage).toBeUndefined();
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

    describe('a throttled answer (#928)', () => {
      // A throttled answer carries no game, so it once read as "not found" and
      // reported success. A throttled DataGateway is healthy: the job waits and
      // asks again, and nothing is reported (#925).
      it('delays the job until the wait it asked for, without reporting', async () => {
        fetchGame.mockReturnValue(throttledAnswer(30 * SECOND));
        const job = makeJob();

        const failure = await processor.process(job, 'token-1').catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(DelayedError);
        expect(job.updateData).toHaveBeenCalledWith({
          ...job.data,
          throttle: { attempt: 0, throttledSince: NOW, throttleCount: 1 },
        });
        expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 30 * SECOND, 'token-1');
        expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
      });

      // The envelope rides in the job's data. updateData replaces the data, so
      // a payload that drops it makes the delayed job's next run refused as
      // unrecoverable, and the row stays Running.
      it('keeps the job data envelope, so the delayed job runs again as the same actor', async () => {
        fetchGame.mockReturnValueOnce(throttledAnswer(30 * SECOND));
        const job = makeJob();
        await processor.process(job, 'token-1').catch(() => undefined);
        const [updated] = (job.updateData as jest.Mock).mock.calls[0];

        expect(extractJobMeta(updated)).toEqual(meta);

        // The next run, from the data the job was left with.
        const woken = { ...job, data: updated } as Job<GameFetchJobPayload>;
        const game = { title: 'Catan', externalId: 'ext-1' } as proto.GameData;
        fetchGame.mockReturnValueOnce(of({ game }));

        await expect(processor.process(woken, 'token-2')).resolves.toBe(game);
      });

      // BullMQ counts a failed attempt, so retrying a throttle would spend the
      // job's attempts and fail it for a DataGateway that did nothing wrong. A
      // delay keeps attemptsMade, so even the last attempt is delayed.
      it('is delayed even on its last attempt, after earlier attempts failed for other reasons', async () => {
        fetchGame.mockReturnValue(throttledAnswer(30 * SECOND));
        const job = makeJob({ attemptsMade: 2, attempts: 3 });

        const failure = await processor.process(job, 'token-1').catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(DelayedError);
        expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 30 * SECOND, 'token-1');
      });

      it('keeps when the first throttle came, and counts the throttles in a row', async () => {
        fetchGame.mockReturnValue(throttledAnswer(30 * SECOND));
        const throttle = { attempt: 1, throttledSince: NOW - 2 * HOUR, throttleCount: 4 };
        const job = makeJob({ attemptsMade: 1, throttle });

        await processor.process(job, 'token-1').catch(() => undefined);

        expect(job.updateData).toHaveBeenCalledWith(
          expect.objectContaining({ throttle: { attempt: 1, throttledSince: NOW - 2 * HOUR, throttleCount: 5 } }),
        );
      });

      // A count that outlived a failed call grew the next backoff and kept the
      // give-up clock from the first throttle hours before. The retry raised
      // attemptsMade, so the count saved under the earlier attempt is ignored
      // (#928).
      it('starts the count again on the attempt after a failed call', async () => {
        fetchGame.mockReturnValue(throttledAnswer(undefined));
        const job = makeJob({
          attemptsMade: 1,
          throttle: { attempt: 0, throttledSince: NOW - 2 * HOUR, throttleCount: 4 },
        });

        await processor.process(job, 'token-1').catch(() => undefined);

        expect(job.updateData).toHaveBeenCalledWith(
          expect.objectContaining({ throttle: { attempt: 1, throttledSince: NOW, throttleCount: 1 } }),
        );
        expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 5 * SECOND, 'token-1');
      });

      // Nothing clears the count: the next attempt reads it as stale, so an
      // attempt that lost its lock has no reset to write over a newer one's.
      it('leaves the job data and the lock alone when an attempt ends in a failed call', async () => {
        fetchGame.mockReturnValue(
          of({ correlationId: 'corr-1', status: proto.ResultStatus.RESULT_STATUS_ERROR, message: 'upstream 500' }),
        );
        const job = makeJob({ throttle: { attempt: 0, throttledSince: NOW - 2 * HOUR, throttleCount: 4 } });

        await expect(processor.process(job, 'token-1')).rejects.toBeInstanceOf(GatewayFetchFailedError);

        expect(job.updateData).not.toHaveBeenCalled();
        expect(job.extendLock).not.toHaveBeenCalled();
      });

      it('backs off from 5 seconds when the DataGateway names no wait', async () => {
        fetchGame.mockReturnValue(throttledAnswer(undefined));
        const job = makeJob();

        await processor.process(job, 'token-1').catch(() => undefined);

        expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 5 * SECOND, 'token-1');
      });

      it('reads the longest throttled wait from the system settings at each throttle', async () => {
        fetchGame.mockReturnValue(throttledAnswer(30 * SECOND));

        await processor.process(makeJob(), 'token-1').catch(() => undefined);

        expect(db.systemSetting.findUnique).toHaveBeenCalledWith({
          where: { singleton: true },
          select: { gatewayThrottleMaxWaitHours: true },
        });
      });

      it('gives up past the longest throttled wait, without delaying or reporting', async () => {
        db.systemSetting.findUnique.mockResolvedValue({ gatewayThrottleMaxWaitHours: 1 });
        fetchGame.mockReturnValue(throttledAnswer(30 * SECOND));
        const job = makeJob({ throttle: { attempt: 0, throttledSince: NOW - 2 * HOUR, throttleCount: 9 } });

        const failure = await processor.process(job, 'token-1').catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(GatewayThrottledTooLongError);
        expect(job.updateData).not.toHaveBeenCalled();
        expect(job.moveToDelayed).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
      });

      // Waiting first would hold the job for days only to fail it when it woke.
      it('fails at once when the wait asked for alone is longer than the limit', async () => {
        fetchGame.mockReturnValue(throttledAnswer(72 * HOUR));
        const job = makeJob();

        const failure = await processor.process(job, 'token-1').catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(GatewayThrottledTooLongError);
        expect(job.moveToDelayed).not.toHaveBeenCalled();
      });

      it('reads a missing settings row as the column default of 24 hours', async () => {
        db.systemSetting.findUnique.mockResolvedValue(null);
        fetchGame.mockReturnValueOnce(throttledAnswer(23 * HOUR));
        const within = makeJob();
        await expect(processor.process(within, 'token-1')).rejects.toBeInstanceOf(DelayedError);

        fetchGame.mockReturnValueOnce(throttledAnswer(25 * HOUR));
        await expect(processor.process(makeJob(), 'token-1')).rejects.toBeInstanceOf(GatewayThrottledTooLongError);
      });
    });

    describe('a product job (#1576)', () => {
      it('asks FetchProduct for a product job, and returns the product', async () => {
        const product = { externalId: 'ext-1', title: 'Player Handbook' } as proto.ProductData;
        fetchProduct.mockReturnValue(of({ product }));

        await expect(processor.process(makeProductJob())).resolves.toBe(product);

        expect(gatewayRegistry.resolveWithFormats).toHaveBeenCalledWith('bgg', DataGatewayCapability.FetchProduct);
        expect(fetchProduct).toHaveBeenCalledWith({
          correlationId: 'corr-1',
          externalId: 'ext-1',
          searchLanguage: 'en',
          trafficClass: proto.TrafficClass.TRAFFIC_CLASS_BACKGROUND,
        });
        expect(fetchGame).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportSuccess).toHaveBeenCalledWith('bgg');
        expect(events.emit).toHaveBeenCalledWith(
          ImportJobStartedEvent.eventName,
          expect.objectContaining({ entity: ImportEntity.Product }),
        );
      });

      it("fails a product the DataGateway doesn't have without a retry, and reports success", async () => {
        fetchProduct.mockReturnValue(of({ status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND, message: 'nope' }));

        const failure = await processor.process(makeProductJob()).catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(NotAtDataGatewayError);
        expect(failure).toBeInstanceOf(UnrecoverableError);
        expect((failure as Error).message).toContain('no product for externalId=ext-1');
        expect(gatewayRegistry.reportSuccess).toHaveBeenCalledWith('bgg');
        expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
        expect(db.job.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ result: expect.objectContaining({ errorCode: 'NOT_FOUND' }) }),
          }),
        );
        expect(events.emit).toHaveBeenCalledWith(
          ImportJobFailedEvent.eventName,
          expect.objectContaining({ entity: ImportEntity.Product }),
        );
        expect(events.emit).toHaveBeenCalledWith(
          WebhookEventType.ImportJobFailed,
          expect.objectContaining({ data: expect.objectContaining({ entity: 'product' }) }),
        );
      });

      it('delays a throttled product fetch, without reporting', async () => {
        fetchProduct.mockReturnValue(throttledAnswer(30 * SECOND));
        const job = makeProductJob();

        await expect(processor.process(job, 'token-1')).rejects.toBeInstanceOf(DelayedError);

        expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 30 * SECOND, 'token-1');
        expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
      });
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
          data: {
            jobId: 'job-1',
            batchId: 'batch-1',
            gatewayId: 'bgg',
            externalId: 'ext-1',
            origin: 'Requested',
            entity: 'game',
          },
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

      await expect(processor.process(makeJob())).rejects.toBeInstanceOf(NotAtDataGatewayError);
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
      expect(failure).not.toBeInstanceOf(NotAtDataGatewayError);
      expect(gatewayRegistry.reportFailure).toHaveBeenCalledWith('bgg', failure);
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
    });

    // The parent import job fails as soon as its fetch child does, and failed
    // the shared row INTERNAL_ERROR when its handler won the race. Written
    // before the job fails, the row keeps the fetch's own code (#928).
    describe('a failure that ends the job (#928)', () => {
      const failedWrite = (errorCode: string) =>
        expect.objectContaining({
          where: { id: 'job-1', status: { in: [JobStatus.Pending, JobStatus.Running] } },
          data: expect.objectContaining({ status: JobStatus.Failed, result: expect.objectContaining({ errorCode }) }),
        });

      it('fails the row NOT_FOUND before the job fails', async () => {
        fetchGame.mockReturnValue(
          of({ correlationId: 'corr-1', status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND, message: 'nope' }),
        );

        await expect(processor.process(makeJob())).rejects.toBeInstanceOf(NotAtDataGatewayError);

        expect(db.job.updateMany).toHaveBeenCalledWith(failedWrite('NOT_FOUND'));
        expect(events.emit).toHaveBeenCalledWith(ImportJobFailedEvent.eventName, expect.any(ImportJobFailedEvent));
        expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
      });

      it('fails the row GATEWAY_THROTTLED before the job fails when it gives up', async () => {
        fetchGame.mockReturnValue(throttledAnswer(72 * HOUR));

        await expect(processor.process(makeJob())).rejects.toBeInstanceOf(GatewayThrottledTooLongError);

        expect(db.job.updateMany).toHaveBeenCalledWith(failedWrite('GATEWAY_THROTTLED'));
      });

      it('fails the row GATEWAY_ERROR on the last attempt', async () => {
        fetchGame.mockReturnValue(throwError(() => new Error('14 UNAVAILABLE')));

        await expect(processor.process(makeJob({ attemptsMade: 4, attempts: 5 }))).rejects.toThrow('14 UNAVAILABLE');

        expect(db.job.updateMany).toHaveBeenCalledWith(failedWrite('GATEWAY_ERROR'));
      });

      it('leaves the row Running while a retry remains', async () => {
        fetchGame.mockReturnValue(throwError(() => new Error('14 UNAVAILABLE')));

        await expect(processor.process(makeJob({ attemptsMade: 1, attempts: 5 }))).rejects.toThrow('14 UNAVAILABLE');

        expect(db.job.updateMany).not.toHaveBeenCalledWith(failedWrite('GATEWAY_ERROR'));
      });

      it('leaves the row Running when a throttle delays its last attempt', async () => {
        fetchGame.mockReturnValue(throttledAnswer(30 * SECOND));

        await expect(processor.process(makeJob({ attemptsMade: 4, attempts: 5 }), 'token-1')).rejects.toBeInstanceOf(
          DelayedError,
        );

        expect(db.job.updateMany).not.toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: JobStatus.Failed }) }),
        );
      });

      it('still throws the fetch’s own error when the row write fails', async () => {
        fetchGame.mockReturnValue(
          of({ correlationId: 'corr-1', status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND, message: 'nope' }),
        );
        db.job.updateMany.mockImplementation(({ data }: { data: { status?: JobStatus } }) =>
          data.status === JobStatus.Failed ? Promise.reject(new Error('db down')) : Promise.resolve({ count: 1 }),
        );

        await expect(processor.process(makeJob())).rejects.toBeInstanceOf(NotAtDataGatewayError);
      });
    });

    // A worker that fails the row and stops before BullMQ records the failure
    // leaves the job to BullMQ's stalled-job check, which runs it again. A
    // fetch that succeeded then would import a game the import reported as
    // failed (#928).
    describe('an attempt run again after its row failed (#928)', () => {
      beforeEach(() => {
        db.job.updateMany.mockResolvedValue({ count: 0 });
      });

      it('fails without fetching when the row is Failed already', async () => {
        db.job.findUnique.mockResolvedValue({ status: JobStatus.Failed });

        const failure = await processor
          .process(makeJob({ attemptsMade: 2, attempts: 3 }), 'token-1')
          .catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(ImportAlreadyFailedError);
        expect(failure).toBeInstanceOf(UnrecoverableError);
        expect(gatewayRegistry.resolveWithFormats).not.toHaveBeenCalled();
        expect(fetchGame).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
      });

      it('leaves the failed row, its raw error and its events as the earlier attempt wrote them', async () => {
        db.job.findUnique.mockResolvedValue({ status: JobStatus.Failed });

        await processor.process(makeJob(), 'token-1').catch(() => undefined);
        await processor.onFailed(makeJob({ attemptsMade: 1 }), new ImportAlreadyFailedError('job-1'));

        // Only the Pending → Running transition, which found nothing to move.
        expect(db.job.updateMany).toHaveBeenCalledTimes(1);
        expect(events.emit).not.toHaveBeenCalled();
        expect(batchCompletion.checkAndEmit).not.toHaveBeenCalled();
      });

      it('fetches as a retry does when the row is still Running', async () => {
        const game = { title: 'Catan', externalId: 'ext-1' } as proto.GameData;
        fetchGame.mockReturnValue(of({ game }));

        await expect(processor.process(makeJob({ attemptsMade: 1 }), 'token-1')).resolves.toBe(game);

        expect(db.job.findUnique).toHaveBeenCalledWith({ where: { id: 'job-1' }, select: { status: true } });
      });
    });

    // Queueing a batch can fail after Redis took some of its jobs. The batch is
    // then deleted, and a job left behind must import nothing (#122).
    describe('a job whose row is gone (#122)', () => {
      beforeEach(() => {
        db.job.updateMany.mockResolvedValue({ count: 0 });
        db.job.findUnique.mockResolvedValue(null);
      });

      it('fetches nothing, is not retried, and says nothing about the DataGateway', async () => {
        const failure: unknown = await processor.process(makeJob(), 'token-1').catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(ImportJobGoneError);
        expect(failure).toBeInstanceOf(UnrecoverableError);
        expect(gatewayRegistry.resolveWithFormats).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
      });

      it('emits nothing when it fails', async () => {
        await processor.process(makeJob(), 'token-1').catch(() => undefined);
        await processor.onFailed(makeJob({ attemptsMade: 1 }), new ImportJobGoneError('job-1'));

        expect(events.emit).not.toHaveBeenCalled();
        expect(batchCompletion.checkAndEmit).not.toHaveBeenCalled();
      });
    });

    // BullMQ's stalled-job check queues a job again when its lock lapses, while
    // the attempt that lost it can still be running. That attempt's writes
    // would land over a newer attempt's (#928).
    describe('an attempt that lost its lock (#928)', () => {
      const lostLock = (job: Job<GameFetchJobPayload>) => {
        jest.mocked(job.extendLock).mockResolvedValue(0);
        return job;
      };

      it('does not fail the row when its failure would end the job', async () => {
        fetchGame.mockReturnValue(throwError(() => new Error('14 UNAVAILABLE')));
        const job = lostLock(makeJob({ attemptsMade: 4, attempts: 5 }));

        await expect(processor.process(job, 'token-1')).rejects.toThrow('14 UNAVAILABLE');

        expect(job.extendLock).toHaveBeenCalledWith('token-1', expect.any(Number));
        expect(db.job.updateMany).not.toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: JobStatus.Failed }) }),
        );
        expect(events.emit).not.toHaveBeenCalledWith(ImportJobFailedEvent.eventName, expect.anything());
      });

      it('does not save its throttle count over the newer attempt’s', async () => {
        fetchGame.mockReturnValue(throttledAnswer(30 * SECOND));
        const job = lostLock(makeJob({ throttle: { attempt: 0, throttledSince: NOW - HOUR, throttleCount: 2 } }));

        await processor.process(job, 'token-1').catch(() => undefined);

        expect(job.updateData).not.toHaveBeenCalled();
        // moveToDelayed refuses a stale token itself.
        expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 30 * SECOND, 'token-1');
      });

      it('writes nothing when the lock cannot be checked', async () => {
        fetchGame.mockReturnValue(throwError(() => new Error('14 UNAVAILABLE')));
        const job = makeJob({
          attemptsMade: 4,
          attempts: 5,
          throttle: { attempt: 4, throttledSince: NOW - HOUR, throttleCount: 2 },
        });
        jest.mocked(job.extendLock).mockRejectedValue(new Error('redis down'));

        await expect(processor.process(job, 'token-1')).rejects.toThrow('14 UNAVAILABLE');

        expect(job.updateData).not.toHaveBeenCalled();
        expect(db.job.updateMany).not.toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ status: JobStatus.Failed }) }),
        );
      });

      it('does not ask for the lock when an attempt has nothing to write', async () => {
        fetchGame.mockReturnValue(throwError(() => new Error('14 UNAVAILABLE')));
        const job = makeJob({ attemptsMade: 1, attempts: 5 });

        await expect(processor.process(job, 'token-1')).rejects.toThrow('14 UNAVAILABLE');

        expect(job.extendLock).not.toHaveBeenCalled();
      });
    });

    it('asks the gateway registry for the job’s DataGateway to fetch', async () => {
      fetchGame.mockReturnValue(of({ game: { title: 'Catan' } as proto.GameData }));

      await processor.process(makeJob());

      expect(gatewayRegistry.resolveWithFormats).toHaveBeenCalledWith('bgg', DataGatewayCapability.Fetch);
    });

    it('fails the job without fetching when the gateway registry refuses the DataGateway, and never counts that as a failure', async () => {
      gatewayRegistry.resolveWithFormats.mockRejectedValue(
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
        queueName: QueueNames.GatewayFetch,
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

    // BullMQ doesn't retry an unrecoverable failure, so the first attempt is the
    // last. Waiting for attemptsMade to reach attempts would leave the row
    // Running for good (#928).
    it('marks the row Failed with GATEWAY_THROTTLED when it gives up on its first attempt (#928)', async () => {
      await processor.onFailed(makeJob({ attemptsMade: 1, attempts: 3 }), new GatewayThrottledTooLongError('bgg', 24));

      expect(db.job.updateMany).toHaveBeenCalledWith({
        where: { id: 'job-1', status: { in: [JobStatus.Pending, JobStatus.Running] } },
        data: {
          status: JobStatus.Failed,
          error: expect.stringContaining('throttled'),
          result: {
            errorCode: 'GATEWAY_THROTTLED',
            error: 'The DataGateway stayed busy for too long. Try the import again later.',
          },
        },
      });
      expect(events.emit).toHaveBeenCalledWith(ImportJobFailedEvent.eventName, expect.any(ImportJobFailedEvent));
      expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
    });

    // Asking again for a missing game gets the same answer and spends the
    // upstream's budget: NOT_FOUND fails the row on its first attempt (#970).
    it('marks the row Failed with NOT_FOUND on its first attempt, which BullMQ does not retry', async () => {
      const error = new NotAtDataGatewayError(ImportEntity.Game, 'bgg', 'ext-1', 'nope');
      expect(error).toBeInstanceOf(UnrecoverableError);

      await processor.onFailed(makeJob({ attemptsMade: 1, attempts: 3 }), error);

      expect(db.job.updateMany).toHaveBeenCalledWith({
        where: { id: 'job-1', status: { in: [JobStatus.Pending, JobStatus.Running] } },
        data: {
          status: JobStatus.Failed,
          error: expect.stringContaining('ext-1'),
          result: { errorCode: 'NOT_FOUND', error: 'The DataGateway has nothing with this ID.' },
        },
      });
    });

    // The envelope rejections in ActorAwareWorkerHost.process are unrecoverable
    // too, and left their rows Running while attempts remained (#928).
    it('treats a missing envelope (UnrecoverableError) as final', async () => {
      await processor.onFailed(
        makeJob({ attemptsMade: 1, attempts: 3 }),
        new UnrecoverableError(`Job ${QueueNames.GatewayFetch}#1 missing __meta envelope`),
      );

      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: JobStatus.Failed }) }),
      );
    });

    it('treats an error that only carries the name UnrecoverableError as final, as BullMQ does', async () => {
      const error = Object.assign(new Error('from another copy of bullmq'), { name: 'UnrecoverableError' });

      await processor.onFailed(makeJob({ attemptsMade: 1, attempts: 3 }), error);

      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: JobStatus.Failed }) }),
      );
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
          result: { errorCode: 'GATEWAY_ERROR', error: 'Fetching from the DataGateway failed.' },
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
        result: { errorCode: 'GATEWAY_ERROR', error: 'Fetching from the DataGateway failed.' },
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
        queueName: QueueNames.GatewayFetch,
        data: wrapJobData({ ...payload, jobId: 'exp-job', origin: ImportJobOrigin.ChosenExpansion }, meta),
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
            result: { errorCode: 'GATEWAY_ERROR', error: 'Fetching from the DataGateway failed.' },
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
            error: 'Fetching from the DataGateway failed.',
          }),
        }),
      );
    });
  });
  describe('a batched fetch job (#928)', () => {
    const batchedPayload: BatchedFetchJobPayload = {
      gatewayId: 'bgg',
      correlationId: 'corr-1',
      initiatorType: InitiatorType.User,
      userId: 'user-7',
      games: [
        { jobId: 'job-1', batchId: 'batch-1', externalId: 'ext-1' },
        { jobId: 'job-2', batchId: 'batch-2', externalId: 'ext-2' },
      ],
    };
    const makeBatchedJob = (
      over: { attempts?: number; attemptsMade?: number; throttle?: ThrottleState } = {},
    ): Job<BatchedFetchJobPayload> =>
      ({
        name: JobNames.GamesFetch,
        id: '42',
        queueName: QueueNames.GatewayFetch,
        data: wrapJobData(over.throttle ? { ...batchedPayload, throttle: over.throttle } : batchedPayload, meta),
        attemptsMade: over.attemptsMade ?? 0,
        opts: { attempts: over.attempts ?? 3 },
        updateData: jest.fn().mockResolvedValue(undefined),
      }) as unknown as Job<BatchedFetchJobPayload>;

    // The retry's attempt number tells its throttles apart from this
    // attempt's, so there is no reset to write (#928).
    it('leaves the throttle count alone when the run fails other than in a throttle', async () => {
      batchedFetch.run.mockRejectedValue(new Error('14 UNAVAILABLE'));
      const job = makeBatchedJob({ throttle: { attempt: 0, throttledSince: NOW - 2 * HOUR, throttleCount: 4 } });

      await expect(processor.process(job, 'token-1')).rejects.toThrow('14 UNAVAILABLE');

      expect(job.updateData).not.toHaveBeenCalled();
    });

    // It has no parent to race, so its onFailed fails the rows of the games it
    // still holds, on its own.
    it('fails no row itself when its last attempt fails', async () => {
      batchedFetch.run.mockRejectedValue(new Error('14 UNAVAILABLE'));

      await expect(processor.process(makeBatchedJob({ attemptsMade: 2, attempts: 3 }), 'token-1')).rejects.toThrow(
        '14 UNAVAILABLE',
      );

      expect(db.job.updateMany).not.toHaveBeenCalled();
    });

    it('runs a batched fetch inside the actor scope, and fetches no single game', async () => {
      const job = makeBatchedJob();

      await expect(processor.process(job, 'token-1')).resolves.toBeUndefined();

      expect(batchedFetch.run).toHaveBeenCalledWith(job, 'token-1');
      expect(runWith).toHaveBeenCalledWith(
        expect.objectContaining({ actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' }),
        expect.any(Function),
      );
      expect(gatewayRegistry.resolveWithFormats).not.toHaveBeenCalled();
      expect(db.job.updateMany).not.toHaveBeenCalled();
    });

    it('fails no row while retries remain', async () => {
      await processor.onFailed(makeBatchedJob({ attemptsMade: 1, attempts: 3 }), new Error('14 UNAVAILABLE'));

      expect(db.job.updateMany).not.toHaveBeenCalled();
    });

    it("fails each game's row it still holds once its attempts are spent, inside the actor scope", async () => {
      await processor.onFailed(makeBatchedJob({ attemptsMade: 3, attempts: 3 }), new Error('14 UNAVAILABLE'));

      for (const jobId of ['job-1', 'job-2']) {
        expect(db.job.updateMany).toHaveBeenCalledWith({
          where: { id: jobId, status: { in: [JobStatus.Pending, JobStatus.Running] } },
          data: {
            status: JobStatus.Failed,
            error: '14 UNAVAILABLE',
            result: { errorCode: 'GATEWAY_ERROR', error: 'Fetching from the DataGateway failed.' },
          },
        });
      }

      expect(runWith).toHaveBeenCalledWith(
        expect.objectContaining({ actor: { kind: 'user', userId: 'user-7' } }),
        expect.any(Function),
      );
      expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
      expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-2');
      const failed = events.emit.mock.calls
        .filter(([name]) => name === ImportJobFailedEvent.eventName)
        .map(([, event]) => (event as ImportJobFailedEvent).subjectId);
      expect(failed).toEqual(['job-1', 'job-2']);
    });

    it("fails each game's row with GATEWAY_THROTTLED when it gives up on its first attempt", async () => {
      await processor.onFailed(
        makeBatchedJob({ attemptsMade: 1, attempts: 3 }),
        new GatewayThrottledTooLongError('bgg', 24),
      );

      expect(db.job.updateMany).toHaveBeenCalledTimes(2);
      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'job-2', status: { in: [JobStatus.Pending, JobStatus.Running] } },
          data: expect.objectContaining({ result: expect.objectContaining({ errorCode: 'GATEWAY_THROTTLED' }) }),
        }),
      );
    });

    // An envelope rejection is unrecoverable on any attempt; waiting for the
    // attempts to run out would leave every row Running for good.
    it("fails each game's row on an unrecoverable failure while attempts remain", async () => {
      await processor.onFailed(
        makeBatchedJob({ attemptsMade: 1, attempts: 3 }),
        new UnrecoverableError(`Job ${QueueNames.GatewayFetch}#42 missing __meta envelope`),
      );

      expect(db.job.updateMany).toHaveBeenCalledTimes(2);
      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'job-1', status: { in: [JobStatus.Pending, JobStatus.Running] } } }),
      );
    });

    // The job's data can still name a game handed off, after a crash between
    // adding its import job and narrowing, or a narrowing write that failed.
    // Its import job is about to complete the row; a Failed row would stop it.
    it('fails no row of a game an import job owns', async () => {
      batchedFetch.isHandedOff.mockImplementation(async (game: { jobId: string }) => game.jobId === 'job-1');

      await processor.onFailed(makeBatchedJob({ attemptsMade: 3, attempts: 3 }), new Error('14 UNAVAILABLE'));

      expect(db.job.updateMany).toHaveBeenCalledTimes(1);
      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'job-2', status: { in: [JobStatus.Pending, JobStatus.Running] } } }),
      );
    });

    // BullMQ emits `failed` only for the attempt that holds the lock, so a
    // LostLockError here means the lock check itself failed, such as on a Redis
    // error. No other attempt is coming, so skipping it would leave every row
    // Running for good.
    it('fails the rows when the last attempt could not check its lock', async () => {
      await processor.onFailed(
        makeBatchedJob({ attemptsMade: 3, attempts: 3 }),
        new LostLockError(JobNames.GamesFetch, '42'),
      );

      for (const jobId of ['job-1', 'job-2']) {
        expect(db.job.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: jobId, status: { in: [JobStatus.Pending, JobStatus.Running] } } }),
        );
      }
    });

    // One row's failed write must not leave the others Running.
    it("fails the other games' rows when one row's write throws", async () => {
      db.job.updateMany.mockRejectedValueOnce(new Error('connection reset'));

      await processor.onFailed(makeBatchedJob({ attemptsMade: 3, attempts: 3 }), new Error('14 UNAVAILABLE'));

      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'job-2', status: { in: [JobStatus.Pending, JobStatus.Running] } } }),
      );
    });
  });
});
