import type { SessionEnding } from '@bge/auth';
import { sessionRoom, userRoom } from '@bge/live';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Namespace, Socket } from 'socket.io';
import { Server } from 'socket.io';
import type { Socket as ClientSocket } from 'socket.io-client';
import { io } from 'socket.io-client';
import {
  CONNECTING_REFUSAL_TTL_MS,
  endsSocket,
  RecentEndings,
  sessionEndingSchema,
  socketsEnding,
} from './session-endings';

const USER = 'user-1';

const sessionEnding = (sessionId: string): SessionEnding => ({ kind: 'session', sessionId, userId: USER });
const userEnding = (revokedBefore: number, userId = USER): SessionEnding => ({ kind: 'user', revokedBefore, userId });

describe('endsSocket', () => {
  const data = (sessionCreatedAt: number, sessionId = 'session-1', userId = USER) => ({
    sessionCreatedAt,
    sessionId,
    userId,
  });

  it("ends a socket of the session that ended, and no other session's (#1535)", () => {
    expect(endsSocket(sessionEnding('session-1'), data(0))).toBe(true);
    expect(endsSocket(sessionEnding('session-2'), data(0))).toBe(false);
  });

  // better-auth revokes a session whose creation is before the revoked-before
  // time, so one created at that very moment lives on, and its sockets with it.
  it.each([
    ['created before the revoked-before time', 999, true],
    ['created at the revoked-before time', 1000, false],
    ['created after the revoked-before time', 1001, false],
  ])('ends, for a user-wide end, a socket of a session %s: %s (#1535)', (_, createdAt, ends) => {
    expect(endsSocket(userEnding(1000), data(createdAt))).toBe(ends);
  });

  it("never ends another user's socket on a user-wide end (#1535)", () => {
    expect(endsSocket(userEnding(1000, 'user-2'), data(999))).toBe(false);
  });
});

describe('sessionEndingSchema', () => {
  // A peer instance's message arrives through the adapter's Redis stream (#1535).
  it.each([
    ['a session end', sessionEnding('session-1')],
    ['a user-wide end', userEnding(1000)],
  ])('accepts %s', (_, ending) => {
    expect(sessionEndingSchema.safeParse(ending)).toEqual({ success: true, data: ending });
  });

  it.each([
    ['nothing', undefined],
    ['an unknown kind', { kind: 'device', userId: USER }],
    ['a session end with no session id', { kind: 'session', userId: USER }],
    ['a user-wide end with no time', { kind: 'user', userId: USER }],
    ['a user-wide end whose time is not a number', { kind: 'user', userId: USER, revokedBefore: '1000' }],
  ])('refuses %s', (_, payload) => {
    expect(sessionEndingSchema.safeParse(payload).success).toBe(false);
  });
});

