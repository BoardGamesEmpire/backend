import type { DatabaseService } from '@bge/database';
import { ContentFormat, InitiatorType, JobStatus, ResourceType } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { wrapJobData } from '@bge/queue-actor-context';
import { WebhookEventType } from '@bge/webhooks';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import type { Job } from 'bullmq';
import { UnrecoverableError } from 'bullmq';
import { JobNames } from '../constants/queue.constants';
import { ImportJobCompletedEvent, ImportJobFailedEvent } from '../events/import.events';
import type { GameImportJobPayload, ImportJobResult } from '../interfaces/import-job.interface';
import { ImportEntity, ImportJobOrigin } from '../interfaces/import-job.interface';
import type { BaseGameLinkService } from '../services/base-game-link.service';
import type { ImportBatchCompletionService } from '../services/batch-completion.service';
import type { ExpansionSpawnerService } from '../services/expansion-spawner.service';
import type { GameUpsertService } from '../services/game.service';
import { extractGameDataFromChildren } from '../utils/extract-game-data';
import { ImportJobGoneError } from '../utils/import-job-gone.error';
import { GameImportProcessor } from './game-import.processor';
import type { ProductImportHandler } from './product-import.handler';

jest.mock('../utils/extract-game-data');
const extractMock = extractGameDataFromChildren as jest.MockedFunction<typeof extractGameDataFromChildren>;

