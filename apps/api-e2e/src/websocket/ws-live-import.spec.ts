import { InitiatorType, JobStatus, JobType } from '@bge/database';
import { importBatchTopic, ImportJobOrigin, ImportLiveFrames, JobNames, QueueNames } from '@bge/game-import';
import type { LiveFrame, LiveSubscribed } from '@bge/live';
import { LIVE_NAMESPACE, LIVE_TOPIC_NOT_FOUND, LiveEvents } from '@bge/live';
import { wrapJobData } from '@bge/queue-actor-context';
import type { WsErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Socket } from 'socket.io-client';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import { connect, nextEvent, openSocket } from '../support/socket';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { useWorker } from '../support/worker';

/** The data of an `import:job-failed` frame: ids and a status only (#1541). */
interface JobFailedData {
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
    const batchId = randomUUID();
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
      data: { jobId: batch.jobId, externalId: EXTERNAL_ID, status: JobStatus.Failed },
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
});
