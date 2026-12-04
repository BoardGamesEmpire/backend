import { LiveEvents } from '@bge/live';
import type { WsErrorPayload } from '@bge/shared';
import { WsErrorEvents } from '@bge/shared';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import type { Socket } from 'socket.io-client';
import { requireBaseUrl } from '../support/e2e-env';
import { connect, nextEvent, openSocket } from '../support/socket';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/** What socket.io-client hands a `connect_error` listener for a middleware refusal. */
type ConnectError = Error & { readonly data?: WsErrorPayload };

/**
 * The live namespace on a real socket against the shipped bundle (#1533).
 *
 * No production live topic type ships with the namespace, so no live topic
 * can be followed yet; delivery is covered in process, with a live topic type
 * that exists only in tests. What this covers is the handshake and the
 * refusal. The first production type, with delivery end to end, is #1546.
 */
describe('WebSocket live namespace (#1533)', () => {
  const baseUrl = requireBaseUrl(process.env);
  const NAMESPACE = 'live';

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

  const socketWith = (credentials?: Parameters<typeof openSocket>[2]): Socket => {
    const socket = openSocket(baseUrl, NAMESPACE, credentials);
    sockets.push(socket);

    return socket;
  };

  it('a signed-in socket connects to the live namespace (#1533)', async () => {
    const socket = socketWith((await actors.user()).credentials);

    await connect(socket);

    expect(socket.connected).toBe(true);
  });

  it("a live topic no type offers is refused LIVE_TOPIC_INVALID, with the subscribe's correlation id, and the socket stays open (#1533)", async () => {
    const socket = socketWith((await actors.user()).credentials);
    await connect(socket);
    const correlationId = randomUUID();

    const refused = nextEvent<WsErrorPayload>(socket, WsErrorEvents.Exception);
    socket.emit(LiveEvents.Subscribe, { topic: 'chess:1', correlationId });

    expect(await refused).toMatchObject({
      statusCode: 400,
      error: 'Bad Request',
      code: 'LIVE_TOPIC_INVALID',
      pattern: LiveEvents.Subscribe,
      correlationId,
    });

    // The refusal is for the frame, not the connection: the socket is still
    // served, and answers a second subscribe the same way.
    expect(socket.connected).toBe(true);
    const again = nextEvent<WsErrorPayload>(socket, WsErrorEvents.Exception);
    socket.emit(LiveEvents.Subscribe, { topic: 'chess:2', correlationId: randomUUID() });
    expect(await again).toMatchObject({ code: 'LIVE_TOPIC_INVALID' });
  });

  it('a socket with no session is refused at the handshake (#1533)', async () => {
    const socket = socketWith();

    const refused = nextEvent<ConnectError>(socket, 'connect_error');
    socket.connect();
    const { message, data } = await refused;

    expect(message).toBe('No token provided');
    expect(data).toEqual({ statusCode: 401, error: 'Unauthorized', message: 'No token provided' });
    expect(socket.connected).toBe(false);
    // socket.io refused it in middleware, so the client does not retry on its own.
    expect(socket.active).toBe(false);
  });
});