describe('RecentEndings', () => {
  const data = (sessionCreatedAt: number, sessionId = 'session-1', userId = USER) => ({
    sessionCreatedAt,
    sessionId,
    userId,
  });

  afterEach(() => jest.useRealTimers());

  it('remembers nothing it was not told (#1535)', () => {
    expect(new RecentEndings().ends(data(0))).toBe(false);
  });

  it("ends a socket of a session it remembers ending, and no other session's (#1535)", () => {
    const recent = new RecentEndings();

    recent.remember(sessionEnding('session-1'));

    expect(recent.ends(data(0, 'session-1'))).toBe(true);
    expect(recent.ends(data(0, 'session-2'))).toBe(false);
  });

  // better-auth revokes a session created before the revoked-before time, so
  // one created at that moment or since connects.
  it.each([
    ['created before the revoked-before time', 999, true],
    ['created at the revoked-before time', 1000, false],
    ['created after the revoked-before time', 1001, false],
  ])('ends, for a remembered user-wide end, a socket of a session %s: %s (#1535)', (_, createdAt, ends) => {
    const recent = new RecentEndings();

    recent.remember(userEnding(1000));

    expect(recent.ends(data(createdAt))).toBe(ends);
    expect(recent.ends(data(0, 'session-1', 'user-2'))).toBe(false);
  });

  // Every session created before the earlier time was created before the later one too.
  it.each([
    ['earlier then later', [1000, 2000]],
    ['later then earlier', [2000, 1000]],
  ])("keeps a user's latest revoked-before time, told %s (#1535)", (_, times) => {
    const recent = new RecentEndings();

    for (const revokedBefore of times) {
      recent.remember(userEnding(revokedBefore));
    }

    expect(recent.ends(data(1999))).toBe(true);
    expect(recent.ends(data(2000))).toBe(false);
  });

  it('forgets an end once a socket of its session has had time to connect (#1535)', () => {
    jest.useFakeTimers();
    const recent = new RecentEndings();

    recent.remember(sessionEnding('session-1'));
    recent.remember(userEnding(1000));
    jest.advanceTimersByTime(CONNECTING_REFUSAL_TTL_MS - 1);
    expect(recent.ends(data(0, 'session-1'))).toBe(true);
    expect(recent.ends(data(999, 'session-2'))).toBe(true);

    jest.advanceTimersByTime(1);
    expect(recent.ends(data(0, 'session-1'))).toBe(false);
    expect(recent.ends(data(999, 'session-2'))).toBe(false);
  });

  it('remembers an end told again for its full time from then (#1535)', () => {
    jest.useFakeTimers();
    const recent = new RecentEndings();

    recent.remember(sessionEnding('session-1'));
    jest.advanceTimersByTime(CONNECTING_REFUSAL_TTL_MS - 1);
    recent.remember(sessionEnding('session-1'));
    jest.advanceTimersByTime(CONNECTING_REFUSAL_TTL_MS - 1);

    expect(recent.ends(data(0, 'session-1'))).toBe(true);
    expect(jest.getTimerCount()).toBe(1);
  });

  // A handshake can spend longer than the time on its locale lookup, after it
  // read its session, and must still find the end when it is checked.
  it('keeps an end past its time while a handshake that began before it runs (#1535)', () => {
    jest.useFakeTimers();
    const recent = new RecentEndings();
    const finish = recent.handshake();

    recent.remember(sessionEnding('session-1'));
    recent.remember(userEnding(1000));
    jest.advanceTimersByTime(3 * CONNECTING_REFUSAL_TTL_MS);
    expect(recent.ends(data(0, 'session-1'))).toBe(true);
    expect(recent.ends(data(999, 'session-2'))).toBe(true);

    finish();
    jest.advanceTimersByTime(CONNECTING_REFUSAL_TTL_MS);
    expect(recent.ends(data(0, 'session-1'))).toBe(false);
    expect(recent.ends(data(999, 'session-2'))).toBe(false);
  });

  // It read a session the end had already removed, so it was refused then.
  it('forgets an end on time while only handshakes that began after it run (#1535)', () => {
    jest.useFakeTimers();
    const recent = new RecentEndings();

    recent.remember(sessionEnding('session-1'));
    recent.handshake();
    jest.advanceTimersByTime(CONNECTING_REFUSAL_TTL_MS);

    expect(recent.ends(data(0, 'session-1'))).toBe(false);
  });

  it('marks a handshake finished however often it is told (#1535)', () => {
    jest.useFakeTimers();
    const recent = new RecentEndings();
    const first = recent.handshake();
    const second = recent.handshake();

    recent.remember(sessionEnding('session-1'));
    first();
    first();
    jest.advanceTimersByTime(CONNECTING_REFUSAL_TTL_MS);
    expect(recent.ends(data(0, 'session-1'))).toBe(true);

    second();
    jest.advanceTimersByTime(CONNECTING_REFUSAL_TTL_MS);
    expect(recent.ends(data(0, 'session-1'))).toBe(false);
  });

  it('holds the process open with none of its timers (#1535)', () => {
    const scheduled = jest.spyOn(global, 'setTimeout');
    const recent = new RecentEndings();

    recent.remember(sessionEnding('session-1'));

    const [timer] = scheduled.mock.results.map(({ value }) => value as NodeJS.Timeout);
    expect(timer.hasRef()).toBe(false);
    clearTimeout(timer);
    scheduled.mockRestore();
  });
});

