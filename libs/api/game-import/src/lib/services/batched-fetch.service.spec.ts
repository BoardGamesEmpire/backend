import type { DatabaseService } from '@bge/database';
import { DataGatewayCapability, InitiatorType, JobStatus, LanguageCodeFormat } from '@bge/database';
import type { GatewayRegistryService } from '@bge/gateway-registry';
import { GatewayRoutingRefusedError } from '@bge/gateway-registry';
import type { SearchLanguageFormats, SearchLanguageService } from '@bge/language';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { extractJobMeta, wrapJobData } from '@bge/queue-actor-context';
import { WebhookEventType } from '@bge/webhooks';
import * as proto from '@boardgamesempire/proto-gateway';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { FlowJob, FlowProducer, Job, Queue } from 'bullmq';
import { DelayedError } from 'bullmq';
import { concat, from, of, throwError } from 'rxjs';
import { JobNames, QueueNames } from '../constants/queue.constants';
import { ImportJobStartedEvent } from '../events/import.events';
import type { BatchedFetchGame, BatchedFetchJobPayload } from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import { GatewayFetchFailedError } from '../utils/gateway-fetch-failed.error';
import { GatewayThrottledTooLongError } from '../utils/gateway-throttled-too-long.error';
import { LostLockError } from '../utils/lost-lock.error';
import { NotAtDataGatewayError } from '../utils/not-at-data-gateway.error';
import { BatchedFetchService } from './batched-fetch.service';
import type { FetchJobFailureService } from './fetch-job-failure.service';

