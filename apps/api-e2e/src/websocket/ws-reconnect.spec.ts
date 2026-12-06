import { LiveEvents } from '@bge/live';
import { WsErrorEvents } from '@bge/shared';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import type { Socket } from 'socket.io-client';
import { io } from 'socket.io-client';
import { requireBaseUrl } from '../support/e2e-env';
import { nextEvent } from '../support/socket';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * Every WebSocket namespace the API serves, so each is held to the same
 * reconnect rule, and a frame that makes that namespace answer the socket once
 * before the drop (see the spec). `live` answers a malformed subscribe on
 * `exception`.
 */
const NAMESPACES = [
  { namespace: 'games/search', provoke: { event: 'search:start', payload: { correlationId: 'not-a-uuid' } } },
  {
    namespace: 'live',
    provoke: { event: LiveEvents.Subscribe, payload: { topic: 'chess:1', correlationId: 'not-a-uuid' } },
  },
];

/**
 * What a socket gets back when its transport drops and it reconnects (#1536).
 *
 * socket.io's connection state recovery would hand a reconnecting socket back
 * its rooms and the packets it missed, with no check that it may still have
 * them (#1536). It stays off: a reconnected socket is a new one, in no room,
 * and a client catches up over REST.
 */
describe('WebSocket reconnect', () => {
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

  it.each(NAMESPACES.map(({ namespace, provoke }) => [namespace, provoke] as const))(
    '%s: a socket whose transport drops comes back with nothing recovered (#1536)',
    async (namespace, provoke) => {
      const { credentials } = await actors.user();
      const socket = io(`${baseUrl}/${namespace}`, {
        forceNew: true,
        reconnection: true,
        reconnectionDelay: 50,
        transports: ['websocket'],
        auth: { token: credentials.token },
      });
      sockets.push(socket);

      await nextEvent(socket, 'connect');

      // socket.io restores a session only from an offset the client received on
      // a packet that went through the adapter's broadcast path, so have the
      // server answer this socket once before the drop. Each namespace has a
      // frame it refuses on `exception`.
      const answered = nextEvent(socket, WsErrorEvents.Exception);
      socket.emit(provoke.event, provoke.payload);
      await answered;

      const idBefore = socket.id;
      const dropped = nextEvent(socket, 'disconnect');
      socket.io.engine.close();
      await dropped;
      await nextEvent(socket, 'connect');

      // The client sets `recovered` only when the server offers recovery, so
      // with it off the flag is `undefined`, not `false`.
      expect(socket.recovered).not.toBe(true);
      // A recovered session keeps its id; a new connection gets a new one.
      expect(socket.id).not.toBe(idBefore);
    },
  );
});
