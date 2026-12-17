import type { WsErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import type { Socket } from 'socket.io-client';
import { apiCacheHas } from '../support/api-cache';
import { postToAuth, signInAgain } from '../support/auth-routes';
import { requireBaseUrl } from '../support/e2e-env';
import { unlistStoredSession } from '../support/session-store';
import { connect, nextEvent, openSocket } from '../support/socket';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

const SIGN_OUT_PATH = '/api/auth/sign-out';
const REVOKE_SESSION_PATH = '/api/auth/revoke-session';
const REVOKE_USER_SESSIONS_PATH = '/api/auth/admin/revoke-user-sessions';
const BAN_USER_PATH = '/api/auth/admin/ban-user';
const REMOVE_USER_PATH = '/api/auth/admin/remove-user';

/**
 * How soon an ended session's socket must close. The live sweep, which reads
 * the sessions of every authenticated namespace's sockets, runs every 5
 * minutes, so a close inside this bound is the session storage's report
 * reaching the socket (#1535).
 */
const CLOSE_WITHIN_MS = 5_000;

/** How long a socket whose session lives is watched for a refusal that should not come (#1535). */
const STAYS_OPEN_FOR_MS = 1_000;

type AuthHeaders = Awaited<ReturnType<typeof signInAgain>>;

/** The bearer token in `headers`, for a socket's `auth.token`. */
const tokenOf = (headers: AuthHeaders): string => headers.Authorization.replace(/^Bearer /, '');

/**
 * The session token better-auth keys a session by, from the signed cookie
 * value the bearer plugin hands out (`<token>.<signature>`, possibly
 * URL-encoded). `revoke-session` takes the bare token.
 */
const sessionTokenOf = (signed: string): string => decodeURIComponent(signed).split('.')[0];

/**
 * Resolves when `promise` does, or rejects once `ms` have passed, naming
 * `what`, so a close the live sweep would make minutes later fails here.
 */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not arrive within ${ms}ms`)), ms);
  });

  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A socket closes when its session ends, without sending a frame first
 * (#1535). Each path below ends the session through the real better-auth, on
 * the shipped bundle: the session storage reports the end, and every
 * authenticated namespace refuses the session's sockets on `auth:error` with
 * a 401 and disconnects them.
 *
 * An admin's ending of all a user's sessions (revoke, ban, remove) reaches
 * the sockets through better-auth's delete of each session, and through the
 * revoked-before time it also writes, which one test below isolates. A
 * session that expires is covered in the gateway's integration spec: e2e
 * can't shorten a 7-day session.
 */
describe.each(['games/search', 'live'])('a socket on %s closes when its session ends (#1535)', (namespace) => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;
  const sockets: Socket[] = [];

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

  /** A connected socket that sends nothing, so only a pushed refusal can close it. */
  const listening = async (token: string): Promise<Socket> => {
    const socket = openSocket(baseUrl, namespace, { token });
    sockets.push(socket);
    await connect(socket);

    return socket;
  };

  /**
   * Waits for `socket` to be refused with a 401 on `auth:error` and then
   * disconnected by the server, both within {@link CLOSE_WITHIN_MS} of this
   * call. Call it before ending the session: the refusal can arrive before the
   * HTTP answer does.
   */
  const closing = (socket: Socket): (() => Promise<void>) => {
    const both = within(
      Promise.all([
        nextEvent<WsErrorPayload>(socket, WsErrorEvents.AuthError),
        nextEvent<string>(socket, 'disconnect'),
      ]),
      CLOSE_WITHIN_MS,
      `'${WsErrorEvents.AuthError}' and 'disconnect'`,
    );
    // Settled here so a test that fails before awaiting it leaves no unhandled rejection.
    both.catch(() => undefined);

    return async () => {
      const [refused, reason] = await both;
      expect(refused).toMatchObject({
        statusCode: 401,
        error: 'Unauthorized',
        message: 'Session expired or invalid',
      });
      expect(reason).toBe('io server disconnect');
      expect(socket.connected).toBe(false);
    };
  };

  /** Asserts `socket` is neither refused nor disconnected for {@link STAYS_OPEN_FOR_MS}. */
  const staysOpen = async (socket: Socket): Promise<void> => {
    const seen: string[] = [];
    const onRefused = (): void => {
      seen.push(WsErrorEvents.AuthError);
    };

    const onClosed = (reason: string): void => {
      seen.push(`disconnect: ${reason}`);
    };

    socket.on(WsErrorEvents.AuthError, onRefused);
    socket.on('disconnect', onClosed);

    await new Promise((resolve) => setTimeout(resolve, STAYS_OPEN_FOR_MS));

    socket.off(WsErrorEvents.AuthError, onRefused);
    socket.off('disconnect', onClosed);
    expect(seen).toEqual([]);
    expect(socket.connected).toBe(true);
  };

  const ownerHeaders = async (): Promise<AuthHeaders> => signInAgain(baseUrl, await actors.owner());

  const victim = async (): Promise<{ readonly socket: Socket; readonly user: SessionActor }> => {
    const user = await actors.user();

    return { socket: await listening(user.credentials.token), user };
  };

  it('closes the socket of a session that signs out (#1535)', async () => {
    const { socket, user } = await victim();
    const closed = closing(socket);

    const response = await postToAuth(baseUrl, SIGN_OUT_PATH).set(user.headers).send({});

    expect(response.status).toBe(200);
    await closed();
  });

  it("closes the socket of a session revoked from the user's other session, which stays open (#1535)", async () => {
    const { socket, user } = await victim();
    const other = await signInAgain(baseUrl, user);
    const otherSocket = await listening(tokenOf(other));
    const closed = closing(socket);

    const response = await postToAuth(baseUrl, REVOKE_SESSION_PATH)
      .set(other)
      .send({ token: sessionTokenOf(user.credentials.token) });

    expect(response.status).toBe(200);
    await closed();
    await staysOpen(otherSocket);
  });

  it("closes the socket when an admin revokes all the user's sessions (#1535)", async () => {
    const headers = await ownerHeaders();
    const { socket, user } = await victim();
    const closed = closing(socket);

    const response = await postToAuth(baseUrl, REVOKE_USER_SESSIONS_PATH).set(headers).send({ userId: user.user.id });

    expect(response.status).toBe(200);
    await closed();
  });

  // better-auth also deletes each session on its list of the user's, which
  // would close the socket by itself. Left off the list, the session is ended
  // by the revoked-before time alone, so only the storage's report of the time
  // can close it, read from the key and value better-auth really writes.
  it("closes the socket of a session an admin's revoke of all the user's sessions deletes no key of (#1535)", async () => {
    const headers = await ownerHeaders();
    const { socket, user } = await victim();
    await unlistStoredSession(user.user.id, user.credentials.token);
    const closed = closing(socket);

    const response = await postToAuth(baseUrl, REVOKE_USER_SESSIONS_PATH).set(headers).send({ userId: user.user.id });

    expect(response.status).toBe(200);
    await closed();
    // The revoke deleted nothing of the session's, so the time closed it.
    expect(await apiCacheHas(`auth_${sessionTokenOf(user.credentials.token)}`)).toBe(true);
  });

  // Every end the revoke reports reaches the sockets before this sign-in's
  // socket exists, so this shows only that a new session is usable after an
  // admin's revoke. That the revoked-before time ends only the sessions
  // created before it is proven in session-endings.spec.ts and the gateway's
  // integration spec (#1535).
  it('connects a session signed in after an admin revokes all sessions, and keeps it open (#1535)', async () => {
    const headers = await ownerHeaders();
    const { socket, user } = await victim();
    const closed = closing(socket);
    await postToAuth(baseUrl, REVOKE_USER_SESSIONS_PATH).set(headers).send({ userId: user.user.id }).expect(200);
    await closed();

    const fresh = await listening(tokenOf(await signInAgain(baseUrl, user)));

    await staysOpen(fresh);
  });

  it('closes the socket when an admin bans the user (#1535)', async () => {
    const headers = await ownerHeaders();
    const { socket, user } = await victim();
    const closed = closing(socket);

    const response = await postToAuth(baseUrl, BAN_USER_PATH).set(headers).send({ userId: user.user.id });

    expect(response.status).toBe(200);
    await closed();
  });

  it('closes the socket when an admin removes the user (#1535)', async () => {
    const headers = await ownerHeaders();
    const { socket, user } = await victim();
    const closed = closing(socket);

    const response = await postToAuth(baseUrl, REMOVE_USER_PATH).set(headers).send({ userId: user.user.id });

    expect(response.status).toBe(200);
    await closed();
  });
});
