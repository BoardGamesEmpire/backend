import { InitiatorType, JobStatus, JobType, ResourceType } from '@bge/database';
import {
  importBatchTopic,
  ImportEntity,
  ImportJobOrigin,
  ImportLiveFrames,
  JobNames,
  QueueNames,
} from '@bge/game-import';
import type { LiveFrame, LiveSubscribed } from '@bge/live';
import { LIVE_NAMESPACE, LIVE_PRESENCE_TTL_MS, LIVE_TOPIC_NOT_FOUND, LiveEvents, livePresenceKey } from '@bge/live';
import { RedisLivePresence } from '@bge/live-emitter';
import { wrapJobData } from '@bge/queue-actor-context';
import type { WsErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { batchEnvelope } from '../game-import/import-wire';
import { requireBaseUrl } from '../support/e2e-env';
import { connectToHarnessRedis } from '../support/redis-reset';
import { connect, nextEvent, openSocket } from '../support/socket';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { useWorker } from '../support/worker';

/** The data of an `import:job-failed` frame: ids, the entity and a status only (#1541, #1576). */
interface JobFailedData {
  readonly entity: string;
  readonly externalId: string;
  readonly jobId: string;
  readonly status: string;
}

const IMPORT_FRAMES: readonly string[] = Object.values(ImportLiveFrames);

/**
 * Import progress as a live topic, end to end (#1541): a frame the real worker
 * publishes through the Redis stream reaches a socket on the api (#1538).
 *
 * The batch is arranged directly in the database, as `import-read-scope.spec.ts`
 * arranges its batches, and the worker gets a game import job with no fetch
 * child. The processor finds no game data among its children and fails the job
 * on its only attempt, so the worker's terminal failure path marks the row
 * Failed and emits the failure its listener publishes. No DataGateway is
 * reached: what is under test is the frame's path out of the worker, not an
 * import.
 */
describe('WebSocket live import topic (#1541)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const EXTERNAL_ID = 'ext-1';

  let db: TestDatabase;
  let actors: Actors;
  const sockets: Socket[] = [];

  const workerQueue = useWorker();

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterEach(() => {
    for (const socket of sockets.splice(0)) {
      socket.disconnect();
    }
  });

  afterAll(async () => {
    await db.close();
  });

  const connectedSocket = async (actor: SessionActor): Promise<Socket> => {
    const socket = openSocket(baseUrl, LIVE_NAMESPACE, actor.credentials);
    sockets.push(socket);
    await connect(socket);

    return socket;
  };

  const subscribe = async (socket: Socket, topic: string): Promise<void> => {
    const correlationId = randomUUID();
    const subscribed = nextEvent<LiveSubscribed<unknown>>(socket, LiveEvents.Subscribed);
    socket.emit(LiveEvents.Subscribe, { topic, correlationId });

    expect(await subscribed).toMatchObject({ topic, correlationId });
  };

  /** A batch of one running base job, owned by `userId`. */
  const arrangeBatch = async (userId: string): Promise<{ batchId: string; jobId: string }> => {
    const { id: batchId } = await db.client.importBatch.create({
      data: { correlationId: randomUUID(), userId },
      select: { id: true },
    });
    const { id: jobId } = await db.client.job.create({
      data: {
        type: JobType.GameImport,
        status: JobStatus.Running,
        initiatorType: InitiatorType.User,
        userId,
        batchId,
        parentJobId: null,
        payload: { correlationId: randomUUID(), externalId: EXTERNAL_ID, origin: ImportJobOrigin.Requested },
      },
      select: { id: true },
    });

    return { batchId, jobId };
  };

  /**
   * Enqueues the batch's game import job without a fetch child, so the real
   * worker fails it for good on its first attempt.
   */
  const enqueueFailingImport = async (userId: string, batch: { batchId: string; jobId: string }): Promise<void> => {
    const correlationId = randomUUID();

    await workerQueue(QueueNames.GamesImport).add(
      JobNames.GameImport,
      wrapJobData(
        {
          batchId: batch.batchId,
          correlationId,
          externalId: EXTERNAL_ID,
          gatewayId: randomUUID(),
          initiatorType: InitiatorType.User,
          jobId: batch.jobId,
          origin: ImportJobOrigin.Requested,
          userId,
        },
        { actor: { kind: 'user', userId }, correlationId },
      ),
      { attempts: 1 },
    );
  };

  /**
   * Runs `use` with a connection to the sockets database (#1538). The helper's
   * connection is for the cache database, so it is pointed at the sockets one.
   */
  const withSocketsRedis = async <T>(use: (client: ReturnType<typeof connectToHarnessRedis>) => Promise<T>) => {
    const client = connectToHarnessRedis({ ...process.env, REDIS_DATABASE: process.env['REDIS_WEBSOCKET_DATABASE'] });

    try {
      return await use(client);
    } finally {
      await client.quit();
    }
  };

  /**
   * How many unexpired presence entries a live topic has on the sockets
   * database (#1538): a `ZCOUNT` from Redis's own now on, as `LIVE_PRESENCE`'s
   * script counts them.
   */
  const presenceCount = (topic: string): Promise<number> =>
    withSocketsRedis(async (client) => {
      const [seconds, micros] = await client.time();
      const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);

      return client.zcount(livePresenceKey(topic), now, '+inf');
    });

  /** What `LIVE_PRESENCE` answers for a live topic, its script run on the real server (#1538). */
  const isWatched = (topic: string): Promise<boolean> =>
    withSocketsRedis((client) => new RedisLivePresence(client).isWatched(topic));

  /** Waits for a live topic's presence count to reach `expected`. */
  const presenceReaches = (topic: string, expected: number): Promise<number> =>
    pollUntil(
      async () => {
        const count = await presenceCount(topic);

        return count === expected ? count : undefined;
      },
      { description: `presence of ${topic} to be ${expected}` },
    );

  /** Collects every import frame `socket` receives, whatever its live topic. */
  const importFramesOn = (socket: Socket): string[] => {
    const received: string[] = [];
    socket.onAny((event: string) => {
      if (IMPORT_FRAMES.includes(event)) {
        received.push(event);
      }
    });

    return received;
  };

  it('a job the worker fails reaches the subscribed socket as import:job-failed (#1541)', async () => {
    const owner = await actors.user();
    const batch = await arrangeBatch(owner.user.id);
    const topic = importBatchTopic(batch.batchId);
    const socket = await connectedSocket(owner);
    await subscribe(socket, topic);

    const failed = nextEvent<LiveFrame<JobFailedData>>(socket, ImportLiveFrames.JobFailed);
    await enqueueFailingImport(owner.user.id, batch);

    expect(await failed).toEqual({
      topic,
      data: { entity: ImportEntity.Game, jobId: batch.jobId, externalId: EXTERNAL_ID, status: JobStatus.Failed },
    });
  });

  it('a socket subscribed to nothing receives no import frame (#1538)', async () => {
    const owner = await actors.user();
    const batch = await arrangeBatch(owner.user.id);
    const topic = importBatchTopic(batch.batchId);
    const [following, idle] = await Promise.all([connectedSocket(owner), connectedSocket(owner)]);
    await subscribe(following, topic);
    const idleFrames = importFramesOn(idle);

    const startedAt = Date.now();
    const failed = nextEvent<LiveFrame<JobFailedData>>(following, ImportLiveFrames.JobFailed);
    await enqueueFailingImport(owner.user.id, batch);
    await failed;

    // The control: the frame reached the socket that follows the batch. The
    // idle socket, of the same user, gets the same time again and a second.
    await sleep(Date.now() - startedAt + 1_000);

    expect(idleFrames).toEqual([]);
  });

  /**
   * A frame goes to every subscriber of the batch, whichever job it names, so
   * it can't leave out a job one of them may not read, as REST does. An actor
   * denied one job of the batch keeps the REST read, clipped, and is refused
   * the topic (#1541).
   *
   * The denial is arranged before the actor's socket connects, so the first
   * ability built for them already holds it.
   */
  it('a subscriber denied one job of the batch is refused the topic, and REST still serves them the rest (#1541)', async () => {
    const [owner, granter] = await Promise.all([actors.user(), actors.user()]);
    const batch = await arrangeBatch(owner.user.id);
    const { id: expansionId } = await db.client.job.create({
      data: {
        type: JobType.GameImport,
        status: JobStatus.Pending,
        initiatorType: InitiatorType.User,
        userId: owner.user.id,
        batchId: batch.batchId,
        parentJobId: batch.jobId,
        payload: { correlationId: randomUUID(), externalId: 'ext-2', origin: ImportJobOrigin.ChosenExpansion },
      },
      select: { id: true },
    });
    const readJob = await db.client.permission.findFirstOrThrow({ where: { slug: 'read:job' }, select: { id: true } });
    await db.client.userPermission.create({
      data: {
        userId: owner.user.id,
        permissionId: readJob.id,
        resourceType: ResourceType.Job,
        resourceId: expansionId,
        inverted: true,
        grantedById: granter.user.id,
      },
    });

    const socket = await connectedSocket(owner);
    const correlationId = randomUUID();
    const refused = nextEvent<WsErrorPayload>(socket, WsErrorEvents.Exception);
    socket.emit(LiveEvents.Subscribe, { topic: importBatchTopic(batch.batchId), correlationId });

    expect(await refused).toMatchObject({
      statusCode: 404,
      code: LIVE_TOPIC_NOT_FOUND,
      pattern: LiveEvents.Subscribe,
      correlationId,
    });

    // The control: REST admits them, and leaves out the job they are denied.
    const read = batchEnvelope(
      await request(baseUrl).get(`/api/games/import/${batch.batchId}`).set(owner.credentials.headers).expect(200),
      'GET /api/games/import/:batchId with one job denied',
    );
    expect(read.jobs.map((job) => job.jobId)).toEqual([batch.jobId]);
  });

  it('an unknown batch is refused with the not-found code, as REST answers 404 (#1541)', async () => {
    const owner = await actors.user();
    const batchId = randomUUID();
    const socket = await connectedSocket(owner);
    const correlationId = randomUUID();

    const refused = nextEvent<WsErrorPayload>(socket, WsErrorEvents.Exception);
    socket.emit(LiveEvents.Subscribe, { topic: importBatchTopic(batchId), correlationId });

    expect(await refused).toMatchObject({
      statusCode: 404,
      code: LIVE_TOPIC_NOT_FOUND,
      pattern: LiveEvents.Subscribe,
      correlationId,
    });

    await request(baseUrl).get(`/api/games/import/${batchId}`).set(owner.credentials.headers).expect(404);
  });

  describe('presence (#1538)', () => {
    it('counts the api instance while a socket follows the batch, and stops when it unsubscribes', async () => {
      const owner = await actors.user();
      const batch = await arrangeBatch(owner.user.id);
      const topic = importBatchTopic(batch.batchId);
      const socket = await connectedSocket(owner);
      expect(await presenceCount(topic)).toBe(0);

      await subscribe(socket, topic);
      await presenceReaches(topic, 1);
      expect(await isWatched(topic)).toBe(true);

      socket.emit(LiveEvents.Unsubscribe, { topic });
      await presenceReaches(topic, 0);
      expect(await isWatched(topic)).toBe(false);
    });

    // An instance that died without cleaning up leaves an entry that no longer
    // counts. While another instance keeps the key alive nothing else removes
    // it, and each api start brings a new instance id, so the write drops it.
    it('drops an expired entry of another instance when it records this one, without counting it first', async () => {
      const owner = await actors.user();
      const batch = await arrangeBatch(owner.user.id);
      const topic = importBatchTopic(batch.batchId);
      const key = livePresenceKey(topic);
      await withSocketsRedis(async (client) => {
        await client.zadd(key, 1, 'dead-instance');
        await client.pexpire(key, LIVE_PRESENCE_TTL_MS);
      });
      expect(await presenceCount(topic)).toBe(0);
      expect(await isWatched(topic)).toBe(false);

      const socket = await connectedSocket(owner);
      await subscribe(socket, topic);
      await presenceReaches(topic, 1);

      const members = await withSocketsRedis((client) => client.zrange(key, '0', '-1'));
      expect(members).not.toContain('dead-instance');
      expect(members).toHaveLength(1);
    });

    // The adapter's `delete-room` still fires when a socket leaves its rooms by
    // disconnecting, which is how presence needs no hook in the disconnect path.
    it('stops counting the api instance when the last socket disconnects without unsubscribing', async () => {
      const owner = await actors.user();
      const batch = await arrangeBatch(owner.user.id);
      const topic = importBatchTopic(batch.batchId);
      const socket = await connectedSocket(owner);
      await subscribe(socket, topic);
      await presenceReaches(topic, 1);

      socket.disconnect();

      await presenceReaches(topic, 0);
    });
  });
});
