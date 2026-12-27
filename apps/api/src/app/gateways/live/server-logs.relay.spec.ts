import { liveTopicRoom } from '@bge/live';
import type { Redis } from '@bge/redis';
import type { ServerLogLevel, ServerLogMessage, ServerLogRecord } from '@bge/server-logs';
import { serverLogChannel, ServerLogFrames, serverLogTopic } from '@bge/server-logs';
import { Logger } from '@nestjs/common';
import { EventEmitter } from 'node:events';
import type { Namespace } from 'socket.io';
import { ServerLogsRelay } from './server-logs.relay';

const DATABASE = 4;
const CHANNEL = serverLogChannel(DATABASE);
const LIMIT = 16;

const record = (message: string): ServerLogRecord => ({ fields: {}, message, time: 1, truncated: false });

/** One process's flush, with one record for each of `levels`. */
const flush = (levels: Partial<Record<ServerLogLevel, readonly string[]>>, dropped = 0): ServerLogMessage => ({
  instance: 'instance-1',
  levels: Object.fromEntries(
    Object.entries(levels).map(([level, messages]) => [level, { dropped, records: messages.map(record) }]),
  ),
  processRole: 'worker',
});

/** The relay's own connection, whose subscribe settles as a test says. */
class FakeSubscriber extends EventEmitter {
  readonly disconnect = jest.fn();
  readonly subscribe = jest.fn<Promise<number>, [channel: string]>(() => Promise.resolve(1));
}

/** A socket on a connection that drains only when a test says so. */
const socketOn = (conn = new EventEmitter()) => ({ conn, emit: jest.fn() });

type FakeSocket = ReturnType<typeof socketOn>;