describe('BatchedFetchService (#928)', () => {
  let service: BatchedFetchService;
  let db: { job: { findUnique: jest.Mock; updateMany: jest.Mock }; systemSetting: { findUnique: jest.Mock } };
  let gatewayRegistry: { reportFailure: jest.Mock; reportSuccess: jest.Mock; resolveWithFormats: jest.Mock };
  let events: { emit: jest.Mock };
  let failure: { fail: jest.Mock };
  let importQueue: { add: jest.Mock; getJob: jest.Mock };
  let flowProducer: { addBulk: jest.Mock };
  let fetchGames: jest.Mock;
  let translate: jest.Mock;

  const NOW = 1_800_000_000_000;
  const SECOND = 1000;
  const HOUR = 3_600 * SECOND;

  const languageFormats: SearchLanguageFormats = {
    acceptedLanguageCodeFormats: [LanguageCodeFormat.Name],
    passthroughSearchLanguage: null,
  };

  const meta: JobActorMeta = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };
  const game = (n: number): BatchedFetchGame => ({ jobId: `job-${n}`, batchId: `batch-${n}`, externalId: `ext-${n}` });
  const payload = (over: Partial<BatchedFetchJobPayload> = {}): BatchedFetchJobPayload => ({
    gatewayId: 'bgg',
    correlationId: 'corr-1',
    searchLanguage: 'en',
    initiatorType: InitiatorType.User,
    userId: 'user-7',
    games: [game(1), game(2), game(3)],
    ...over,
  });

  const makeJob = (over: Partial<BatchedFetchJobPayload> = {}): Job<BatchedFetchJobPayload> => {
    const job = {
      name: JobNames.GamesFetch,
      id: '42',
      queueName: QueueNames.GatewayFetch,
      data: wrapJobData(payload(over), meta),
      attemptsMade: 0,
      opts: { attempts: 3 },
      moveToDelayed: jest.fn().mockResolvedValue(undefined),
      extendLock: jest.fn().mockResolvedValue(1),
      updateData: jest.fn(),
    };
    // BullMQ's updateData replaces the job's data in place too.
    job.updateData.mockImplementation(async (data: BatchedFetchJobPayload) => {
      job.data = data as typeof job.data;
    });
    return job as unknown as Job<BatchedFetchJobPayload>;
  };

  const found = (externalId: string): proto.FetchGamesResponse => ({
    correlationId: 'corr-1',
    externalId,
    status: proto.ResultStatus.RESULT_STATUS_RESULT,
    game: { externalId, title: `Game ${externalId}` } as proto.GameData,
  });
  const notFound = (externalId: string): proto.FetchGamesResponse => ({
    correlationId: 'corr-1',
    externalId,
    status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
  });
  const throttled = (externalId: string, retryAfterMs?: number): proto.FetchGamesResponse => ({
    correlationId: 'corr-1',
    externalId,
    status: proto.ResultStatus.RESULT_STATUS_RATE_LIMITED,
    retryAfterMs,
  });
  const errored = (externalId: string): proto.FetchGamesResponse => ({
    correlationId: 'corr-1',
    externalId,
    status: proto.ResultStatus.RESULT_STATUS_ERROR,
    message: 'mapper threw',
  });

  const games = (job: Job<BatchedFetchJobPayload>) => job.data.games.map(({ externalId }) => externalId);

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    db = {
      job: {
        findUnique: jest.fn().mockResolvedValue({ status: JobStatus.Running }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      systemSetting: { findUnique: jest.fn().mockResolvedValue({ gatewayThrottleMaxWaitHours: 24 }) },
    };
    fetchGames = jest.fn();
    gatewayRegistry = {
      resolveWithFormats: jest.fn().mockResolvedValue({ driver: { fetchGames }, contentFormat: null, languageFormats }),
      reportSuccess: jest.fn(),
      reportFailure: jest.fn().mockResolvedValue(undefined),
    };
    events = { emit: jest.fn() };
    failure = { fail: jest.fn().mockResolvedValue(undefined) };
    importQueue = { add: jest.fn().mockResolvedValue(undefined), getJob: jest.fn().mockResolvedValue(undefined) };
    flowProducer = { addBulk: jest.fn().mockResolvedValue(undefined) };

    // Sends every language as it came, unless a test translates it.
    translate = jest.fn(async (_gatewayId: string, searchLanguage: string | undefined) => searchLanguage);

    service = new BatchedFetchService(
      db as unknown as DatabaseService,
      gatewayRegistry as unknown as GatewayRegistryService,
      events as unknown as EventEmitter2,
      failure as unknown as FetchJobFailureService,
      { translate } as unknown as SearchLanguageService,
      importQueue as unknown as Queue,
      flowProducer as unknown as FlowProducer,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it("moves each game's row Pending → Running and emits its started events once", async () => {
    fetchGames.mockReturnValue(from([found('ext-1'), found('ext-2'), found('ext-3')]));
    // ext-2's row is already Running: an earlier run started it.
    db.job.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    await service.run(makeJob(), 'token-1');

    for (const jobId of ['job-1', 'job-2', 'job-3']) {
      expect(db.job.updateMany).toHaveBeenCalledWith({
        where: { id: jobId, status: JobStatus.Pending },
        data: { status: JobStatus.Running, startedAt: expect.any(Date), bullmqJobId: '42' },
      });
    }

    const started = events.emit.mock.calls
      .filter(([name]) => name === ImportJobStartedEvent.eventName)
      .map(([, event]) => (event as ImportJobStartedEvent).subjectId);
    expect(started).toEqual(['job-1', 'job-3']);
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
  });

  it('asks the gateway registry for a DataGateway that fetches many games, and fetches them as background', async () => {
    fetchGames.mockReturnValue(from([found('ext-1'), found('ext-2'), found('ext-3')]));

    await service.run(makeJob(), 'token-1');

    expect(gatewayRegistry.resolveWithFormats).toHaveBeenCalledWith('bgg', DataGatewayCapability.FetchGames);
    expect(fetchGames).toHaveBeenCalledWith({
      correlationId: 'corr-1',
      externalIds: ['ext-1', 'ext-2', 'ext-3'],
      searchLanguage: 'en',
      trafficClass: proto.TrafficClass.TRAFFIC_CLASS_BACKGROUND,
    });
  });

  it("sends the DataGateway the job's language in a code it accepts (#39)", async () => {
    translate.mockResolvedValue('German');
    fetchGames.mockReturnValue(from([found('ext-1'), found('ext-2'), found('ext-3')]));

    await service.run(makeJob({ searchLanguage: 'de' }), 'token-1');

    expect(translate).toHaveBeenCalledWith('bgg', 'de', languageFormats);
    expect(fetchGames).toHaveBeenCalledWith(expect.objectContaining({ searchLanguage: 'German' }));
  });

  // An import never defaults a language: one that names none asks in none.
  it('sends no language for a job that names none (#39)', async () => {
    fetchGames.mockReturnValue(from([found('ext-1'), found('ext-2'), found('ext-3')]));

    await service.run(makeJob({ searchLanguage: undefined }), 'token-1');

    expect(fetchGames).toHaveBeenCalledTimes(1);
    expect(fetchGames.mock.calls[0][0].searchLanguage).toBeUndefined();
  });

  // Each single fetch translates the language itself, and 'German' is no
  // language tag, so a translated one would be sent as none.
  it('hands on the language tag, not its translation, when a batch falls back to single fetches (#39)', async () => {
    translate.mockResolvedValue('German');
    fetchGames.mockReturnValue(
      throwError(() => new GatewayRoutingRefusedError('bgg', 'switched_off', DataGatewayCapability.FetchGames)),
    );

    await service.run(makeJob({ searchLanguage: 'de' }), 'token-1');

    expect(fetchGames).toHaveBeenCalledWith(expect.objectContaining({ searchLanguage: 'German' }));
    const [flows] = flowProducer.addBulk.mock.calls[0] as [FlowJob[]];
    expect(flows).toHaveLength(3);
    for (const flow of flows) {
      expect(flow.data).toMatchObject({ searchLanguage: 'de' });
      expect(flow.children?.[0].data).toMatchObject({ searchLanguage: 'de' });
    }
  });

  describe('a DataGateway that no longer fetches many games', () => {
    // The DataGateway declared FetchGames when the games were enqueued, and no
    // longer does: an interview dropped it, or an admin switched it off. Each
    // game is imported the ordinary way instead of failing.
    it('falls back to one ordinary flow per game, and reports nothing', async () => {
      gatewayRegistry.resolveWithFormats.mockRejectedValue(
        new GatewayRoutingRefusedError('bgg', 'not_declared', DataGatewayCapability.FetchGames),
      );

      await expect(service.run(makeJob({ background: true }), 'token-1')).resolves.toBeUndefined();

      expect(fetchGames).not.toHaveBeenCalled();
      expect(flowProducer.addBulk).toHaveBeenCalledTimes(1);
      const [flows] = flowProducer.addBulk.mock.calls[0];
      expect(flows).toHaveLength(3);
      expect(flows[0]).toMatchObject({
        name: JobNames.GameImport,
        queueName: QueueNames.GamesImport,
        opts: { jobId: 'job-1', priority: 10 },
        data: {
          jobId: 'job-1',
          batchId: 'batch-1',
          externalId: 'ext-1',
          gatewayId: 'bgg',
          correlationId: 'corr-1',
          searchLanguage: 'en',
          background: true,
          initiatorType: InitiatorType.User,
          userId: 'user-7',
          origin: ImportJobOrigin.Requested,
        },
        children: [{ name: JobNames.GameFetch, queueName: QueueNames.GatewayFetch, opts: { jobId: 'job-1' } }],
      });
      expect(extractJobMeta(flows[0].data)).toEqual(meta);
      expect(flows.map((flow: { opts: { jobId: string } }) => flow.opts.jobId)).toEqual(['job-1', 'job-2', 'job-3']);
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
      expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
      expect(failure.fail).not.toHaveBeenCalled();
    });

    // The process the call was relayed to can refuse it after this process's
    // routing decision passed (#1083). The answers that came stand.
    it('falls back for the games still unanswered when the call is refused mid-stream', async () => {
      const refusal = new GatewayRoutingRefusedError('bgg', 'switched_off', DataGatewayCapability.FetchGames);
      fetchGames.mockReturnValue(
        concat(
          of(found('ext-1')),
          throwError(() => refusal),
        ),
      );

      await expect(service.run(makeJob(), 'token-1')).resolves.toBeUndefined();

      expect(importQueue.add).toHaveBeenCalledTimes(1);
      const [flows] = flowProducer.addBulk.mock.calls[0];
      expect(flows.map((flow: { opts: { jobId: string } }) => flow.opts.jobId)).toEqual(['job-2', 'job-3']);
      expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
    });

    // A retry after a failed addBulk must not add a handed-off game's import
    // job again, so the job holds only the games left before it falls back.
    it('narrows the job to the games left before it falls back', async () => {
      const refusal = new GatewayRoutingRefusedError('bgg', 'switched_off', DataGatewayCapability.FetchGames);
      fetchGames.mockReturnValue(
        concat(
          of(found('ext-1')),
          throwError(() => refusal),
        ),
      );
      const redisDown = new Error('Connection is closed.');
      flowProducer.addBulk.mockRejectedValue(redisDown);
      const job = makeJob();

      await expect(service.run(job, 'token-1')).rejects.toBe(redisDown);

      expect(games(job)).toEqual(['ext-2', 'ext-3']);
      expect(extractJobMeta(job.data)).toEqual(meta);
    });

    // The job was grouped by the limit the DataGateway declared when it was
    // enqueued. Lowered since (IGDB_FETCH_GAMES_MAX_IDS), the driver refuses
    // the call as too many ids: no fault of the DataGateway, so it never
    // counts toward auto-disable.
    it('falls back for the games still unanswered when the call is refused as too many ids', async () => {
      const tooMany = Object.assign(new Error('FetchGames takes at most 20 distinct external ids'), { code: 3 });
      fetchGames.mockReturnValue(throwError(() => tooMany));
      const job = makeJob();

      await expect(service.run(job, 'token-1')).resolves.toBeUndefined();

      const [flows] = flowProducer.addBulk.mock.calls[0];
      expect(flows.map((flow: { opts: { jobId: string } }) => flow.opts.jobId)).toEqual(['job-1', 'job-2', 'job-3']);
      expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
      expect(failure.fail).not.toHaveBeenCalled();
    });
  });

  it('hands each game answered to its own import job, with the game in its payload', async () => {
    fetchGames.mockReturnValue(from([found('ext-2'), found('ext-1'), found('ext-3')]));

    await service.run(makeJob({ background: true }), 'token-1');

    expect(importQueue.add).toHaveBeenCalledTimes(3);
    const call = importQueue.add.mock.calls.find(([, data]) => data.jobId === 'job-1');
    expect(call).toBeDefined();
    const [name, data, opts] = call!;
    expect(name).toBe(JobNames.GameImport);
    expect(data).toMatchObject({
      jobId: 'job-1',
      batchId: 'batch-1',
      externalId: 'ext-1',
      gatewayId: 'bgg',
      correlationId: 'corr-1',
      searchLanguage: 'en',
      background: true,
      initiatorType: InitiatorType.User,
      userId: 'user-7',
      origin: ImportJobOrigin.Requested,
      gameData: { externalId: 'ext-1', title: 'Game ext-1' },
    });
    // The batched fetch's own envelope, so the import runs as the same actor.
    expect(extractJobMeta(data)).toEqual(meta);
    expect(opts).toEqual({
      jobId: 'job-1',
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 500 },
      priority: 10,
    });
  });

  // Its import job spawns them, so a game that lost them would import alone (#122).
  describe('a game with chosen expansions (#122)', () => {
    const withExpansions = { ...game(1), expansionExternalIds: ['exp-1', 'exp-2'] };

    it('hands them to its import job with the game', async () => {
      fetchGames.mockReturnValue(of(found('ext-1')));

      await service.run(makeJob({ games: [withExpansions] }), 'token-1');

      expect(importQueue.add.mock.calls[0][1]).toMatchObject({ expansionExternalIds: ['exp-1', 'exp-2'] });
    });

    it('keeps them on the ordinary flow it falls back to', async () => {
      gatewayRegistry.resolveWithFormats.mockRejectedValue(
        new GatewayRoutingRefusedError('bgg', 'not_declared', DataGatewayCapability.FetchGames),
      );

      await service.run(makeJob({ games: [withExpansions] }), 'token-1');

      const [flow] = flowProducer.addBulk.mock.calls[0][0] as FlowJob[];
      expect(flow.data).toMatchObject({ expansionExternalIds: ['exp-1', 'exp-2'] });
    });
  });

  // Its batch was deleted because queueing it failed part way (#122).
  it('does not fetch a game whose row is gone', async () => {
    db.job.updateMany.mockResolvedValue({ count: 0 });
    db.job.findUnique.mockResolvedValue(null);

    await service.run(makeJob(), 'token-1');

    expect(fetchGames).not.toHaveBeenCalled();
    expect(failure.fail).not.toHaveBeenCalled();
    expect(importQueue.add).not.toHaveBeenCalled();
  });

  it('adds a user-started import job with no priority', async () => {
    fetchGames.mockReturnValue(from([found('ext-1'), found('ext-2'), found('ext-3')]));

    await service.run(makeJob(), 'token-1');

    for (const [, , opts] of importQueue.add.mock.calls) {
      expect(opts).not.toHaveProperty('priority');
    }
  });

  it('reports success once every game is answered', async () => {
    fetchGames.mockReturnValue(from([found('ext-1'), found('ext-2'), found('ext-3')]));
    const job = makeJob();

    await expect(service.run(job, 'token-1')).resolves.toBeUndefined();

    expect(gatewayRegistry.reportSuccess).toHaveBeenCalledWith('bgg');
    expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
    expect(job.updateData).not.toHaveBeenCalled();
  });

  // A missing game is a healthy answer: counting it toward auto-disable would
  // let a few bad ids disable a healthy DataGateway (#970).
  it('fails a game answered not found with NOT_FOUND, and counts the call healthy', async () => {
    fetchGames.mockReturnValue(from([found('ext-1'), notFound('ext-2'), found('ext-3')]));

    await service.run(makeJob(), 'token-1');

    expect(failure.fail).toHaveBeenCalledTimes(1);
    const [context, error] = failure.fail.mock.calls[0];
    expect(context).toEqual({
      jobId: 'job-2',
      batchId: 'batch-2',
      entity: 'game',
      gatewayId: 'bgg',
      externalId: 'ext-2',
      origin: ImportJobOrigin.Requested,
    });
    expect(error).toBeInstanceOf(NotAtDataGatewayError);
    expect(importQueue.add).toHaveBeenCalledTimes(2);
    expect(gatewayRegistry.reportSuccess).toHaveBeenCalledWith('bgg');
    expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
  });

  describe('a stream that errors', () => {
    // The answers already sent stand; an id with none is asked for again on
    // BullMQ's retry. The job holds only those, so a retry never adds an
    // import job twice or fails a row again.
    it('keeps the unanswered games, reports the failure once, and fails for a retry', async () => {
      const outage = new Error('14 UNAVAILABLE');
      fetchGames.mockReturnValue(
        concat(
          from([found('ext-1'), notFound('ext-2')]),
          throwError(() => outage),
        ),
      );
      const job = makeJob();

      await expect(service.run(job, 'token-1')).rejects.toBe(outage);

      expect(importQueue.add).toHaveBeenCalledTimes(1);
      expect(failure.fail).toHaveBeenCalledTimes(1);
      expect(games(job)).toEqual(['ext-3']);
      expect(extractJobMeta(job.data)).toEqual(meta);
      expect(gatewayRegistry.reportFailure).toHaveBeenCalledTimes(1);
      expect(gatewayRegistry.reportFailure).toHaveBeenCalledWith('bgg', outage);
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    // A stream that ends without answering every id broke the FetchGames
    // contract: the DataGateway failed the call, it wasn't throttled.
    // The call failed, so it counts toward auto-disable, but every game was
    // answered: none is left to retry, and the job completes.
    it('reports the failure of a stream that errors after answering every game, and completes', async () => {
      const outage = new Error('14 UNAVAILABLE');
      fetchGames.mockReturnValue(
        concat(
          from([found('ext-1'), notFound('ext-2'), found('ext-3')]),
          throwError(() => outage),
        ),
      );
      const job = makeJob();

      await expect(service.run(job, 'token-1')).resolves.toBeUndefined();

      expect(importQueue.add).toHaveBeenCalledTimes(2);
      expect(gatewayRegistry.reportFailure).toHaveBeenCalledWith('bgg', outage);
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
    });

    it('reads a stream that completes with games unanswered as a failed call', async () => {
      fetchGames.mockReturnValue(of(found('ext-1')));
      const job = makeJob();

      const failed = await service.run(job, 'token-1').catch((err: unknown) => err);

      expect(failed).toBeInstanceOf(Error);
      expect(failed).not.toBeInstanceOf(DelayedError);
      expect(games(job)).toEqual(['ext-2', 'ext-3']);
      expect(gatewayRegistry.reportFailure).toHaveBeenCalledTimes(1);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });
  });

  // A DataGateway answers ERROR for one id it couldn't read, such as a game
  // its mapper threw on, and still answers the others. ERROR means the call
  // failed for that game, never that the game is missing (#970).
  describe('a game answered ERROR', () => {
    it('keeps the game for a retry, never fails it not found, and reports the failure once', async () => {
      fetchGames.mockReturnValue(from([errored('ext-1'), found('ext-2'), errored('ext-3')]));
      const job = makeJob();

      const failed = await service.run(job, 'token-1').catch((err: unknown) => err);

      expect(failed).toBeInstanceOf(GatewayFetchFailedError);
      expect(failure.fail).not.toHaveBeenCalled();
      expect(importQueue.add).toHaveBeenCalledTimes(1);
      expect(games(job)).toEqual(['ext-1', 'ext-3']);
      expect(gatewayRegistry.reportFailure).toHaveBeenCalledTimes(1);
      expect(gatewayRegistry.reportFailure).toHaveBeenCalledWith('bgg', failed);
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
    });
  });

  describe('throttled games (#928)', () => {
    it('delays the job until the longest wait asked for, holding only the throttled games, and reports nothing', async () => {
      fetchGames.mockReturnValue(
        from([throttled('ext-1', 30 * SECOND), found('ext-2'), throttled('ext-3', 90 * SECOND)]),
      );
      const job = makeJob();

      const failed = await service.run(job, 'token-1').catch((err: unknown) => err);

      expect(failed).toBeInstanceOf(DelayedError);
      expect(importQueue.add).toHaveBeenCalledTimes(1);
      expect(games(job)).toEqual(['ext-1', 'ext-3']);
      expect(job.data.throttle).toEqual({ attempt: 0, throttledSince: NOW, throttleCount: 1 });
      expect(extractJobMeta(job.data)).toEqual(meta);
      expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 90 * SECOND, 'token-1');
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
      expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
    });

    it('backs off from 5 seconds when no throttled game names a wait', async () => {
      fetchGames.mockReturnValue(from([throttled('ext-1'), throttled('ext-2'), throttled('ext-3')]));
      const job = makeJob();

      await service.run(job, 'token-1').catch(() => undefined);

      expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 5 * SECOND, 'token-1');
    });

    it('keeps when the first throttle came, and counts the throttles in a row', async () => {
      fetchGames.mockReturnValue(from([throttled('ext-1', 30 * SECOND)]));
      const job = makeJob({
        games: [game(1)],
        throttle: { attempt: 0, throttledSince: NOW - 2 * HOUR, throttleCount: 4 },
      });

      await service.run(job, 'token-1').catch(() => undefined);

      expect(job.data.throttle).toEqual({ attempt: 0, throttledSince: NOW - 2 * HOUR, throttleCount: 5 });
    });

    // A failed attempt that BullMQ retried ended the run of throttles. The
    // retry's attempt number tells it apart, so nothing had to reset the
    // count, and an attempt that lost its lock has no reset to write over a
    // newer one's.
    it('starts the count again on a later attempt', async () => {
      fetchGames.mockReturnValue(from([throttled('ext-1', 30 * SECOND)]));
      const job = makeJob({
        games: [game(1)],
        throttle: { attempt: 0, throttledSince: NOW - 2 * HOUR, throttleCount: 4 },
      });
      Object.assign(job, { attemptsMade: 1 });

      await service.run(job, 'token-1').catch(() => undefined);

      expect(job.data.throttle).toEqual({ attempt: 1, throttledSince: NOW, throttleCount: 1 });
    });

    // The lapsed attempt's data would write over the games and count of the
    // attempt BullMQ started in its place.
    it('saves nothing to the job when the attempt lost its lock, and still moves it to delayed', async () => {
      fetchGames.mockReturnValue(from([throttled('ext-1', 30 * SECOND), throttled('ext-2'), throttled('ext-3')]));
      const job = makeJob();
      // Held when the answers came, lapsed by the time the job delays.
      jest.mocked(job.extendLock).mockResolvedValueOnce(1).mockResolvedValue(0);

      await expect(service.run(job, 'token-1')).rejects.toBeInstanceOf(DelayedError);

      expect(job.updateData).not.toHaveBeenCalled();
      expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 30 * SECOND, 'token-1');
    });

    // A count that outlived an answered call grew the next backoff and kept the
    // give-up clock from a throttle the upstream had since recovered from.
    it('starts the count again when the call settled a game', async () => {
      fetchGames.mockReturnValue(from([found('ext-1'), throttled('ext-2')]));
      const job = makeJob({
        games: [game(1), game(2)],
        throttle: { attempt: 0, throttledSince: NOW - 2 * HOUR, throttleCount: 4 },
      });

      await expect(service.run(job, 'token-1')).rejects.toBeInstanceOf(DelayedError);

      expect(job.data.throttle).toEqual({ attempt: 0, throttledSince: NOW, throttleCount: 1 });
      expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 5 * SECOND, 'token-1');
    });

    // One call can be throttled for some games and fail for others: the
    // BoardGameGeek driver asks for things and RPG lines apart (#1575). A retry
    // comes within seconds, so without the wait a game that was only throttled
    // would run out of attempts inside the time it was asked to wait.
    describe('in a call that also failed (#1575)', () => {
      const outage = new Error('14 UNAVAILABLE');
      const throttledThenOutage = (retryAfterMs: number) =>
        concat(
          of(throttled('ext-1', retryAfterMs)),
          throwError(() => outage),
        );

      it('waits rather than spend an attempt when the stream errors, keeps every game left, and reports the failure', async () => {
        fetchGames.mockReturnValue(throttledThenOutage(60 * SECOND));
        const job = makeJob();

        await expect(service.run(job, 'token-1')).rejects.toBeInstanceOf(DelayedError);

        expect(games(job)).toEqual(['ext-1', 'ext-2', 'ext-3']);
        expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 60 * SECOND, 'token-1');
        expect(failure.fail).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportFailure).toHaveBeenCalledTimes(1);
        expect(gatewayRegistry.reportFailure).toHaveBeenCalledWith('bgg', outage);
        expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
      });

      it('waits when another game was answered ERROR, and reports the failure', async () => {
        fetchGames.mockReturnValue(from([throttled('ext-1', 60 * SECOND), errored('ext-2'), found('ext-3')]));
        const job = makeJob();

        await expect(service.run(job, 'token-1')).rejects.toBeInstanceOf(DelayedError);

        expect(games(job)).toEqual(['ext-1', 'ext-2']);
        expect(job.moveToDelayed).toHaveBeenCalledWith(NOW + 60 * SECOND, 'token-1');
        expect(gatewayRegistry.reportFailure).toHaveBeenCalledTimes(1);
        expect(gatewayRegistry.reportFailure).toHaveBeenCalledWith('bgg', expect.any(GatewayFetchFailedError));
      });

      it('spends an attempt once no game left is throttled', async () => {
        fetchGames.mockReturnValueOnce(throttledThenOutage(60 * SECOND)).mockReturnValueOnce(
          concat(
            of(found('ext-1')),
            throwError(() => outage),
          ),
        );
        const job = makeJob();

        await expect(service.run(job, 'token-1')).rejects.toBeInstanceOf(DelayedError);
        await expect(service.run(job, 'token-1')).rejects.toBe(outage);

        expect(games(job)).toEqual(['ext-2', 'ext-3']);
        expect(job.moveToDelayed).toHaveBeenCalledTimes(1);
      });

      // Giving up is final, and would fail the games that were never throttled
      // without the retries they are due.
      it('fails for a retry, not finally, when the wait would pass the longest throttled wait', async () => {
        db.systemSetting.findUnique.mockResolvedValue({ gatewayThrottleMaxWaitHours: 1 });
        fetchGames.mockReturnValue(throttledThenOutage(2 * HOUR));
        const job = makeJob();

        await expect(service.run(job, 'token-1')).rejects.toBe(outage);

        expect(games(job)).toEqual(['ext-1', 'ext-2', 'ext-3']);
        expect(job.moveToDelayed).not.toHaveBeenCalled();
        expect(gatewayRegistry.reportFailure).toHaveBeenCalledTimes(1);
      });
    });

    // The job fails with no retry, and its `failed` handler fails the games it
    // still holds: never one it already handed off.
    it('gives up past the longest throttled wait, holding only the throttled games', async () => {
      db.systemSetting.findUnique.mockResolvedValue({ gatewayThrottleMaxWaitHours: 1 });
      fetchGames.mockReturnValue(from([found('ext-1'), throttled('ext-2', 2 * HOUR), throttled('ext-3')]));
      const job = makeJob();

      const failed = await service.run(job, 'token-1').catch((err: unknown) => err);

      expect(failed).toBeInstanceOf(GatewayThrottledTooLongError);
      expect(games(job)).toEqual(['ext-2', 'ext-3']);
      expect(job.moveToDelayed).not.toHaveBeenCalled();
      expect(gatewayRegistry.reportSuccess).not.toHaveBeenCalled();
      expect(gatewayRegistry.reportFailure).not.toHaveBeenCalled();
    });
  });

  // The job's retry, or its `failed` handler, must never touch a game already
  // handed to its import job.
  it('narrows the job to the games not yet handed off when adding an import job throws', async () => {
    const redisDown = new Error('Connection is closed.');
    fetchGames.mockReturnValue(from([found('ext-1'), found('ext-2'), found('ext-3')]));
    importQueue.add.mockResolvedValueOnce(undefined).mockRejectedValueOnce(redisDown);
    const job = makeJob();

    await expect(service.run(job, 'token-1')).rejects.toBe(redisDown);

    expect(games(job)).toEqual(['ext-2', 'ext-3']);
    expect(extractJobMeta(job.data)).toEqual(meta);
  });

  // On a retry the job holds only the games the last run left.
  it('asks only for the games the job still holds', async () => {
    fetchGames.mockReturnValue(of(found('ext-3')));

    await service.run(makeJob({ games: [game(3)] }), 'token-1');

    expect(fetchGames).toHaveBeenCalledWith(expect.objectContaining({ externalIds: ['ext-3'] }));
    expect(importQueue.add).toHaveBeenCalledTimes(1);
  });

  describe('games the job no longer holds (#928)', () => {
    // An earlier attempt handed the game off, or failed it, then stopped
    // before narrowing. Fetching it again could fail a row its import job is
    // about to complete, or import a game the user was told had failed.
    it('drops a game an import job owns, or whose row is no longer Running, before the call', async () => {
      db.job.updateMany.mockResolvedValue({ count: 0 });
      db.job.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
        status: where.id === 'job-2' ? JobStatus.Failed : JobStatus.Running,
      }));
      importQueue.getJob.mockImplementation(async (jobId: string) => (jobId === 'job-1' ? { id: jobId } : undefined));
      fetchGames.mockReturnValue(of(found('ext-3')));
      const job = makeJob();

      await service.run(job, 'token-1');

      expect(fetchGames).toHaveBeenCalledWith(expect.objectContaining({ externalIds: ['ext-3'] }));
      expect(games(job)).toEqual(['ext-3']);
      expect(extractJobMeta(job.data)).toEqual(meta);
      expect(importQueue.add).toHaveBeenCalledTimes(1);
    });

    it('completes without a call when it holds no game', async () => {
      importQueue.getJob.mockResolvedValue({ id: 'any' });
      const job = makeJob();

      await expect(service.run(job, 'token-1')).resolves.toBeUndefined();

      expect(gatewayRegistry.resolveWithFormats).not.toHaveBeenCalled();
      expect(fetchGames).not.toHaveBeenCalled();
      expect(games(job)).toEqual([]);
    });

    // The settings read comes after the hand-off. Were the job not narrowed
    // first, its `failed` handler would fail the row of a game its import job
    // is about to complete.
    it('narrows the job before reading the longest throttled wait', async () => {
      const dbDown = new Error('connection reset');
      db.systemSetting.findUnique.mockRejectedValue(dbDown);
      fetchGames.mockReturnValue(from([found('ext-1'), throttled('ext-2')]));
      const job = makeJob({ games: [game(1), game(2)] });

      await expect(service.run(job, 'token-1')).rejects.toBe(dbDown);

      expect(importQueue.add).toHaveBeenCalledTimes(1);
      expect(games(job)).toEqual(['ext-2']);
    });
  });

  // BullMQ's stalled-job check queued the job again: the attempt that holds
  // the lock asks for the games again, and acts on its own answers.
  describe('an attempt that lost its lock (#928)', () => {
    it('acts on none of its answers and writes nothing', async () => {
      fetchGames.mockReturnValue(from([found('ext-1'), notFound('ext-2'), throttled('ext-3')]));
      const job = makeJob();
      jest.mocked(job.extendLock).mockResolvedValue(0);

      await expect(service.run(job, 'token-1')).rejects.toBeInstanceOf(LostLockError);

      expect(importQueue.add).not.toHaveBeenCalled();
      expect(failure.fail).not.toHaveBeenCalled();
      expect(job.updateData).not.toHaveBeenCalled();
      expect(job.moveToDelayed).not.toHaveBeenCalled();
    });

    it('leaves the games alone when it finds the lock gone before narrowing', async () => {
      importQueue.getJob.mockImplementation(async (jobId: string) => (jobId === 'job-1' ? { id: jobId } : undefined));
      const job = makeJob();
      jest.mocked(job.extendLock).mockResolvedValue(0);

      await expect(service.run(job, 'token-1')).rejects.toBeInstanceOf(LostLockError);

      expect(job.updateData).not.toHaveBeenCalled();
      expect(fetchGames).not.toHaveBeenCalled();
    });

    // The newer attempt can have handed the games off already. An ordinary
    // flow added over a running import job gives it a fetch child to wait for,
    // and BullMQ then fails the import for its pending dependency.
    it('adds no ordinary flow when the DataGateway is refused', async () => {
      gatewayRegistry.resolveWithFormats.mockRejectedValue(
        new GatewayRoutingRefusedError('bgg', 'not_declared', DataGatewayCapability.FetchGames),
      );
      const job = makeJob();
      jest.mocked(job.extendLock).mockResolvedValue(0);

      await expect(service.run(job, 'token-1')).rejects.toBeInstanceOf(LostLockError);

      expect(flowProducer.addBulk).not.toHaveBeenCalled();
    });
  });
});
