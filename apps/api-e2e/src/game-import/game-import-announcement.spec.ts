import { AuthType, ContentType, InitiatorType, JobStatus, JobType, NotificationType } from '@bge/database';
import type { GameImportJobPayload } from '@bge/game-import';
import { importJobKey, ImportJobOrigin, JobNames, QueueNames } from '@bge/game-import';
import { wrapJobData } from '@bge/queue-actor-context';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import * as proto from '@boardgamesempire/proto-gateway';
import { randomUUID } from 'node:crypto';
import { requireBaseUrl } from '../support/e2e-env';
import { drainQueue, markQueueEvents } from '../support/queues';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { useWorker } from '../support/worker';

/**
 * Which import of a game announces it, through the real worker (#2069): the
 * first to complete, whoever stored the game.
 *
 * No coordinator or gateway worker runs here. Each import job carries its game,
 * as one added by a batched fetch does.
 */
describe('announcing an imported game (#2069)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const EXTERNAL_ID = 'thing:13';

  let db: TestDatabase;
  let actors: Actors;
  let gatewayId: string;

  const importQueue = useWorker();

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  beforeEach(async () => {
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
    await db.close();
  });

  /** The game as a DataGateway sends it over gRPC, which leaves empty lists out. */
  const gameData = {
    externalId: EXTERNAL_ID,
    title: 'e2e Catan',
    contentType: proto.ContentType.CONTENT_TYPE_BASE_GAME,
    gameType: proto.GameType.GAME_TYPE_BOARD_GAME,
    platforms: [{ externalId: 'tabletop', name: 'Tabletop', platformType: proto.PlatformType.PLATFORM_TYPE_TABLETOP }],
  } as unknown as proto.GameData;

  /** Imports a game for the user in a batch of its own, and waits for its job to finish. */
  const importGame = async (actor: AuthenticatedActor, game = gameData) => {
    const userId = actor.user.id;
    const correlationId = randomUUID();
    const { id: batchId } = await db.client.importBatch.create({
      data: { correlationId, userId },
      select: { id: true },
    });
    const { id: jobId } = await db.client.job.create({
      data: {
        type: JobType.GameImport,
        status: JobStatus.Running,
        initiatorType: InitiatorType.User,
        userId,
        batchId,
        idempotencyKey: importJobKey(batchId, gatewayId, EXTERNAL_ID),
        payload: { externalId: EXTERNAL_ID, gatewayId, origin: ImportJobOrigin.Requested },
      },
      select: { id: true },
    });
    const payload: GameImportJobPayload = {
      batchId,
      correlationId,
      externalId: EXTERNAL_ID,
      gameData: game,
      gatewayId,
      initiatorType: InitiatorType.User,
      jobId,
      origin: ImportJobOrigin.Requested,
      userId,
    };

    const queue = importQueue(QueueNames.GamesImport);
    const mark = await markQueueEvents(queue);
    await queue.add(JobNames.GameImport, wrapJobData(payload, { actor: { kind: 'user', userId }, correlationId }), {
      jobId,
    });
    await drainQueue(queue, mark, 1);
  };

  /** Everyone told of the game, and how often import activity lists it. */
  const announcements = async () => ({
    activity: await db.client.importActivity.count({ where: { gatewayId } }),
    told: (
      await db.client.notification.findMany({
        where: { type: NotificationType.GameImported },
        select: { userId: true },
      })
    ).map(({ userId }) => userId),
  });

  /** When an import announced the game. */
  const announcedAt = async () =>
    (
      await db.client.gameSource.findUniqueOrThrow({
        where: { gatewayId_externalId: { gatewayId, externalId: EXTERNAL_ID } },
        select: { announcedAt: true },
      })
    ).announcedAt;

  /** The listeners write after the job is done, so an expected row is waited for. */
  const announcedOnce = () =>
    pollUntil(
      async () => {
        const found = await announcements();

        return found.activity > 0 && found.told.length > 0 ? found : undefined;
      },
      { description: 'the import’s notification and import activity' },
    );

  // The state a run leaves that stored the game and then failed, or was cut off.
  it('tells the importer of a game an earlier import stored but never announced', async () => {
    const importer = await actors.user();
    const { id: gameId } = await db.client.game.create({
      data: { title: 'e2e Catan', gameSources: { create: { gatewayId, externalId: EXTERNAL_ID } } },
      select: { id: true },
    });

    await importGame(importer);

    await expect(announcedOnce()).resolves.toEqual({ activity: 1, told: [importer.user.id] });
    await expect(
      db.client.gameSource.findUniqueOrThrow({
        where: { gatewayId_externalId: { gatewayId, externalId: EXTERNAL_ID } },
        select: { announcedAt: true, gameId: true },
      }),
    ).resolves.toEqual({ announcedAt: expect.any(Date), gameId });
  });

  // The earlier import had the expansion as chosen with its base game. This one
  // hasn't, and the DataGateway names no base game, so only the link says so.
  it("announces an expansion an earlier import linked as one, and tells its base game's watchers", async () => {
    const [importer, watcher] = [await actors.user(), await actors.user()];
    const { id: baseGameId } = await db.client.game.create({
      data: { title: 'e2e Catan', watched: { create: { userId: watcher.user.id } } },
      select: { id: true },
    });
    await db.client.game.create({
      data: {
        title: 'e2e Seafarers',
        contentType: ContentType.Expansion,
        gameSources: { create: { gatewayId, externalId: EXTERNAL_ID } },
        expansionEntries: { create: { baseGameId } },
      },
    });

    await importGame(importer, {
      ...gameData,
      title: 'e2e Seafarers',
      contentType: proto.ContentType.CONTENT_TYPE_EXPANSION,
    });

    const told = await pollUntil(
      async () => {
        const rows = await db.client.notification.findMany({ select: { type: true, userId: true } });

        return rows.length >= 2 ? rows : undefined;
      },
      { description: 'the importer’s and the watcher’s notifications' },
    );
    expect(told).toHaveLength(2);
    expect(told).toEqual(
      expect.arrayContaining([
        { type: NotificationType.ExpansionImported, userId: importer.user.id },
        { type: NotificationType.WatchedExpansionImported, userId: watcher.user.id },
      ]),
    );
    const activity = await pollUntil(
      async () => (await db.client.importActivity.findFirst({ where: { gatewayId } })) ?? undefined,
      { description: 'the import’s activity' },
    );
    expect(activity.isExpansion).toBe(true);
  });

  it('tells nobody when an announced game is imported again', async () => {
    const [first, second] = [await actors.user(), await actors.user()];
    await importGame(first);
    await expect(announcedOnce()).resolves.toEqual({ activity: 1, told: [first.user.id] });
    const claimed = await announcedAt();

    await importGame(second);

    // The claim is settled before the job is done, so a second one can't show up
    // late, as a listener's row could.
    await expect(announcedAt()).resolves.toEqual(claimed);
    await expect(announcements()).resolves.toEqual({ activity: 1, told: [first.user.id] });
  });
});