/**
 * Over a real socket.io server, whose middleware joins each connection to its
 * user's and session's rooms, as `AuthenticatedGateway` does, and holds the
 * connection named `held` before accepting it.
 */
describe('socketsEnding', () => {
  let server: Server;
  let namespace: Namespace;
  let baseUrl: string;
  const clients: ClientSocket[] = [];

  /** Releases a held connection. */
  let releaseHeld: () => void = () => undefined;
  let heldJoined: Promise<Socket>;
  let markHeldJoined: (client: Socket) => void = () => undefined;

  beforeAll(async () => {
    const http = createServer();
    server = new Server(http);
    namespace = server.of('/endings');
    namespace.use((client, next) => {
      const { createdAt, held, sessionId, userId } = client.handshake.auth;
      client.data = { sessionCreatedAt: createdAt, sessionId, userId };
      void client.join([userRoom(userId), sessionRoom(sessionId)]);

      if (held) {
        releaseHeld = () => next();
        markHeldJoined(client);
        return;
      }

      next();
    });

    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    heldJoined = new Promise<Socket>((resolve) => (markHeldJoined = resolve));
  });

  afterEach(() => {
    for (const client of clients.splice(0)) {
      client.disconnect();
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const connect = (auth: { createdAt: number; held?: boolean; sessionId: string; userId: string }): ClientSocket => {
    const client = io(`${baseUrl}/endings`, { auth, forceNew: true, reconnection: false, transports: ['websocket'] });
    clients.push(client);

    return client;
  };

  const connected = (auth: { createdAt: number; sessionId: string; userId: string }): Promise<ClientSocket> =>
    new Promise((resolve, reject) => {
      const client = connect(auth);
      client.once('connect', () => resolve(client));
      client.once('connect_error', reject);
    });

  const ids = (sockets: ReturnType<typeof socketsEnding>) => sockets.map(({ id }) => id).sort();

  it("finds a session's connected sockets, and no other session's (#1535)", async () => {
    const [first, again] = await Promise.all([
      connected({ createdAt: 1, sessionId: 'session-a', userId: USER }),
      connected({ createdAt: 1, sessionId: 'session-a', userId: USER }),
      connected({ createdAt: 2, sessionId: 'session-b', userId: USER }),
    ]);

    expect(ids(socketsEnding(namespace, sessionEnding('session-a')))).toEqual([first.id, again.id].sort());
  });

  it("finds, for a user-wide end, only the sockets of the user's sessions created before it (#1535)", async () => {
    const [older] = await Promise.all([
      connected({ createdAt: 999, sessionId: 'session-old', userId: USER }),
      connected({ createdAt: 1000, sessionId: 'session-new', userId: USER }),
      connected({ createdAt: 1, sessionId: 'session-other', userId: 'user-2' }),
    ]);

    expect(ids(socketsEnding(namespace, userEnding(1000)))).toEqual([older.id]);
  });

  // socket.io joins a connection's rooms in the middleware and adds it to the
  // namespace's sockets a tick after the middleware accepts it. The
  // namespace's record of recent endings refuses it as it connects (#1535).
  it('passes over a socket in the room but not yet accepted (#1535)', async () => {
    connect({ createdAt: 1, held: true, sessionId: 'session-held', userId: USER });
    const held = await heldJoined;

    expect(held.rooms.has(sessionRoom('session-held'))).toBe(true);
    expect(ids(socketsEnding(namespace, sessionEnding('session-held')))).toEqual([]);

    releaseHeld();
  });

  it('finds nothing for a session with no socket (#1535)', () => {
    expect(ids(socketsEnding(namespace, sessionEnding('session-none')))).toEqual([]);
  });
});
