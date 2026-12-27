import { InitiatorType, JobStatus, JobType } from '@bge/database';
import { ImportJobOrigin, JobNames, QueueNames } from '@bge/game-import';
import type { LiveFrame, LiveSubscribed } from '@bge/live';
import { LIVE_NAMESPACE, LIVE_TOPIC_NOT_FOUND, LiveEvents, SOCKET_IO_STREAM } from '@bge/live';
import { wrapJobData } from '@bge/queue-actor-context';
import type { ServerLogFrameData, ServerLogLevel } from '@bge/server-logs';
import { SERVER_LOG_LEVELS, ServerLogFrames, serverLogTopic } from '@bge/server-logs';
import type { WsErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'socket.io-client';
import { requireBaseUrl } from '../support/e2e-env';
import { connectToHarnessRedis } from '../support/redis-reset';
import { connect, nextEvent, openSocket } from '../support/socket';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { useWorker } from '../support/worker';

type RecordsFrame = LiveFrame<ServerLogFrameData>;

/**
 * A process notices a follower within 2 seconds and publishes 250 ms after a
 * record. The rest is room for a slow machine.
 */
const DELIVERY_TIMEOUT_MS = 15_000;

/** How often a wait for a record produces the record again: one logged before a process noticed is never sent. */
const REPEAT_MS = 500;

/** How long no frame may arrive before the server counts as quiet, and how long to wait for that. */
const QUIET_MS = 2_000;
const QUIET_TIMEOUT_MS = 20_000;

/**
 * The server's logs as live topics, end to end (#876): a record the real api or
 * worker writes reaches an Admin's socket on the api, by way of a Redis pub/sub
 * channel, and nobody else's.
 *
 * The worker is made to log by a game import job with no fetch child, which it
 * fails for good, as `ws-live-import.spec.ts` does.
 */
describe('WebSocket live server logs (#876)', () => {
  const baseUrl = requireBaseUrl(process.env);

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

  /** Follows `levels` as `actor`, and answers every frame of records as it arrives. */
  const follow = async (actor: SessionActor, levels: readonly ServerLogLevel[]): Promise<RecordsFrame[]> => {
    const socket = await connectedSocket(actor);
    const frames: RecordsFrame[] = [];
    socket.on(ServerLogFrames.Records, (frame: RecordsFrame) => frames.push(frame));

    for (const level of levels) {
      const topic = serverLogTopic(level);
      const subscribed = nextEvent<LiveSubscribed<unknown>>(socket, LiveEvents.Subscribed);
      socket.emit(LiveEvents.Subscribe, { topic, correlationId: randomUUID() });

      expect(await subscribed).toMatchObject({ topic });
    }

    return frames;
  };

  /** The `Cookie` header a browser signed in as `actor` sends. */
  const sessionCookie = async (actor: SessionActor): Promise<string> => {
    const response = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: baseUrl },
      body: JSON.stringify({ email: actor.user.email, password: actor.password }),
    });
    const cookie = response.headers
      .getSetCookie()
      .map((header) => header.split(';', 1)[0])
      .join('; ');

    if (response.status !== 200 || !cookie) {
      throw new Error(`sign-in failed for ${actor.user.email}: ${response.status} ${await response.text()}`);
    }

    return cookie;
  };

  /**
   * Sends a request whose address holds `marker` until the record of one
   * reaches `frames`, and answers the frame that holds it.
   */
  const requestUntilRecorded = (
    frames: readonly RecordsFrame[],
    marker: string,
    headers: Record<string, string>,
  ): Promise<RecordsFrame> =>
    pollUntil(
      async () => {
        const response = await fetch(`${baseUrl}/api/users/me?${marker}`, { headers });

        // 200: the request carried a credential the api accepted.
        expect(response.status).toBe(200);

        return frames.find(({ data }) => JSON.stringify(data.records).includes(marker));
      },
      { description: 'the record of a marked request', intervalMs: REPEAT_MS, timeoutMs: DELIVERY_TIMEOUT_MS },
    );

  /** A batch of one running base job, owned by `userId`, and its game import job queued for the worker to fail. */
  const enqueueFailingImport = async (userId: string): Promise<string> => {
    const correlationId = randomUUID();
    const externalId = 'ext-1';
    const origin = ImportJobOrigin.Requested;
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
        parentJobId: null,
        payload: { correlationId, externalId, origin },
      },
      select: { id: true },
    });

    await workerQueue(QueueNames.GamesImport).add(
      JobNames.GameImport,
      wrapJobData(
        {
          batchId,
          correlationId,
          externalId,
          gatewayId: randomUUID(),
          initiatorType: InitiatorType.User,
          jobId,
          origin,
          userId,
        },
        { actor: { kind: 'user', userId }, correlationId },
      ),
      { attempts: 1 },
    );

    return jobId;
  };

  /** Runs `use` with a connection to the sockets database, where the records are published. */
  const withSocketsRedis = async <T>(use: (client: ReturnType<typeof connectToHarnessRedis>) => Promise<T>) => {
    const client = connectToHarnessRedis({ ...process.env, REDIS_DATABASE: process.env['REDIS_WEBSOCKET_DATABASE'] });

    try {
      return await use(client);
    } finally {
      await client.quit();
    }
  };

  it('an Admin following info gets the api’s own record of a request, without its headers (#876)', async () => {
    const admin = await actors.admin();
    const cookie = await sessionCookie(admin);
    const frames = await follow(admin, ['info']);
    const marker = `marker-${randomUUID()}`;

    const frame = await requestUntilRecorded(frames, marker, { cookie, origin: baseUrl });

    expect(frame.topic).toBe(serverLogTopic('info'));
    expect(frame.data).toMatchObject({ level: 'info', processRole: 'api' });
    const record = frame.data.records.find((each) => JSON.stringify(each).includes(marker));
    expect(record?.fields).toMatchObject({
      req: { url: expect.stringContaining(marker) },
      res: { statusCode: 200 },
    });
    expect(record?.fields['req']).not.toHaveProperty('headers');
    expect(record?.fields['res']).not.toHaveProperty('headers');

    // Each cookie's value as it was sent, and the session token a signed one starts with.
    const values = cookie.split('; ').map((pair) => pair.slice(pair.indexOf('=') + 1));
    const secrets = values.flatMap((value) => [value, decodeURIComponent(value).split('.', 1)[0] ?? value]);
    const sent = JSON.stringify(frame);
    for (const secret of secrets) {
      expect(sent).not.toContain(secret);
    }
  });

  it('an Admin gets the worker’s records (#876)', async () => {
    const [admin, owner] = await Promise.all([actors.admin(), actors.user()]);
    const frames = await follow(admin, SERVER_LOG_LEVELS);
    const jobIds: string[] = [];

    const frame = await pollUntil(
      async () => {
        jobIds.push(await enqueueFailingImport(owner.user.id));

        return frames.find(
          ({ data }) => data.processRole === 'worker' && jobIds.some((id) => JSON.stringify(data.records).includes(id)),
        );
      },
      { description: 'the worker’s record of a failed import', intervalMs: REPEAT_MS, timeoutMs: DELIVERY_TIMEOUT_MS },
    );

    expect(frame.data.processRole).toBe('worker');
  });

  it('a Moderator and a user are refused as if the live topic did not exist (#876)', async () => {
    const refusedActors = await Promise.all([actors.moderator(), actors.user()]);

    for (const actor of refusedActors) {
      const socket = await connectedSocket(actor);
      const correlationId = randomUUID();
      const refused = nextEvent<WsErrorPayload>(socket, WsErrorEvents.Exception);
      socket.emit(LiveEvents.Subscribe, { topic: serverLogTopic('info'), correlationId });

      expect(await refused).toMatchObject({
        statusCode: 404,
        code: LIVE_TOPIC_NOT_FOUND,
        pattern: LiveEvents.Subscribe,
        correlationId,
      });
    }
  });

  // Delivering a record must write no record of its own: one that did would be
  // delivered in turn, without end. Such a loop sends a frame for each 250 ms
  // flush and never goes quiet, however slow the machine, while the last records
  // of a request that is over only take a moment to arrive.
  it('following every level feeds nothing back (#876)', async () => {
    const admin = await actors.admin();
    const frames = await follow(admin, SERVER_LOG_LEVELS);
    // A quiet spell says something only once records are known to arrive.
    await requestUntilRecorded(frames, `marker-${randomUUID()}`, admin.credentials.headers);

    let seen = frames.length;
    let quietSince = Date.now();
    const quiet = await pollUntil(
      async () => {
        if (frames.length !== seen) {
          seen = frames.length;
          quietSince = Date.now();
        }

        return Date.now() - quietSince >= QUIET_MS || undefined;
      },
      { description: () => `${QUIET_MS} ms with no new frame, after ${seen} frames`, timeoutMs: QUIET_TIMEOUT_MS },
    );

    expect(quiet).toBe(true);
  });

  it('leaves no log text in Redis (#876)', async () => {
    const admin = await actors.admin();
    const frames = await follow(admin, SERVER_LOG_LEVELS);
    const marker = `marker-${randomUUID()}`;
    await requestUntilRecorded(frames, marker, admin.credentials.headers);

    const { keys, stream } = await withSocketsRedis(async (client) => ({
      keys: await client.keys('bge:server-logs*'),
      // The stream the api processes share, where a frame sent to a room is kept.
      stream: JSON.stringify(await client.xrange(SOCKET_IO_STREAM.name, '-', '+')),
    }));

    expect(keys).toEqual([]);
    expect(stream).not.toContain(marker);
    expect(stream).not.toContain(ServerLogFrames.Records);
  });
});
