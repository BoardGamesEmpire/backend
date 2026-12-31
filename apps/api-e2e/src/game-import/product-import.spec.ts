import { AuthType, InitiatorType, JobStatus, JobType, NotificationType, ProductGameRole, Reach } from '@bge/database';
import {
  buildProductFlow,
  ImportBatchStatus,
  ImportEntity,
  ImportJobOrigin,
  JobNames,
  productImportJobKey,
  QueueNames,
} from '@bge/game-import';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import * as proto from '@boardgamesempire/proto-gateway';
import { FlowProducer, UnrecoverableError, Worker } from 'bullmq';
import Redis from 'iovalkey';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { isolateQueue } from '../support/queue-isolation';
import { drainQueue, markQueueEvents, testQueueConnection } from '../support/queues';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { useWorker } from '../support/worker';

/**
 * A product import, from its queued flow to what the API then answers (#1576).
 *
 * No coordinator or gateway worker runs here. The batch is arranged and its
 * flow queued as the coordinator does both, and a consumer on the fetch queue
 * answers each fetch in the gateway worker's place. The real worker stores the
 * product, links it and imports the games it needs. The coordinator's side of
 * `POST /products/import` is gateway-coordinator-e2e's.
 */
describe('importing a product (#1576)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const TABLETOP: proto.PlatformData = {
    externalId: 'tabletop',
    name: 'Tabletop',
    platformType: proto.PlatformType.PLATFORM_TYPE_TABLETOP,
  };

  /** A game as a DataGateway sends one over gRPC, which leaves empty lists out. */
  const game = (externalId: string): Partial<proto.GameData> => ({
    externalId,
    title: `e2e line ${externalId}`,
    contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
    gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
    platforms: [TABLETOP],
  });

  const product = (externalId: string, gameExternalId: string) => ({
    externalId,
    title: `e2e handbook ${externalId}`,
    kind: proto.ProductKind.PRODUCT_KIND_BOOK,
    gameType: proto.GameType.GAME_TYPE_TABLETOP_ROLE_PLAYING_GAME,
    platform: TABLETOP,
    gameLinks: [{ gameExternalId, role: proto.ProductGameRole.PRODUCT_GAME_ROLE_PLAYS }],
  });

  /** A game external id the DataGateway stand-in answers as not found. */
  const MISSING = 'family:missing';

  let db: TestDatabase;
  let actors: Actors;
  let connection: Redis;
  let gatewayWorker: Worker;
  let flows: FlowProducer;
  let gatewayId: string;

  /** What the stand-in answers for each product's external id. */
  const products = new Map<string, Partial<proto.ProductData>>();

  const importQueue = useWorker();
  isolateQueue(QueueNames.GatewayFetch);

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
    connection = new Redis({ ...testQueueConnection(), maxRetriesPerRequest: null });
    flows = new FlowProducer({ connection });
    gatewayWorker = new Worker(
      QueueNames.GatewayFetch,
      async (job) => {
        const { externalId } = job.data as { externalId: string };
        if (job.name === JobNames.ProductFetch) {
          return products.get(externalId);
        }

        if (externalId === MISSING) {
          throw new UnrecoverableError('not found');
        }

        return game(externalId);
      },
      { connection },
    );
  });

  beforeEach(async () => {
    products.clear();
    ({ id: gatewayId } = await db.client.dataGateway.create({
      data: {
        name: `gateway-${randomUUID()}`,
        enabled: false,
        connectionUrl: 'localhost',
        connectionPort: 50099,
        authType: AuthType.None,
      },
      select: { id: true },
    }));
  });

  afterAll(async () => {
    await gatewayWorker.close();
    await flows.close();
    await connection.quit();
    await db.close();
  });

  /** Starts a batch of one product job, as the coordinator does. */
  const startImport = async (actor: AuthenticatedActor, data: Partial<proto.ProductData> & { externalId: string }) => {
    products.set(data.externalId, data);
    const userId = actor.user.id;
    const correlationId = randomUUID();
    const { id: batchId } = await db.client.importBatch.create({
      data: { correlationId, userId },
      select: { id: true },
    });
    const payload = {
      correlationId,
      gatewayId,
      externalId: data.externalId,
      origin: ImportJobOrigin.Requested,
    };
    const { id: jobId } = await db.client.job.create({
      data: {
        type: JobType.ProductImport,
        status: JobStatus.Pending,
        initiatorType: InitiatorType.User,
        userId,
        batchId,
        idempotencyKey: productImportJobKey(batchId, gatewayId, data.externalId),
        payload,
      },
      select: { id: true },
    });

    await flows.add(
      buildProductFlow(
        { ...payload, jobId, batchId, initiatorType: InitiatorType.User, userId },
        { actor: { kind: 'user', userId }, correlationId },
      ),
    );

    return { batchId, jobId };
  };

  /** Starts the import and waits for the `jobs` import jobs it takes to finish. */
  const importProduct = async (
    actor: AuthenticatedActor,
    data: Partial<proto.ProductData> & { externalId: string },
    jobs: number,
  ) => {
    const queue = importQueue(QueueNames.GamesImport);
    const mark = await markQueueEvents(queue);
    const started = await startImport(actor, data);
    await drainQueue(queue, mark, jobs);

    return started;
  };

  const batchOf = async (actor: AuthenticatedActor, batchId: string) => {
    const { body } = await request(baseUrl).get(`/api/games/import/${batchId}`).set(actor.headers).expect(200);

    return body as { jobs: Record<string, unknown>[]; status: string };
  };

  const productBySource = async (externalId: string) =>
    (
      await db.client.productSource.findUniqueOrThrow({
        where: { gatewayId_externalId: { gatewayId, externalId } },
        select: { product: { include: { gameLinks: true } } },
      })
    ).product;

  it('imports a product and the game it plays, linked, and shows both jobs with their entity', async () => {
    const [importer, reader] = await Promise.all([actors.user(), actors.user()]);
    const word = `zz${randomUUID().slice(0, 8)}`;
    const data = product(`thing:${word}`, 'family:1');

    const { batchId, jobId } = await importProduct(importer, data, 2);

    const stored = await productBySource(data.externalId);
    const gameSource = await db.client.gameSource.findUniqueOrThrow({
      where: { gatewayId_externalId: { gatewayId, externalId: 'family:1' } },
      select: { gameId: true },
    });
    expect(stored.reach).toBe(Reach.Public);
    expect(stored.gameLinks).toMatchObject([{ gameId: gameSource.gameId, role: ProductGameRole.Plays }]);
    expect(
      await db.client.user.findUniqueOrThrow({
        where: { id: stored.createdById ?? '' },
        select: { isServiceAccount: true },
      }),
    ).toEqual({ isServiceAccount: true });

    const batch = await batchOf(reader, batchId);
    expect(batch.status).toBe(ImportBatchStatus.Completed);
    expect(batch.jobs).toEqual([
      expect.objectContaining({
        jobId,
        entity: ImportEntity.Product,
        productId: stored.id,
        productTitle: data.title,
      }),
      expect.objectContaining({
        entity: ImportEntity.Game,
        origin: ImportJobOrigin.AddedLinkedGame,
        parentJobId: jobId,
        gameId: gameSource.gameId,
      }),
    ]);

    // Another user finds it among the server's products, with its game. A
    // tabletop RPG's books are left out of a search unless asked for.
    const { body: search } = await request(baseUrl)
      .get('/api/products/search')
      .query({ query: word, includeExternal: 'false', excludedGameTypes: '' })
      .set(reader.headers)
      .expect(200);
    expect(search.resultsBySource.local).toEqual([
      expect.objectContaining({
        productId: stored.id,
        games: [expect.objectContaining({ gameId: gameSource.gameId, role: ProductGameRole.Plays })],
      }),
    ]);

    const { body: unread } = await request(baseUrl).get('/api/notifications/unread').set(importer.headers).expect(200);
    expect(unread).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: NotificationType.ProductImported,
          message: { title: `${data.title} was added to the game catalog` },
          target: { kind: 'product', productId: stored.id },
        }),
      ]),
    );
  });

  it('adds no second product when it is imported again, and tells nobody', async () => {
    const importer = await actors.user();
    const data = product('thing:again', 'family:2');
    await importProduct(importer, data, 2);
    const first = await productBySource(data.externalId);
    const told = () =>
      db.client.notification.count({ where: { userId: importer.user.id, type: NotificationType.ProductImported } });
    expect(await told()).toBe(1);

    const { batchId } = await importProduct(importer, data, 1);

    expect((await productBySource(data.externalId)).id).toBe(first.id);
    expect(await db.client.product.count({ where: { title: data.title } })).toBe(1);
    expect((await batchOf(importer, batchId)).jobs).toHaveLength(1);
    expect(await told()).toBe(1);
  });

  // The first run stored the product and then failed, before it told anyone.
  it('tells the importer of a product an earlier import stored but never announced', async () => {
    const importer = await actors.user();
    const data = product('thing:unannounced', 'family:3');
    await importProduct(importer, data, 2);
    await db.client.notification.deleteMany({ where: { userId: importer.user.id } });
    await db.client.productSource.updateMany({
      where: { gatewayId, externalId: data.externalId },
      data: { announcedAt: null },
    });

    await importProduct(importer, data, 1);

    expect(
      await db.client.notification.count({
        where: { userId: importer.user.id, type: NotificationType.ProductImported },
      }),
    ).toBe(1);
  });

  /** Import activity's entries from this test's DataGateway, once there are `count` or more. */
  const activity = (count: number) =>
    pollUntil(
      async () => {
        const entries = await db.client.importActivity.findMany({
          where: { gatewayId },
          select: { gameId: true, importedById: true, productId: true, title: true },
        });

        return entries.length >= count ? entries : undefined;
      },
      { description: `${count} import activity entries` },
    );

  it('lists the product and the game it added as two entries of import activity (#2062)', async () => {
    const importer = await actors.user();
    const data = product('thing:listed', 'family:5');

    await importProduct(importer, data, 2);

    const { id: productId } = await productBySource(data.externalId);
    const { gameId } = await db.client.gameSource.findUniqueOrThrow({
      where: { gatewayId_externalId: { gatewayId, externalId: 'family:5' } },
      select: { gameId: true },
    });
    const entries = await activity(2);
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(
      expect.arrayContaining([
        { gameId: null, importedById: importer.user.id, productId, title: data.title },
        { gameId, importedById: importer.user.id, productId: null, title: 'e2e line family:5' },
      ]),
    );
  });

  // The product belongs to the server, so deleting it takes an admin.
  it('lists a deleted product again when an import brings it back (#2062)', async () => {
    const [importer, admin] = [await actors.user(), await actors.admin()];
    const data = product('thing:returning', 'family:6');
    await importProduct(importer, data, 2);
    await activity(2);
    const { id: productId } = await productBySource(data.externalId);
    await request(baseUrl).delete(`/api/products/${productId}`).set(admin.headers).expect(200);

    await importProduct(importer, data, 1);

    const entries = await activity(3);
    expect(entries.map((entry) => entry.productId).sort()).toEqual([null, productId, productId].sort());
  });

  // The product stays, without that link.
  it('keeps the product when a game it adds fails, and the batch is PartiallyCompleted', async () => {
    const importer = await actors.user();
    const data = product('thing:lonely', MISSING);

    const { batchId } = await startImport(importer, data);

    const batch = await pollUntil(
      async () => {
        const read = await batchOf(importer, batchId);

        return read.status === ImportBatchStatus.PartiallyCompleted ? read : undefined;
      },
      { description: 'the batch to be PartiallyCompleted', timeoutMs: 30_000 },
    );
    expect(batch.jobs).toEqual([
      expect.objectContaining({ entity: ImportEntity.Product, status: JobStatus.Completed }),
      expect.objectContaining({ entity: ImportEntity.Game, status: JobStatus.Failed }),
    ]);
    expect((await productBySource(data.externalId)).gameLinks).toEqual([]);
  });

  // As BoardGameGeek sends a board game accessory, which names the games it
  // supports (#1580).
  it('adds the first game an accessory names, and links another once it is imported', async () => {
    const importer = await actors.user();
    const [first, second, third] = ['thing:first', 'thing:second', 'thing:third'];
    const accessory = {
      externalId: 'thing:insert',
      title: 'e2e insert',
      kind: proto.ProductKind.PRODUCT_KIND_ACCESSORY,
      gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
      platform: TABLETOP,
      gameLinks: [first, second, third].map((gameExternalId) => ({
        gameExternalId,
        role: proto.ProductGameRole.PRODUCT_GAME_ROLE_SUPPORTS,
      })),
    };
    const gameIdOf = async (externalId: string) =>
      (
        await db.client.gameSource.findUnique({
          where: { gatewayId_externalId: { gatewayId, externalId } },
          select: { gameId: true },
        })
      )?.gameId;
    const linkedGames = async () =>
      (await productBySource(accessory.externalId)).gameLinks.map(({ gameId }) => gameId).sort();

    const { batchId } = await importProduct(importer, accessory, 2);

    expect((await batchOf(importer, batchId)).jobs).toHaveLength(2);
    expect(await Promise.all([second, third].map(gameIdOf))).toEqual([undefined, undefined]);
    expect(await linkedGames()).toEqual([await gameIdOf(first)]);

    // Something that plays the second game brings it into the catalog.
    await importProduct(importer, product('thing:rulebook', second), 2);

    expect(await linkedGames()).toEqual([await gameIdOf(first), await gameIdOf(second)].sort());
  });

  // Refused before the coordinator is asked, so no coordinator is needed.
  it('refuses more than 100 products at once with its own code', async () => {
    const importer = await actors.user();

    const { body } = await request(baseUrl)
      .post('/api/products/import')
      .set(importer.headers)
      .send({
        correlationId: randomUUID(),
        products: Array.from({ length: 101 }, (_, index) => ({ gatewayId, externalId: `thing:${index}` })),
      })
      .expect(400);

    expect(body).toMatchObject({ code: 'IMPORT_TOO_MANY_PRODUCTS', max: 100, requested: 101 });
  });
});
