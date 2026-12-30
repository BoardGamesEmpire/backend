import type { DatabaseService } from '@bge/database';
import { DataGatewayCapability, InitiatorType } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { extractJobMeta } from '@bge/queue-actor-context';
import type { FlowJob, FlowProducer, Queue } from 'bullmq';
import { JobNames, QueueNames } from '../constants/queue.constants';
import type { BatchedFetchJobPayload } from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import type {
  DispatchContext,
  DispatchedGame,
  DispatchedProduct,
  GatewayFetchRoutes,
} from './import-dispatcher.service';
import { ImportDispatcherService } from './import-dispatcher.service';

interface BulkJob {
  data: BatchedFetchJobPayload;
  name: string;
  opts: Record<string, unknown>;
}

describe('ImportDispatcherService (#122, #928)', () => {
  let service: ImportDispatcherService;
  let findMany: jest.Mock;
  let addJobs: jest.Mock;
  let addFlows: jest.Mock;

  const meta: JobActorMeta = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };
  const context: DispatchContext = {
    background: false,
    correlationId: 'corr-1',
    initiatorType: InitiatorType.User,
    searchLanguage: 'en',
    userId: 'user-7',
  };

  const fetchesBoth: GatewayFetchRoutes = { fetchesOne: true, maxPerFetch: 20 };
  const fetchesOne: GatewayFetchRoutes = { fetchesOne: true, maxPerFetch: null };
  const fetchesManyOnly: GatewayFetchRoutes = { fetchesOne: false, maxPerFetch: 20 };

  const gamesAt = (gatewayId: string, count: number): DispatchedGame[] =>
    Array.from({ length: count }, (_, index) => ({
      batchId: 'batch-1',
      expansionExternalIds: [`exp-${index}`],
      externalId: `${index}`,
      gatewayId,
      jobId: `${gatewayId}-${index}`,
    }));

  const batchedFetches = (): BulkJob[] => addJobs.mock.calls.flatMap(([jobs]) => jobs);
  const flows = (): FlowJob[] => addFlows.mock.calls.flatMap(([added]) => added);

  beforeEach(() => {
    findMany = jest.fn().mockResolvedValue([]);
    addJobs = jest.fn().mockResolvedValue([]);
    addFlows = jest.fn().mockResolvedValue([]);
    service = new ImportDispatcherService(
      { dataGateway: { findMany } } as unknown as DatabaseService,
      { addBulk: addJobs } as unknown as Queue,
      { addBulk: addFlows } as unknown as FlowProducer,
    );
  });

  afterEach(() => jest.clearAllMocks());

  describe('plan', () => {
    const fetchesMany = {
      id: 'bgg',
      capabilities: [DataGatewayCapability.Fetch, DataGatewayCapability.FetchGames],
      disabledCapabilities: [] as DataGatewayCapability[],
      fetchGamesMaxIds: 20 as number | null,
    };

    it('reads every DataGateway once, in one query', async () => {
      findMany.mockResolvedValue([fetchesMany]);

      const plan = await service.plan(['bgg', 'igdb', 'bgg']);

      expect(findMany).toHaveBeenCalledTimes(1);
      expect(findMany.mock.calls[0][0].where).toEqual({ id: { in: ['bgg', 'igdb'] } });
      // igdb's row is gone.
      expect([...plan]).toEqual([
        ['bgg', { fetchesOne: true, maxPerFetch: 20 }],
        ['igdb', { fetchesOne: false, maxPerFetch: null }],
      ]);
    });

    // The interview drops FetchGames when a DataGateway declares no usable
    // limit, so the last two shouldn't occur; with no limit to group by, the
    // games import the ordinary way.
    it.each([
      ['fetches one game at a time', { capabilities: [DataGatewayCapability.Fetch] }],
      ['had FetchGames switched off by an admin', { disabledCapabilities: [DataGatewayCapability.FetchGames] }],
      ['declares no limit', { fetchGamesMaxIds: null }],
      ['declares a limit of 0', { fetchGamesMaxIds: 0 }],
    ])('has no limit for a DataGateway that %s', async (_case, over) => {
      findMany.mockResolvedValue([{ ...fetchesMany, ...over }]);

      expect((await service.plan(['bgg'])).get('bgg')).toEqual({ fetchesOne: true, maxPerFetch: null });
    });

    it.each([
      ['does not declare Fetch', { capabilities: [DataGatewayCapability.FetchGames] }],
      ['had Fetch switched off by an admin', { disabledCapabilities: [DataGatewayCapability.Fetch] }],
    ])('says so for a DataGateway that %s', async (_case, over) => {
      findMany.mockResolvedValue([{ ...fetchesMany, ...over }]);

      expect((await service.plan(['bgg'])).get('bgg')).toEqual({ fetchesOne: false, maxPerFetch: 20 });
    });
  });

  describe('dispatch', () => {
    it('groups the games of a DataGateway that fetches many, up to its limit', async () => {
      await service.dispatch(gamesAt('bgg', 45), new Map([['bgg', fetchesBoth]]), context, meta);

      expect(addJobs).toHaveBeenCalledTimes(1);
      expect(addFlows).not.toHaveBeenCalled();
      expect(batchedFetches().map(({ data }) => data.games.length)).toEqual([20, 20, 5]);

      const [first] = batchedFetches();
      expect(first.name).toBe(JobNames.GamesFetch);
      expect(first.data).toMatchObject({
        gatewayId: 'bgg',
        correlationId: 'corr-1',
        searchLanguage: 'en',
        background: false,
        initiatorType: InitiatorType.User,
        userId: 'user-7',
      });
      expect(first.data.games[1]).toEqual({
        batchId: 'batch-1',
        expansionExternalIds: ['exp-1'],
        externalId: '1',
        jobId: 'bgg-1',
      });
      expect(first.opts).toEqual({
        jobId: 'batched-bgg-0',
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 500 },
        attempts: 3,
        backoff: { type: 'exponential', delay: 2_000 },
      });
      expect(extractJobMeta(first.data)).toEqual(meta);
    });

    it('never puts two DataGateways in one batched fetch', async () => {
      const games = [...gamesAt('bgg', 2), ...gamesAt('igdb', 2)];

      // Mixed as a request may list them.
      await service.dispatch(
        [games[0], games[2], games[1], games[3]],
        new Map([
          ['bgg', fetchesBoth],
          ['igdb', fetchesBoth],
        ]),
        context,
        meta,
      );

      expect(batchedFetches().map(({ data }) => [data.gatewayId, data.games.map(({ jobId }) => jobId)])).toEqual([
        ['bgg', ['bgg-0', 'bgg-1']],
        ['igdb', ['igdb-0', 'igdb-1']],
      ]);
    });

    it('adds the ordinary flow for a game that is alone at its DataGateway', async () => {
      await service.dispatch(gamesAt('bgg', 1), new Map([['bgg', fetchesBoth]]), context, meta);

      expect(addJobs).not.toHaveBeenCalled();
      expect(flows()).toHaveLength(1);
      expect(flows()[0]).toMatchObject({
        name: JobNames.GameImport,
        queueName: QueueNames.GamesImport,
        opts: { jobId: 'bgg-0' },
        data: {
          jobId: 'bgg-0',
          batchId: 'batch-1',
          externalId: '0',
          gatewayId: 'bgg',
          searchLanguage: 'en',
          expansionExternalIds: ['exp-0'],
          origin: ImportJobOrigin.Requested,
        },
        children: [{ name: JobNames.GameFetch, opts: { jobId: 'bgg-0' } }],
      });
      expect(extractJobMeta(flows()[0].data)).toEqual(meta);
    });

    // Its ordinary flow would be refused, though a FetchGames call for one game works.
    it('adds a batched fetch for a game that is alone at a DataGateway with only FetchGames in use', async () => {
      await service.dispatch(gamesAt('bgg', 1), new Map([['bgg', fetchesManyOnly]]), context, meta);

      expect(addFlows).not.toHaveBeenCalled();
      expect(batchedFetches().map(({ data }) => data.games.map(({ jobId }) => jobId))).toEqual([['bgg-0']]);
    });

    it('sends each kind to Redis in one call when the DataGateways differ', async () => {
      await service.dispatch(
        [...gamesAt('bgg', 3), ...gamesAt('igdb', 2)],
        new Map([
          ['bgg', fetchesBoth],
          ['igdb', fetchesOne],
        ]),
        context,
        meta,
      );

      expect(addJobs).toHaveBeenCalledTimes(1);
      expect(addFlows).toHaveBeenCalledTimes(1);
      expect(batchedFetches().map(({ data }) => data.gatewayId)).toEqual(['bgg']);
      expect(flows().map((flow) => flow.opts?.jobId)).toEqual(['igdb-0', 'igdb-1']);
    });

    it('adds background imports of both kinds at the background priority', async () => {
      await service.dispatch(
        [...gamesAt('bgg', 2), ...gamesAt('igdb', 1)],
        new Map([['bgg', fetchesBoth]]),
        { ...context, background: true },
        meta,
      );

      expect(batchedFetches()[0]).toMatchObject({ data: { background: true }, opts: { priority: 10 } });
      expect(flows()[0]).toMatchObject({ data: { background: true }, opts: { priority: 10 } });
    });

    // A repeat of a request queues its batch again when the first send may not
    // have. BullMQ drops a job whose id it holds (#900).
    describe('a second time', () => {
      it('adds the same batched fetches, under the ids they had', async () => {
        const games = gamesAt('bgg', 45);
        const plan = new Map([['bgg', fetchesBoth]]);

        await service.dispatch(games, plan, context, meta);
        await service.dispatch(
          games.map((game, index) => ({ ...game, started: index < 5 })),
          plan,
          context,
          meta,
        );

        const ids = batchedFetches().map(({ opts }) => opts['jobId']);
        expect(new Set(ids.slice(0, 3)).size).toBe(3);
        expect(ids.slice(3)).toEqual(ids.slice(0, 3));
      });

      // A repeat may list the games in another order. Grouped by it, they would
      // get other ids, and a game would be fetched by two jobs at once.
      it('adds the same batched fetches for the games in another order', async () => {
        const games = gamesAt('bgg', 45);
        const plan = new Map([['bgg', fetchesBoth]]);

        await service.dispatch(games, plan, context, meta);
        await service.dispatch([...games].reverse(), plan, context, meta);

        const added = batchedFetches().map(({ data, opts }) => [opts['jobId'], data.games]);
        expect(added.slice(3)).toEqual(added.slice(0, 3));
      });

      // BullMQ may have dropped the finished fetch job of a game still
      // importing. A new one would leave the import a child to wait for.
      it('leaves out the ordinary flow of a game that has started', async () => {
        const [first, second] = gamesAt('igdb', 2);

        await service.dispatch([{ ...first, started: true }, second], new Map(), context, meta);

        expect(flows().map((flow) => flow.opts?.jobId)).toEqual(['igdb-1']);
      });
    });

    // BullMQ answers so once its producer is closing, without queueing anything.
    it('fails when the flow producer takes nothing because it is closing (#900)', async () => {
      addFlows.mockResolvedValue(undefined);

      await expect(
        service.dispatch([...gamesAt('bgg', 2), ...gamesAt('igdb', 1)], new Map([['bgg', fetchesBoth]]), context, meta),
      ).rejects.toThrow('the server is stopping');

      expect(addJobs).not.toHaveBeenCalled();
    });

    it('sends nothing for no games', async () => {
      await service.dispatch([], new Map(), context, meta);

      expect(addJobs).not.toHaveBeenCalled();
      expect(addFlows).not.toHaveBeenCalled();
    });
  });

  describe('products (#1576)', () => {
    const products: DispatchedProduct[] = [
      { batchId: 'batch-1', externalId: 'thing:1', gatewayId: 'bgg', jobId: 'job-1' },
      { batchId: 'batch-1', externalId: 'thing:2', gatewayId: 'bgg', jobId: 'job-2', started: true },
    ];

    it('queues a flow per product whose job has not started, with no batched fetch', async () => {
      await service.dispatchProducts(products, context, meta);

      expect(findMany).not.toHaveBeenCalled();
      expect(addJobs).not.toHaveBeenCalled();
      expect(flows().map((flow) => [flow.name, flow.opts?.jobId])).toEqual([[JobNames.ProductImport, 'job-1']]);
      expect(flows()[0].data).toMatchObject({
        jobId: 'job-1',
        batchId: 'batch-1',
        gatewayId: 'bgg',
        externalId: 'thing:1',
        searchLanguage: 'en',
        userId: 'user-7',
        origin: ImportJobOrigin.Requested,
      });
      expect(extractJobMeta(flows()[0].data)).toEqual(meta);
    });

    it('queues nothing for a job already started', async () => {
      await service.dispatchProducts([products[1]], context, meta);

      expect(addFlows).not.toHaveBeenCalled();
    });

    // BullMQ answers so once its producer is closing, without queueing anything.
    it('fails when the queue takes nothing because the server is stopping', async () => {
      addFlows.mockResolvedValue(undefined);

      await expect(service.dispatchProducts(products, context, meta)).rejects.toThrow('the server is stopping');
    });
  });
});
