import { PermissionOwner, SystemRole } from '@bge/database';
import { LIVE_NAMESPACE, LiveEvents } from '@bge/live';
import { RolePermissionChangedEvent } from '@bge/permission-catalog';
import type { UserWithRoles } from '@bge/permissions';
import type { ServerLogFrameData, ServerLogLevel, ServerLogMessage } from '@bge/server-logs';
import { SERVER_LOG_LEVELS, serverLogChannel, ServerLogFrames, serverLogTopic } from '@bge/server-logs';
import { catalogPermission } from '@bge/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { randomUUID } from 'node:crypto';
import type { Socket as ClientSocket } from 'socket.io-client';
import type { LiveHarness } from './testing/live-harness';
import { roleGraph, startLiveHarness, until } from './testing/live-harness';

const ADMIN = 'admin';
const USER = 'user';

/** One process's flush, with one record at each of `levels`. */
const flush = (text: string, ...levels: ServerLogLevel[]): ServerLogMessage => ({
  instance: 'instance-1',
  levels: Object.fromEntries(
    levels.map((level) => [
      level,
      { dropped: 0, records: [{ fields: { context: 'Spec' }, message: text, time: 1, truncated: false }] },
    ]),
  ),
  processRole: 'worker',
});

/** The server's logs over a real socket.io server and client (#876). */
describe('the server log live topics (over a real socket) (#876)', () => {
  /** The users whose permissions hold `manage:server_log`, as an Admin's do. */
  const admins = new Set<string>();

  let harness: LiveHarness;

  const graphOf = (userId: string): UserWithRoles =>
    ({
      ...roleGraph(userId),
      roles: admins.has(userId)
        ? [
            {
              role: {
                name: SystemRole.Admin,
                permissions: [{ permission: catalogPermission('manage:server_log') }],
              },
            },
          ]
        : [],
    }) as unknown as UserWithRoles;

  /** Hands the relay a message, as Redis delivers what a process published. */
  const publish = (message: ServerLogMessage): void => {
    harness.sockets.subscriber.emit('message', serverLogChannel(harness.sockets.options.db), JSON.stringify(message));
  };

  /** The data of every `server-logs:records` frame the socket receives from now on. */
  const recordsOf = (socket: ClientSocket): ServerLogFrameData[] => {
    const received: ServerLogFrameData[] = [];
    socket.on(ServerLogFrames.Records, (frame: { data: ServerLogFrameData }) => received.push(frame.data));

    return received;
  };

  const textsOf = (received: readonly ServerLogFrameData[]) =>
    received.flatMap(({ records }) => records.map(({ message }) => message));

  const adminFollowing = async (levels: readonly ServerLogLevel[], transports?: string[]): Promise<ClientSocket> => {
    const socket = await harness.connectedAs(ADMIN, LIVE_NAMESPACE, transports);
    for (const level of levels) {
      await harness.subscribed(socket, serverLogTopic(level));
    }

    return socket;
  };

  beforeAll(async () => {
    harness = await startLiveHarness({
      permissions: {
        getUserRoleGraph: async (userId: string) => graphOf(userId),
        loadUserRoleGraphs: async (userIds: readonly string[]) =>
          new Map(userIds.map((userId) => [userId, graphOf(userId)])),
      },
    });
  });

  beforeEach(() => {
    admins.clear();
    admins.add(ADMIN);
  });

  afterEach(async () => {
    await harness.reset();
  });

  afterAll(async () => {
    await harness.close();
    expect(harness.sockets.subscriber.disconnect).toHaveBeenCalledTimes(1);
  });

  it('sends a frame of the published shape, on the live topic of its level (#876)', async () => {
    const socket = await adminFollowing(['info']);
    const frames = harness.framesOf(socket);

    publish(flush('hello', 'info', 'error'));
    await harness.sentinel(socket, ADMIN);

    expect(frames).toEqual([
      {
        args: [
          {
            data: {
              dropped: 0,
              instance: 'instance-1',
              level: 'info',
              processRole: 'worker',
              records: [{ fields: { context: 'Spec' }, message: 'hello', time: 1, truncated: false }],
            },
            topic: 'server:logs:info',
          },
        ],
        event: 'server-logs:records',
      },
      { args: [{}], event: 'sentinel' },
    ]);
  });

  // `volatile` frames sent in one tick delivered only the first.
  it('one socket following all six levels gets all six (#876)', async () => {
    const socket = await adminFollowing(SERVER_LOG_LEVELS);
    const received = recordsOf(socket);

    publish(flush('all', ...SERVER_LOG_LEVELS));
    await harness.sentinel(socket, ADMIN);

    expect(received.map(({ level }) => level)).toEqual([...SERVER_LOG_LEVELS]);
  });

  it.each([
    ['WebSocket', ['websocket']],
    ['long polling', ['polling']],
    ['a connection that starts polling and is upgraded meanwhile', ['polling', 'websocket']],
  ])(
    'a burst past the queue limit is counted, and delivery goes on after it (#876), over %s',
    async (_, transports) => {
      const socket = await adminFollowing(['info'], transports);
      const received = recordsOf(socket);

      for (let count = 0; count < 25; count++) {
        publish(flush(`burst ${count}`, 'info'));
      }

      await harness.sentinel(socket, ADMIN);
      expect(received.length).toBeGreaterThan(0);
      expect(received.length).toBeLessThan(25);

      publish(flush('last', 'info'));
      await until(() => textsOf(received).includes('last'));

      const dropped = received.reduce((sum, frame) => sum + frame.dropped, 0);
      expect(textsOf(received).length + dropped).toBe(26);
    },
  );

  it('goes on delivering after its transport is upgraded (#876)', async () => {
    const socket = await adminFollowing(['info'], ['polling', 'websocket']);
    const received = recordsOf(socket);
    await until(() => harness.serverSocketOf(socket).conn.transport.name === 'websocket');

    for (let count = 0; count < 25; count++) {
      publish(flush(`after ${count}`, 'info'));
      await until(() => received.length === count + 1);
    }

    expect(received.every(({ dropped }) => dropped === 0)).toBe(true);
  });

  it('more messages than the queue limit all arrive when the client keeps up (#876)', async () => {
    const socket = await adminFollowing(['info']);
    const received = recordsOf(socket);

    for (let count = 0; count < 25; count++) {
      const arrived = new Promise((resolve) => socket.once(ServerLogFrames.Records, resolve));
      publish(flush(`message ${count}`, 'info'));
      await arrived;
    }

    expect(received).toHaveLength(25);
    expect(received.every(({ dropped }) => dropped === 0)).toBe(true);
  });

  it('a socket following nothing gets nothing (#876)', async () => {
    const socket = await harness.connectedAs(ADMIN);
    const received = recordsOf(socket);

    publish(flush('unheard', ...SERVER_LOG_LEVELS));
    await harness.sentinel(socket, ADMIN);

    expect(received).toEqual([]);
  });

  it('refuses a user as if the live topic did not exist (#876)', async () => {
    const socket = await harness.connectedAs(USER);

    await expect(
      harness.subscribe(socket, { correlationId: randomUUID(), topic: serverLogTopic('info') }),
    ).resolves.toMatchObject({ refused: { code: 'LIVE_TOPIC_NOT_FOUND', statusCode: 404 } });
  });

  it('a catalog edit that takes the permission stops delivery and answers topic:revoked (#876)', async () => {
    const socket = await adminFollowing(['info', 'error']);
    const received = recordsOf(socket);
    const revoked: unknown[] = [];
    socket.on(LiveEvents.Revoked, (frame) => revoked.push(frame));
    publish(flush('before', 'info', 'error'));
    await harness.sentinel(socket, ADMIN);
    expect(received).toHaveLength(2);

    admins.clear();
    const grant = {
      managedBy: PermissionOwner.System,
      permissionSlug: 'manage:server_log',
      revokedAt: null,
      roleName: SystemRole.Admin,
    };
    harness.app
      .get(EventEmitter2)
      .emit(
        RolePermissionChangedEvent.eventName,
        new RolePermissionChangedEvent(
          'grant-1',
          grant,
          { ...grant, managedBy: PermissionOwner.Admin, revokedAt: new Date() },
          new Date(),
        ),
      );
    await until(() => revoked.length === 2);
    publish(flush('after', 'info', 'error'));
    await harness.sentinel(socket, ADMIN);

    expect(revoked).toEqual(
      expect.arrayContaining([
        { code: 'LIVE_TOPIC_NOT_FOUND', topic: 'server:logs:info' },
        { code: 'LIVE_TOPIC_NOT_FOUND', topic: 'server:logs:error' },
      ]),
    );
    expect(textsOf(received)).toEqual(['before', 'before']);
    expect(harness.membersOf(serverLogTopic('info'))).toEqual([]);
  });

  // The adapter's `broadcast` is what writes a room's frame to the Redis stream every api process reads.
  it('nothing is written to the shared Socket.IO stream (#876)', async () => {
    const socket = await adminFollowing(['info']);
    const received = recordsOf(socket);
    const broadcast = jest.spyOn(harness.namespace.adapter, 'broadcast');

    publish(flush('direct', 'info'));
    await until(() => received.length === 1);

    expect(broadcast).not.toHaveBeenCalled();
  });
});