describe('ServerLogsRelay (#876)', () => {
  let duplicate: jest.Mock;
  let adapter: EventEmitter;
  let relay: ServerLogsRelay;
  let rooms: Map<string, Set<string>>;
  let sockets: Map<string, FakeSocket>;
  let subscriber: FakeSubscriber;
  let warn: jest.SpyInstance;

  /** Attaches the relay, and connects its connection to Redis. */
  const attach = (): void => {
    relay.attach({ adapter: Object.assign(adapter, { rooms }), sockets } as unknown as Namespace);
    subscriber.emit('ready');
  };

  const receive = (message: unknown): boolean => subscriber.emit('message', CHANNEL, JSON.stringify(message));

  /** Puts a socket in the rooms of `levels`, as following them does. */
  const following = (id: string, ...levels: ServerLogLevel[]): FakeSocket => {
    const socket = socketOn();
    sockets.set(id, socket);
    for (const level of levels) {
      const room = liveTopicRoom(serverLogTopic(level));
      rooms.set(room, (rooms.get(room) ?? new Set()).add(id));
    }

    return socket;
  };

  /** The data of every frame a socket was sent. */
  const dataOf = (socket: FakeSocket) => socket.emit.mock.calls.map(([, frame]) => frame.data);

  beforeEach(() => {
    adapter = new EventEmitter();
    rooms = new Map();
    sockets = new Map();
    subscriber = new FakeSubscriber();
    duplicate = jest.fn(() => subscriber);
    relay = new ServerLogsRelay({ duplicate, options: { db: DATABASE } } as unknown as Redis);
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });

  afterEach(() => jest.restoreAllMocks());

  it("subscribes on a connection of its own, with neither the shared client's timeout nor its retry limit", () => {
    attach();

    expect(duplicate).toHaveBeenCalledWith({
      autoResubscribe: false,
      commandTimeout: undefined,
      maxRetriesPerRequest: null,
    });
    expect(subscriber.subscribe.mock.calls).toEqual([[CHANNEL]]);
  });

  // The driver's own resubscribe leaves its rejection unhandled, which ends the process.
  it('subscribes again each time the connection is back (#876)', () => {
    attach();
    subscriber.emit('ready');

    expect(subscriber.subscribe.mock.calls).toEqual([[CHANNEL], [CHANNEL]]);
  });

  it('warns once of a subscribe refused on every reconnect, and again of one refused after it worked (#876)', async () => {
    subscriber.subscribe.mockRejectedValue(new Error('NOPERM'));
    attach();
    await new Promise(setImmediate);
    subscriber.emit('ready');
    subscriber.emit('ready');
    await new Promise(setImmediate);
    expect(warn).toHaveBeenCalledTimes(1);

    subscriber.subscribe.mockResolvedValueOnce(1);
    subscriber.emit('ready');
    await new Promise(setImmediate);
    subscriber.emit('ready');
    await new Promise(setImmediate);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('delivers to the followers of that level only', () => {
    attach();
    const info = following('a', 'info');
    const error = following('b', 'error');
    const neither = following('c');

    receive(flush({ info: ['one', 'two'] }, 3));

    expect(info.emit.mock.calls).toEqual([
      [
        ServerLogFrames.Records,
        {
          data: {
            dropped: 3,
            instance: 'instance-1',
            level: 'info',
            processRole: 'worker',
            records: [record('one'), record('two')],
          },
          topic: 'server:logs:info',
        },
      ],
    ]);
    expect(error.emit).not.toHaveBeenCalled();
    expect(neither.emit).not.toHaveBeenCalled();
  });

  it('skips an id with no local socket', () => {
    attach();
    const here = following('here', 'info');
    following('gone', 'info');
    sockets.delete('gone');

    receive(flush({ info: ['one'] }));

    expect(here.emit).toHaveBeenCalledTimes(1);
  });

  it('holds at 16 queued frames, then reports what the socket missed once it has drained (#876)', () => {
    attach();
    const socket = following('a', 'info', 'error');

    for (let count = 0; count < LIMIT; count++) {
      receive(flush({ info: ['sent'] }));
    }

    receive(flush({ info: ['missed', 'missed'] }, 5));
    receive(flush({ error: ['missed'], info: ['missed'] }));
    expect(socket.emit).toHaveBeenCalledTimes(LIMIT);

    socket.conn.emit('drain');
    receive(flush({ info: ['after'] }, 1));
    receive(flush({ info: ['later'] }));
    receive(flush({ error: ['after'] }));

    // Two records, five already dropped and one more record, on top of the frame's own one.
    expect(dataOf(socket).slice(LIMIT)).toMatchObject([
      { dropped: 9, level: 'info', records: [record('after')] },
      { dropped: 0, level: 'info', records: [record('later')] },
      { dropped: 1, level: 'error', records: [record('after')] },
    ]);
  });

  it('forgets what a socket missed of a level it stops following, and of no other (#876)', () => {
    attach();
    const socket = following('a', 'info', 'error');
    for (let count = 0; count < LIMIT; count++) {
      receive(flush({ info: ['sent'] }));
    }

    receive(flush({ error: ['missed'], info: ['missed'] }));
    adapter.emit('leave-room', liveTopicRoom(serverLogTopic('info')), 'a');
    socket.conn.emit('drain');
    receive(flush({ error: ['after'], info: ['after'] }));

    expect(dataOf(socket).slice(LIMIT)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ dropped: 0, level: 'info' }),
        expect.objectContaining({ dropped: 1, level: 'error' }),
      ]),
    );
  });

  it('takes a room that is no server log, and a socket already gone, in its stride (#876)', () => {
    attach();

    expect(() => adapter.emit('leave-room', 'a-socket-id', 'a-socket-id')).not.toThrow();
    expect(() => adapter.emit('leave-room', liveTopicRoom(serverLogTopic('info')), 'gone')).not.toThrow();
  });

  // On an idle connection engine.io drains inside the emit.
  it('a connection that drains as it is sent to never reaches the limit (#876)', () => {
    attach();
    const socket = following('a', 'info');
    socket.emit.mockImplementation(() => socket.conn.emit('drain'));

    for (let count = 0; count < 3 * LIMIT; count++) {
      receive(flush({ info: ['sent'] }));
    }

    expect(dataOf(socket)).toHaveLength(3 * LIMIT);
    expect(dataOf(socket).every(({ dropped }) => dropped === 0)).toBe(true);
  });

  it('one follower that is behind takes nothing from another (#876)', () => {
    attach();
    const behind = following('behind', 'info');
    const keepingUp = following('keeping-up', 'info');
    keepingUp.emit.mockImplementation(() => keepingUp.conn.emit('drain'));

    for (let count = 0; count < 2 * LIMIT; count++) {
      receive(flush({ info: ['sent'] }));
    }

    expect(behind.emit).toHaveBeenCalledTimes(LIMIT);
    expect(keepingUp.emit).toHaveBeenCalledTimes(2 * LIMIT);
  });

  // A client may leave the namespace and join it again on the connection it has.
  it('listens once per connection, however many levels and sockets it carries (#876)', () => {
    attach();
    const first = following('first', 'info', 'error');
    receive(flush({ error: ['one'], info: ['one'] }));
    sockets.set('second', socketOn(first.conn));
    rooms.get(liveTopicRoom(serverLogTopic('info')))?.add('second');
    receive(flush({ info: ['two'] }));

    expect(first.conn.listenerCount('drain')).toBe(1);
  });

  it.each([
    ['is not JSON', '{"secret'],
    ['fails the schema', JSON.stringify({ ...flush({ info: ['one'] }), processRole: 'secret' })],
  ])('drops a message that %s, with one warning in all that repeats none of it', (_, malformed) => {
    attach();
    const socket = following('a', 'info');

    subscriber.emit('message', CHANNEL, malformed);
    subscriber.emit('message', CHANNEL, malformed);
    subscriber.emit('message', CHANNEL, 'nor is this');
    receive(flush({ info: ['one'] }));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(CHANNEL);
    expect(warn.mock.calls[0][0]).not.toContain('secret');
    expect(socket.emit).toHaveBeenCalledTimes(1);
  });

  // The driver calls the listener from its socket's data handler, where a throw ends the process.
  it('a send that throws goes no further than one warning (#876)', () => {
    attach();
    const socket = following('a', 'info');
    socket.emit.mockImplementation(() => {
      throw new RangeError('Maximum call stack size exceeded');
    });

    expect(() => receive(flush({ info: ['one'] }))).not.toThrow();
    expect(() => receive(flush({ info: ['one'] }))).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps the api running when the subscribe rejects, and says so', async () => {
    subscriber.subscribe.mockRejectedValue(new Error('NOPERM'));
    attach();
    await new Promise(setImmediate);

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('NOPERM');
  });

  it("an error on the subscriber's connection is handled (#876)", () => {
    attach();

    expect(() => subscriber.emit('error', new Error('ECONNREFUSED'))).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });

  it('shuts down while the subscribe is still pending (#876)', async () => {
    let reject: (error: Error) => void = () => undefined;
    subscriber.subscribe.mockReturnValue(new Promise((_, fail) => (reject = fail)));
    attach();

    expect(relay.beforeApplicationShutdown()).toBeUndefined();
    expect(subscriber.disconnect).toHaveBeenCalledTimes(1);

    // What the driver answers it with, once the connection is gone.
    reject(new Error('Connection is closed.'));
    await new Promise(setImmediate);
    expect(warn).not.toHaveBeenCalled();
  });

  it('shuts down without having been attached', () => {
    expect(() => relay.beforeApplicationShutdown()).not.toThrow();
  });
});