describe('GameImportProcessor', () => {
  let processor: GameImportProcessor;
  let db: {
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
    dataGateway: { findUnique: jest.Mock };
    gameSource: { updateMany: jest.Mock };
    job: { findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
  };
  let gameUpsert: jest.Mocked<Pick<GameUpsertService, 'upsert'>>;
  let events: { emit: jest.Mock };
  let batchCompletion: { checkAndEmit: jest.Mock };
  let expansionSpawner: {
    importedGames: jest.Mock;
    requestedGamesThatChose: jest.Mock;
    spawn: jest.Mock;
    spawnBaseGame: jest.Mock;
  };
  let baseGameLinks: { baseGamesOf: jest.Mock; linkChosen: jest.Mock };
  let productImport: { run: jest.Mock };
  let runWith: jest.Mock;

  const meta: JobActorMeta = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };
  const basePayload: GameImportJobPayload = {
    jobId: 'job-1',
    batchId: 'batch-1',
    correlationId: 'corr-1',
    gatewayId: 'bgg',
    externalId: 'ext-1',
    initiatorType: InitiatorType.User,
    userId: 'user-7',
    origin: ImportJobOrigin.Requested,
  };

  /** A game nobody chose as an expansion, with no expansions of its own. */
  const noChoices = { fallbackBaseExternalIds: [] };

  /** A game linked to no base game. */
  const imported: ImportJobResult = { gameId: 'game-1', platformGames: [], baseGameIds: [], isExpansion: false };

  /** What went out under an event name, in order. */
  const emitted = (name: string): unknown[] =>
    events.emit.mock.calls.filter(([each]) => each === name).map(([, payload]) => payload);

  const makeJob = (
    name: string,
    payload: object,
    over: { attempts?: number; attemptsMade?: number; meta?: JobActorMeta } = {},
  ): Job =>
    ({
      name,
      id: '1',
      queueName: 'games-import',
      data: wrapJobData(payload, over.meta ?? meta),
      attemptsMade: over.attemptsMade ?? 0,
      opts: { attempts: over.attempts ?? 3 },
      getChildrenValues: jest.fn().mockResolvedValue({}),
    }) as unknown as Job;

  beforeEach(() => {
    db = {
      $transaction: jest.fn((work: (tx: unknown) => Promise<unknown>) => work(db)),
      $queryRaw: jest.fn().mockResolvedValue([]),
      gameSource: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      job: {
        findUnique: jest.fn().mockResolvedValue({ id: 'job-1' }),
        update: jest.fn().mockResolvedValue(undefined),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      dataGateway: { findUnique: jest.fn().mockResolvedValue({ contentFormat: ContentFormat.PlainText }) },
    };
    gameUpsert = { upsert: jest.fn() };
    events = { emit: jest.fn() };
    batchCompletion = { checkAndEmit: jest.fn().mockResolvedValue(undefined) };
    baseGameLinks = {
      baseGamesOf: jest.fn().mockResolvedValue([]),
      linkChosen: jest.fn().mockResolvedValue([]),
    };
    expansionSpawner = {
      importedGames: jest.fn().mockResolvedValue([]),
      requestedGamesThatChose: jest.fn().mockResolvedValue([]),
      spawn: jest.fn().mockResolvedValue(undefined),
      spawnBaseGame: jest.fn().mockResolvedValue(undefined),
    };
    productImport = { run: jest.fn().mockResolvedValue(undefined) };
    runWith = jest.fn((_init: unknown, fn: () => unknown) => fn());
    extractMock.mockReturnValue({ externalId: 'ext-1', title: 'Catan', thumbnailUrl: 'http://x/y.png' } as ReturnType<
      typeof extractGameDataFromChildren
    >);

    processor = new GameImportProcessor(
      db as unknown as DatabaseService,
      gameUpsert as unknown as GameUpsertService,
      events as unknown as EventEmitter2,
      batchCompletion as unknown as ImportBatchCompletionService,
      expansionSpawner as unknown as ExpansionSpawnerService,
      baseGameLinks as unknown as BaseGameLinkService,
      productImport as unknown as ProductImportHandler,
    );
    // ActorAwareWorkerHost injects auditContext as a property; set it directly.
    (processor as unknown as { auditContext: { runWith: typeof runWith } }).auditContext = { runWith };
  });

  afterEach(() => jest.clearAllMocks());

  it('processes a base game inside the actor scope and emits an ImportJobCompletedEvent', async () => {
    const platformGames = [{ platformId: 'plat-1', platformGameId: 'pg-1' }];
    const result: ImportJobResult = {
      gameId: 'game-1',
      platformGames,
      baseGameIds: [],
      isExpansion: false,
    };
    gameUpsert.upsert.mockResolvedValue(result);

    const returned = await processor.process(makeJob(JobNames.GameImport, basePayload));

    expect(runWith).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'queue', actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' }),
      expect.any(Function),
    );
    expect(gameUpsert.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ externalId: 'ext-1' }),
      'bgg',
      ContentFormat.PlainText,
      noChoices,
    );

    const completedCall = events.emit.mock.calls.find(([name]) => name === ImportJobCompletedEvent.eventName);
    expect(completedCall).toBeDefined();
    const completed = completedCall![1] as ImportJobCompletedEvent;
    expect(completed).toBeInstanceOf(ImportJobCompletedEvent);
    expect(completed.action).toBe('update');
    expect(completed.subject).toBe(ResourceType.Job);
    expect(completed.subjectId).toBe('job-1');
    expect(completed.before).toEqual({ id: 'job-1', status: JobStatus.Running });
    expect(completed.after).toEqual({ id: 'job-1', status: JobStatus.Completed, gameId: 'game-1' });
    expect(completed).toMatchObject({
      batchId: 'batch-1',
      gatewayId: 'bgg',
      externalId: 'ext-1',
      origin: 'Requested',
      isExpansion: false,
      baseGameIds: [],
      gameTitle: 'Catan',
      platformGames,
    });
    // The acting user rides CLS, never the payload.
    expect(completed).not.toHaveProperty('userId');
    expect(returned).toEqual(result);
  });

  // A batched fetch hands each game it fetched to its own import job, with the
  // game in the payload and no fetch child to read it from (#928).
  it('imports the game from its payload when a batched fetch added the job with no fetch child', async () => {
    gameUpsert.upsert.mockResolvedValue({
      gameId: 'game-1',
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
    });
    const gameData = { externalId: 'ext-1', title: 'Catan from FetchGames' };
    const job = makeJob(JobNames.GameImport, { ...basePayload, gameData });

    await processor.process(job);

    expect(job.getChildrenValues).not.toHaveBeenCalled();
    expect(extractMock).not.toHaveBeenCalled();
    expect(gameUpsert.upsert).toHaveBeenCalledWith(gameData, 'bgg', ContentFormat.PlainText, noChoices);
  });

  describe('content format', () => {
    const imported: ImportJobResult = {
      gameId: 'game-1',
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
    };

    it("imports a game with its DataGateway's content format, read once for the job", async () => {
      db.dataGateway.findUnique.mockResolvedValue({ contentFormat: ContentFormat.Html });
      gameUpsert.upsert.mockResolvedValue(imported);

      await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(db.dataGateway.findUnique).toHaveBeenCalledTimes(1);
      expect(db.dataGateway.findUnique).toHaveBeenCalledWith({ where: { id: 'bgg' }, select: { contentFormat: true } });
      expect(gameUpsert.upsert).toHaveBeenCalledWith(expect.anything(), 'bgg', ContentFormat.Html, noChoices);
    });

    it("imports an expansion with its DataGateway's content format", async () => {
      db.dataGateway.findUnique.mockResolvedValue({ contentFormat: ContentFormat.BBCode });
      gameUpsert.upsert.mockResolvedValue({ ...imported, baseGameIds: ['game-base'], isExpansion: true });

      await processor.process(
        makeJob(JobNames.ExpansionImport, { ...basePayload, origin: ImportJobOrigin.ChosenExpansion }),
      );

      expect(gameUpsert.upsert).toHaveBeenCalledWith(expect.anything(), 'bgg', ContentFormat.BBCode, noChoices);
    });

    it.each([
      ['declared none', { contentFormat: null }],
      ['is gone', null],
    ])('imports with no content format when the DataGateway %s', async (_, row) => {
      db.dataGateway.findUnique.mockResolvedValue(row);
      gameUpsert.upsert.mockResolvedValue(imported);

      await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(gameUpsert.upsert).toHaveBeenCalledWith(expect.anything(), 'bgg', null, noChoices);
    });
  });

  it('spawns expansion flows after persisting a base that requested them, before marking it Completed', async () => {
    const withExpansions: GameImportJobPayload = {
      ...basePayload,
      expansionExternalIds: ['exp-a', 'exp-b'],
      searchLanguage: 'en',
    };
    gameUpsert.upsert.mockResolvedValue({
      gameId: 'game-1',
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
    });

    await processor.process(makeJob(JobNames.GameImport, withExpansions));

    expect(expansionSpawner.spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        parentJobId: 'job-1',
        batchId: 'batch-1',
        gatewayId: 'bgg',
        expansionExternalIds: ['exp-a', 'exp-b'],
        searchLanguage: 'en',
        userId: 'user-7',
      }),
      meta,
    );

    // Ordering guarantee: expansions must be spawned (their Pending rows created)
    // before the base row flips to Completed, so batch-completion can't fire on
    // the base alone.
    const spawnOrder = expansionSpawner.spawn.mock.invocationCallOrder[0];
    const completedIdx = db.job.updateMany.mock.calls.findIndex(([arg]) => arg?.data?.status === JobStatus.Completed);
    expect(spawnOrder).toBeLessThan(db.job.updateMany.mock.invocationCallOrder[completedIdx]);
  });

  it('spawned expansion flows carry the API-key actor (#650)', async () => {
    const apiKeyMeta: JobActorMeta = {
      actor: { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-7' },
      correlationId: 'corr-1',
    };
    gameUpsert.upsert.mockResolvedValue({
      gameId: 'game-1',
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
    });

    await processor.process(
      makeJob(
        JobNames.GameImport,
        { ...basePayload, expansionExternalIds: ['exp-a'], searchLanguage: 'en' },
        { meta: apiKeyMeta },
      ),
    );

    expect(expansionSpawner.spawn).toHaveBeenCalledWith(expect.anything(), apiKeyMeta);
  });

  it('passes a background import on to the expansions it spawns, and not otherwise (#928)', async () => {
    gameUpsert.upsert.mockResolvedValue({
      gameId: 'game-1',
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
    });

    await processor.process(
      makeJob(JobNames.GameImport, { ...basePayload, expansionExternalIds: ['exp-a'], background: true }),
    );
    await processor.process(makeJob(JobNames.GameImport, { ...basePayload, expansionExternalIds: ['exp-a'] }));

    expect(expansionSpawner.spawn.mock.calls[0][0]).toMatchObject({ background: true });
    expect(expansionSpawner.spawn.mock.calls[1][0].background).toBeFalsy();
  });

  it('does not spawn when a base requested no expansions', async () => {
    gameUpsert.upsert.mockResolvedValue({
      gameId: 'game-1',
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
    });

    await processor.process(makeJob(JobNames.GameImport, basePayload));

    expect(expansionSpawner.spawn).not.toHaveBeenCalled();
  });

  it('skips completion events when the row is already terminal (the guarded completion no-ops)', async () => {
    gameUpsert.upsert.mockResolvedValue({
      gameId: 'game-1',
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
    });
    // Both guarded writes no-op: the row was cancelled (e.g. its
    // base failed) while this flow was in flight.
    db.job.updateMany.mockResolvedValue({ count: 0 });

    await processor.process(makeJob(JobNames.GameImport, basePayload));

    expect(gameUpsert.upsert).toHaveBeenCalled(); // idempotent persist still ran
    expect(events.emit).not.toHaveBeenCalledWith(ImportJobCompletedEvent.eventName, expect.anything());
    expect(batchCompletion.checkAndEmit).not.toHaveBeenCalled();
  });

  // Queueing a batch failed part way, so the batch was deleted, but Redis had
  // taken this game's flow. Its import would add a game that nobody is told of.
  describe('a job whose row is gone (#122)', () => {
    beforeEach(() => {
      db.job.updateMany.mockResolvedValue({ count: 0 });
      db.job.findUnique.mockResolvedValue(null);
    });

    it('imports nothing', async () => {
      const failure: unknown = await processor
        .process(makeJob(JobNames.GameImport, basePayload))
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ImportJobGoneError);
      expect(gameUpsert.upsert).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('reports no failure', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await processor.onFailed(makeJob(JobNames.GameImport, basePayload), new ImportJobGoneError('job-1'));

      expect(logged).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(batchCompletion.checkAndEmit).not.toHaveBeenCalled();
      logged.mockRestore();
    });
  });

  it('persists the durable result summary (platformGames included) and checks batch completion', async () => {
    const platformGames = [{ platformId: 'plat-1', platformGameId: 'pg-1' }];
    gameUpsert.upsert.mockResolvedValue({
      gameId: 'game-1',
      platformGames,
      baseGameIds: [],
      isExpansion: false,
    });

    await processor.process(makeJob(JobNames.GameImport, basePayload));

    expect(db.job.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'job-1', status: { in: [JobStatus.Pending, JobStatus.Running] } },
        data: expect.objectContaining({
          status: JobStatus.Completed,
          gameId: 'game-1',
          result: expect.objectContaining({ gameId: 'game-1', gameTitle: 'Catan', platformGames }),
        }),
      }),
    );
    expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
  });

  // Asked of the game's DataGateway link, not of this run: a run that stored the
  // game and then failed told nobody, and the next one finds it already there.
  it.each([
    ['one not announced yet', 1, true],
    ['one announced before', 0, false],
  ])('says %s was added to the catalog when %i is claimed: %s (#2069)', async (_case, count, addedToCatalog) => {
    db.gameSource.updateMany.mockResolvedValue({ count });
    gameUpsert.upsert.mockResolvedValue(imported);

    await processor.process(makeJob(JobNames.GameImport, basePayload));

    expect(db.gameSource.updateMany).toHaveBeenCalledWith({
      where: { gameId: imported.gameId, announcedAt: null },
      data: { announcedAt: expect.any(Date) },
    });
    expect(emitted(ImportJobCompletedEvent.eventName)).toEqual([expect.objectContaining({ addedToCatalog })]);
    expect(emitted(WebhookEventType.GameImported)).toHaveLength(addedToCatalog ? 1 : 0);
  });

  it('tells a webhook subscriber nothing of which record was new (#2069)', async () => {
    gameUpsert.upsert.mockResolvedValue(imported);

    await processor.process(makeJob(JobNames.GameImport, basePayload));

    const [envelope] = emitted(WebhookEventType.GameImported) as [{ data: object }];
    expect(envelope.data).toMatchObject({ gameId: 'game-1', gameTitle: 'Catan' });
    expect(envelope.data).not.toHaveProperty('gameCreated');
    expect(envelope.data).not.toHaveProperty('sourceCreated');
  });

  it('announces nothing when completing the job fails (#2069)', async () => {
    db.gameSource.updateMany.mockRejectedValue(new Error('db down'));
    gameUpsert.upsert.mockResolvedValue(imported);

    await expect(processor.process(makeJob(JobNames.GameImport, basePayload))).rejects.toThrow('db down');

    expect(events.emit).not.toHaveBeenCalled();
  });

  it('marks Running without re-stamping startedAt (owned by the fetch processor)', async () => {
    gameUpsert.upsert.mockResolvedValue({
      gameId: 'game-1',
      platformGames: [],
      baseGameIds: [],
      isExpansion: false,
    });

    await processor.process(makeJob(JobNames.GameImport, basePayload));

    const runningCall = db.job.updateMany.mock.calls.find(([arg]) => arg?.data?.status === JobStatus.Running);
    expect(runningCall).toBeDefined();
    expect(runningCall![0].data).toEqual({ status: JobStatus.Running, bullmqJobId: '1' });
    expect(runningCall![0].data).not.toHaveProperty('startedAt');
  });

  // #971: why a job is in its batch is its origin; whether its game is an
  // expansion is the link step's answer, from its content type and links.
  describe('origin and base game links', () => {
    const linkedTo = (baseGameIds: string[], isExpansion = baseGameIds.length > 0): ImportJobResult => ({
      gameId: 'game-1',
      platformGames: [],
      baseGameIds,
      isExpansion,
    });

    const completedEvent = () =>
      events.emit.mock.calls.find(
        ([name]) => name === ImportJobCompletedEvent.eventName,
      )?.[1] as ImportJobCompletedEvent;

    it('reports a requested game linked to a base game as an expansion', async () => {
      gameUpsert.upsert.mockResolvedValue(linkedTo(['g-13']));

      await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(completedEvent()).toMatchObject({ origin: 'Requested', isExpansion: true, baseGameIds: ['g-13'] });
      expect(events.emit).toHaveBeenCalledWith(
        WebhookEventType.GameImported,
        expect.objectContaining({
          data: expect.objectContaining({ origin: 'Requested', isExpansion: true, baseGameIds: ['g-13'] }),
        }),
      );
    });

    it('reports a game that is not an add-on, though its DataGateway names base games, as not an expansion (#1391)', async () => {
      gameUpsert.upsert.mockResolvedValue(linkedTo(['g-13'], false));

      await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(completedEvent()).toMatchObject({ origin: 'Requested', isExpansion: false, baseGameIds: ['g-13'] });
    });

    it('reports a chosen expansion linked to no base game as not an expansion', async () => {
      gameUpsert.upsert.mockResolvedValue(linkedTo([]));

      await processor.process(
        makeJob(JobNames.ExpansionImport, { ...basePayload, origin: ImportJobOrigin.ChosenExpansion }),
      );

      expect(completedEvent()).toMatchObject({ origin: 'ChosenExpansion', isExpansion: false, baseGameIds: [] });
    });

    // One job imports a game however many reasons the batch has for it, so
    // its origin doesn't say whether a requested game chose it.
    it.each(Object.values(ImportJobOrigin))(
      'passes every requested game that chose a game as its fallback base games, whatever its origin: %s (#122)',
      async (origin) => {
        expansionSpawner.requestedGamesThatChose.mockResolvedValue(['13', '822']);
        gameUpsert.upsert.mockResolvedValue(linkedTo([]));

        await processor.process(makeJob(JobNames.GameImport, { ...basePayload, origin }));

        expect(expansionSpawner.requestedGamesThatChose).toHaveBeenCalledWith({
          batchId: 'batch-1',
          externalId: 'ext-1',
          gatewayId: 'bgg',
        });
        expect(gameUpsert.upsert.mock.calls[0][3]).toMatchObject({ fallbackBaseExternalIds: ['13', '822'] });
      },
    );

    // An expansion of an earlier import may name a base game by now, and only
    // its own import in this batch finds out (#122).
    it('links a requested game, once stored, to the expansions chosen with it that the batch has imported', async () => {
      const calls: string[] = [];
      gameUpsert.upsert.mockImplementation(async () => {
        calls.push('store');
        return linkedTo([]);
      });
      expansionSpawner.importedGames.mockImplementation(async () => {
        calls.push('ask');
        return ['exp-a'];
      });

      await processor.process(
        makeJob(JobNames.GameImport, { ...basePayload, expansionExternalIds: ['exp-a', 'exp-b'] }),
      );

      expect(calls).toEqual(['store', 'ask']);
      expect(expansionSpawner.importedGames).toHaveBeenCalledWith({
        batchId: 'batch-1',
        externalIds: ['exp-a', 'exp-b'],
        gatewayId: 'bgg',
      });
      expect(baseGameLinks.linkChosen).toHaveBeenCalledTimes(1);
      expect(baseGameLinks.linkChosen).toHaveBeenCalledWith({
        baseExternalIds: ['ext-1'],
        expansionExternalIds: ['exp-a'],
        gatewayId: 'bgg',
      });
    });

    it('links nothing more for a requested game when the batch has imported none of its expansions', async () => {
      gameUpsert.upsert.mockResolvedValue(linkedTo([]));

      await processor.process(makeJob(JobNames.GameImport, { ...basePayload, expansionExternalIds: ['exp-a'] }));

      expect(baseGameLinks.linkChosen).not.toHaveBeenCalled();
    });

    // A game that chose it passes it over until it is Completed, so one stored
    // after the import looked for it is found only by looking again (#122).
    it.each([1, 0])(
      'looks again for the games that chose an expansion once its row is terminal (%s rows completed)',
      async (count) => {
        expansionSpawner.requestedGamesThatChose.mockResolvedValue(['13', '822']);
        gameUpsert.upsert.mockResolvedValue(linkedTo([]));
        db.job.updateMany.mockImplementation(async ({ data }) => {
          if (data.status !== JobStatus.Completed) {
            return { count: 1 };
          }

          expect(baseGameLinks.linkChosen).not.toHaveBeenCalled();
          return { count };
        });

        await processor.process(
          makeJob(JobNames.ExpansionImport, { ...basePayload, origin: ImportJobOrigin.ChosenExpansion }),
        );

        expect(baseGameLinks.linkChosen).toHaveBeenCalledTimes(1);
        expect(baseGameLinks.linkChosen).toHaveBeenCalledWith({
          baseExternalIds: ['13', '822'],
          expansionExternalIds: ['ext-1'],
          gatewayId: 'bgg',
        });
      },
    );

    // The first look found one of the two; the other was stored since, and its
    // link is made before the import is announced (#122).
    it.each([1, 0])('reports the base games it is linked to by looking again (%s rows completed)', async (count) => {
      expansionSpawner.requestedGamesThatChose.mockResolvedValue(['13', '822']);
      gameUpsert.upsert.mockResolvedValue(linkedTo(['g-13']));
      baseGameLinks.linkChosen.mockResolvedValue([
        { baseGameId: 'g-822', expansionGameId: 'game-1' },
        { baseGameId: 'g-13', expansionGameId: 'game-1' },
      ]);
      db.job.updateMany.mockImplementation(async ({ data }) => ({
        count: data.status === JobStatus.Completed ? count : 1,
      }));

      const result = await processor.process(
        makeJob(JobNames.ExpansionImport, { ...basePayload, origin: ImportJobOrigin.ChosenExpansion }),
      );

      expect(result).toMatchObject({ isExpansion: true, baseGameIds: ['g-13', 'g-822'] });
      if (count === 0) {
        expect(completedEvent()).toBeUndefined();
        return;
      }

      expect(completedEvent()).toMatchObject({ isExpansion: true, baseGameIds: ['g-13', 'g-822'] });
      expect(events.emit).toHaveBeenCalledWith(
        WebhookEventType.GameImported,
        expect.objectContaining({ data: expect.objectContaining({ baseGameIds: ['g-13', 'g-822'] }) }),
      );
    });

    // The row is Completed already, so a throw would lose its events and the
    // batch's, and no retry would send them.
    it('still announces an expansion when looking again fails', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      expansionSpawner.requestedGamesThatChose.mockResolvedValue(['13']);
      gameUpsert.upsert.mockResolvedValue(linkedTo(['g-13']));
      baseGameLinks.linkChosen.mockRejectedValue(new Error('connection reset'));

      await processor.process(
        makeJob(JobNames.ExpansionImport, { ...basePayload, origin: ImportJobOrigin.ChosenExpansion }),
      );

      expect(completedEvent()).toMatchObject({ isExpansion: true, baseGameIds: ['g-13'] });
      expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
      expect(error).toHaveBeenCalledTimes(1);
      error.mockRestore();
    });

    // An import that stored the expansion and linked it to the game it was
    // chosen with, then failed, told nobody. This one was chosen with none.
    it('announces an expansion with the base games an earlier import linked it to (#2069)', async () => {
      gameUpsert.upsert.mockResolvedValue(linkedTo(['g-13']));
      baseGameLinks.baseGamesOf.mockResolvedValue(['g-822', 'g-13']);

      await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(baseGameLinks.baseGamesOf).toHaveBeenCalledWith('game-1');
      // Those its DataGateway named come first.
      expect(completedEvent()).toMatchObject({ isExpansion: true, baseGameIds: ['g-13', 'g-822'] });
    });

    it('announces an expansion only an earlier import linked as an expansion (#2069)', async () => {
      gameUpsert.upsert.mockResolvedValue(linkedTo([]));
      baseGameLinks.baseGamesOf.mockResolvedValue(['g-13']);

      const result = await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(result).toMatchObject({ isExpansion: true, baseGameIds: ['g-13'] });
      expect(completedEvent()).toMatchObject({ isExpansion: true, baseGameIds: ['g-13'] });
      expect(events.emit).toHaveBeenCalledWith(
        WebhookEventType.GameImported,
        expect.objectContaining({ data: expect.objectContaining({ isExpansion: true, baseGameIds: ['g-13'] }) }),
      );
    });

    it('leaves the earlier links out of the re-import of a game announced before (#2069)', async () => {
      db.gameSource.updateMany.mockResolvedValue({ count: 0 });
      gameUpsert.upsert.mockResolvedValue(linkedTo([]));
      baseGameLinks.baseGamesOf.mockResolvedValue(['g-13']);

      await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(completedEvent()).toMatchObject({ addedToCatalog: false, baseGameIds: [] });
    });

    // Announced without them, an expansion only the earlier import linked would
    // go out as no expansion, and no later import could put that right. So the
    // import fails with the announcement unclaimed, and the next one makes it.
    it('leaves the announcement to a later import when reading the earlier links fails (#2069)', async () => {
      gameUpsert.upsert.mockResolvedValue(linkedTo([]));
      baseGameLinks.baseGamesOf.mockRejectedValue(new Error('connection reset'));

      await expect(processor.process(makeJob(JobNames.GameImport, basePayload))).rejects.toThrow('connection reset');

      expect(db.gameSource.updateMany).not.toHaveBeenCalled();
      expect(db.job.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: JobStatus.Completed }) }),
      );
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('carries the origin on the failed event and webhook, with no isExpansion', async () => {
      await processor.onFailed(
        makeJob(
          JobNames.GameImport,
          { ...basePayload, origin: ImportJobOrigin.AddedBaseGame },
          { attemptsMade: 3, attempts: 3 },
        ),
        new Error('boom'),
      );

      const failed = events.emit.mock.calls.find(([name]) => name === ImportJobFailedEvent.eventName)?.[1];
      expect(failed).toMatchObject({ origin: 'AddedBaseGame' });
      expect(failed).not.toHaveProperty('isExpansion');
      expect(events.emit).toHaveBeenCalledWith(
        WebhookEventType.ImportJobFailed,
        expect.objectContaining({ data: expect.not.objectContaining({ isExpansion: expect.anything() }) }),
      );
    });
  });

  // #971: an expansion, DLC or mod whose base game is not in the game catalog
  // adds it to its import batch.
  describe('adding a base game', () => {
    const needsBaseGame: ImportJobResult = {
      gameId: 'game-1',
      platformGames: [],
      baseGameIds: [],
      baseGameToAdd: '13',
      isExpansion: true,
    };

    beforeEach(() => gameUpsert.upsert.mockResolvedValue(needsBaseGame));

    it('reports an expansion whose base game it adds as an expansion, linked to none yet', async () => {
      await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(events.emit.mock.calls.find(([name]) => name === ImportJobCompletedEvent.eventName)?.[1]).toMatchObject({
        isExpansion: true,
        baseGameIds: [],
      });
    });

    it('adds the base game a requested expansion needs before marking it Completed', async () => {
      await processor.process(makeJob(JobNames.GameImport, { ...basePayload, searchLanguage: 'en' }));

      expect(expansionSpawner.spawnBaseGame).toHaveBeenCalledWith(
        {
          parentJobId: 'job-1',
          batchId: 'batch-1',
          correlationId: 'corr-1',
          gatewayId: 'bgg',
          externalId: '13',
          searchLanguage: 'en',
          initiatorType: InitiatorType.User,
          userId: 'user-7',
        },
        meta,
      );
      // The added row must be visible to batch completion before this job's
      // Completed write can let the batch finish.
      const upsertOrder = gameUpsert.upsert.mock.invocationCallOrder[0];
      const spawnOrder = expansionSpawner.spawnBaseGame.mock.invocationCallOrder[0];
      const completedIdx = db.job.updateMany.mock.calls.findIndex(([arg]) => arg?.data?.status === JobStatus.Completed);
      expect(upsertOrder).toBeLessThan(spawnOrder);
      expect(spawnOrder).toBeLessThan(db.job.updateMany.mock.invocationCallOrder[completedIdx]);
      // Nor is the game announced before then: a run that fails to add the base
      // game leaves the announcement to the next (#2069).
      expect(spawnOrder).toBeLessThan(db.gameSource.updateMany.mock.invocationCallOrder[0]);
    });

    it.each([ImportJobOrigin.Requested, ImportJobOrigin.ChosenExpansion])(
      'adds the base game a %s job needs',
      async (origin) => {
        await processor.process(makeJob(JobNames.ExpansionImport, { ...basePayload, origin }));

        expect(expansionSpawner.spawnBaseGame).toHaveBeenCalledWith(
          expect.objectContaining({ parentJobId: 'job-1', externalId: '13' }),
          meta,
        );
      },
    );

    it('passes a background import on to the base game it adds, and not otherwise (#928)', async () => {
      await processor.process(makeJob(JobNames.GameImport, { ...basePayload, background: true }));
      await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(expansionSpawner.spawnBaseGame.mock.calls[0][0]).toMatchObject({ background: true });
      expect(expansionSpawner.spawnBaseGame.mock.calls[1][0].background).toBeFalsy();
    });

    it('never adds a base game for an added base game', async () => {
      await processor.process(makeJob(JobNames.GameImport, { ...basePayload, origin: ImportJobOrigin.AddedBaseGame }));

      expect(expansionSpawner.spawnBaseGame).not.toHaveBeenCalled();
    });

    // Which of the two came first must not decide whether it gets its base game.
    it('adds the base game of an added base game that a requested game also chose (#122)', async () => {
      expansionSpawner.requestedGamesThatChose.mockResolvedValue(['822']);

      await processor.process(makeJob(JobNames.GameImport, { ...basePayload, origin: ImportJobOrigin.AddedBaseGame }));

      expect(expansionSpawner.spawnBaseGame).toHaveBeenCalledWith(expect.objectContaining({ externalId: '13' }), meta);
    });

    it('an added linked game adds no base game (#1576)', async () => {
      await processor.process(
        makeJob(JobNames.GameImport, { ...basePayload, origin: ImportJobOrigin.AddedLinkedGame }),
      );

      expect(expansionSpawner.spawnBaseGame).not.toHaveBeenCalled();
    });

    it('adds nothing for a game that needs no base game', async () => {
      gameUpsert.upsert.mockResolvedValue({ ...needsBaseGame, baseGameToAdd: undefined });

      await processor.process(makeJob(JobNames.GameImport, basePayload));

      expect(expansionSpawner.spawnBaseGame).not.toHaveBeenCalled();
    });
  });

  it('hands a product.import job to the product handler (#1576)', async () => {
    const job = makeJob(JobNames.ProductImport, basePayload);

    await processor.process(job);

    expect(productImport.run).toHaveBeenCalledWith(job);
    expect(gameUpsert.upsert).not.toHaveBeenCalled();
  });

  it('throws on an unknown job name', async () => {
    await expect(processor.process(makeJob('Nope', basePayload))).rejects.toThrow(/Unknown job name/);
  });

  it('rejects a job missing the __meta envelope (no fallback actor)', async () => {
    const unwrapped = {
      name: JobNames.GameImport,
      id: '2',
      queueName: 'games-import',
      data: basePayload,
      getChildrenValues: jest.fn(),
    } as unknown as Job;

    await expect(processor.process(unwrapped)).rejects.toThrow(/__meta/);
    expect(runWith).not.toHaveBeenCalled();
  });

  describe('onFailed', () => {
    it('marks the row Failed and emits JobFailed once attempts are exhausted', async () => {
      await processor.onFailed(
        makeJob(JobNames.GameImport, basePayload, { attemptsMade: 3, attempts: 3 }),
        new Error('boom'),
      );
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
          error: 'boom',
          result: { errorCode: 'INTERNAL_ERROR', error: 'The import failed due to an internal error.' },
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
        result: { errorCode: 'INTERNAL_ERROR', error: 'The import failed due to an internal error.' },
      });
      expect(failed.origin).toBe(ImportJobOrigin.Requested);
      expect(failed.entity).toBe(ImportEntity.Game);
      expect(failed).not.toHaveProperty('userId');
      expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
    });

    it('cancels still-Pending children when the requested game fails permanently', async () => {
      await processor.onFailed(
        makeJob(JobNames.GameImport, basePayload, { attemptsMade: 3, attempts: 3 }),
        new Error('boom'),
      );

      expect(db.job.updateMany).toHaveBeenCalledWith({
        where: { parentJobId: 'job-1', status: JobStatus.Pending },
        data: {
          status: JobStatus.Cancelled,
          result: {
            errorCode: 'BASE_IMPORT_FAILED',
            error: 'Skipped because the import that added it to the batch failed.',
          },
        },
      });
    });

    // #971: a chosen expansion adds its base game as a child, so its failure
    // leaves the same orphans a requested game's would.
    it('cancels still-Pending children of any import job that fails, since a chosen expansion can add a base game', async () => {
      await processor.onFailed(
        makeJob(
          JobNames.ExpansionImport,
          { ...basePayload, jobId: 'exp-job', origin: ImportJobOrigin.ChosenExpansion },
          { attemptsMade: 3, attempts: 3 },
        ),
        new Error('boom'),
      );

      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { parentJobId: 'exp-job', status: JobStatus.Pending } }),
      );
    });

    it('leaves the requested game Completed when its added base game fails', async () => {
      await processor.onFailed(
        makeJob(
          JobNames.GameImport,
          { ...basePayload, jobId: 'added-base-job', origin: ImportJobOrigin.AddedBaseGame },
          { attemptsMade: 3, attempts: 3 },
        ),
        new Error('boom'),
      );

      // Only the added base game's own row, and its own (absent) children, are
      // written; the game that needed it keeps its Completed status, and the
      // batch ends PartiallyCompleted rather than cancelled.
      const wheres = db.job.updateMany.mock.calls.map(([args]) => args.where);
      expect(wheres).toEqual([
        { id: 'added-base-job', status: { in: [JobStatus.Pending, JobStatus.Running] } },
        { parentJobId: 'added-base-job', status: JobStatus.Pending },
      ]);
      expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
    });

    it(
      'sanitizes the webhook payload and the persisted result — no raw error text reaches ' +
        'third-party subscribers or the non-owner-scoped REST status endpoint',
      async () => {
        await processor.onFailed(
          makeJob(JobNames.GameImport, basePayload, { attemptsMade: 3, attempts: 3 }),
          new Error('ECONNREFUSED 10.0.4.12:5432 (internal db host leaked in a raw Prisma error)'),
        );

        expect(events.emit).toHaveBeenCalledWith(
          WebhookEventType.ImportJobFailed,
          expect.objectContaining({
            data: expect.objectContaining({
              jobId: 'job-1',
              errorCode: 'INTERNAL_ERROR',
              error: 'The import failed due to an internal error.',
            }),
          }),
        );
        expect(db.job.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              result: { errorCode: 'INTERNAL_ERROR', error: 'The import failed due to an internal error.' },
            }),
          }),
        );
        // The in-process event (consumed by the owner-facing notification
        // listener and the audit listener) also carries only the sanitized
        // classification — the raw message with the internal host never reaches
        // it; it lives solely in the Job.error column and operator logs.
        const failedCall = events.emit.mock.calls.find(([name]) => name === ImportJobFailedEvent.eventName);
        const failed = failedCall![1] as ImportJobFailedEvent;
        expect(failed.after.result).toEqual({
          errorCode: 'INTERNAL_ERROR',
          error: 'The import failed due to an internal error.',
        });
        expect(JSON.stringify(failed)).not.toContain('10.0.4.12');
      },
    );

    it('skips events when the row is already terminal (fetch side marked it first)', async () => {
      db.job.updateMany.mockResolvedValue({ count: 0 });

      await processor.onFailed(
        makeJob(JobNames.GameImport, basePayload, { attemptsMade: 3, attempts: 3 }),
        new Error('child job failed'),
      );

      expect(events.emit).not.toHaveBeenCalled();
      expect(batchCompletion.checkAndEmit).not.toHaveBeenCalled();
    });

    // BullMQ doesn't retry an unrecoverable failure, such as the envelope
    // rejection in ActorAwareWorkerHost.process, so an early attempt is the last
    // and the row must not stay Running (#928).
    it('treats an unrecoverable import failure as final on an early attempt (#928)', async () => {
      await processor.onFailed(
        makeJob(JobNames.GameImport, basePayload, { attemptsMade: 1, attempts: 3 }),
        new UnrecoverableError('Job games-import#1 missing __meta envelope'),
      );

      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: JobStatus.Failed }) }),
      );
      expect(events.emit).toHaveBeenCalledWith(ImportJobFailedEvent.eventName, expect.any(ImportJobFailedEvent));
    });

    it('fails a product job as a game job fails, naming its entity and cancelling the games it added (#1576)', async () => {
      await processor.onFailed(
        makeJob(JobNames.ProductImport, basePayload, { attemptsMade: 1, attempts: 1 }),
        new Error('boom'),
      );

      expect(events.emit).toHaveBeenCalledWith(
        ImportJobFailedEvent.eventName,
        expect.objectContaining({ entity: ImportEntity.Product }),
      );
      expect(db.job.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { parentJobId: 'job-1', status: JobStatus.Pending } }),
      );
      expect(batchCompletion.checkAndEmit).toHaveBeenCalledWith('batch-1');
    });

    it('only warns while retries remain', async () => {
      await processor.onFailed(
        makeJob(JobNames.GameImport, basePayload, { attemptsMade: 1, attempts: 3 }),
        new Error('temp'),
      );
      expect(db.job.updateMany).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(runWith).not.toHaveBeenCalled();
    });
  });
});
