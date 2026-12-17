import { SOCKET_IO_STREAM, trimStreamByAge } from '@bge/live';
import { createClient } from 'redis';
import type { StartedRedisServer } from '../support/redis-server';
import { selectRedisServer, startRedisServer } from '../support/redis-server';

/**
 * The api trims its Socket.IO stream by age, so a chat message's text does not
 * stay in Redis (#1546). This runs the trim against a real server of the kind
 * the run selected (#462), over the api's client, since what it relies on is
 * the server's own: `TIME`, and an exact `XTRIM … MINID`. It starts its own
 * container, so it plants nothing in the stream the api uses.
 */
describe("the live frames' stream trim (#1546)", () => {
  let server: StartedRedisServer;
  let client: ReturnType<typeof createClient>;

  beforeAll(async () => {
    server = await startRedisServer(selectRedisServer(process.env));
    client = createClient({ url: server.connectionUrl });
    await client.connect();
  }, 120_000);

  afterAll(async () => {
    await client.close();
    await server.stop();
  });

  it('removes every entry older than the retention, and keeps the current one', async () => {
    const [seconds] = await client.time();
    const tenMinutesAgo = Number(seconds) * 1000 - 10 * 60_000;
    await client.xAdd(SOCKET_IO_STREAM.name, `${tenMinutesAgo}-0`, { text: 'long deleted' });
    await client.xAdd(SOCKET_IO_STREAM.name, `${tenMinutesAgo}-1`, { text: 'long sent' });
    const current = await client.xAdd(SOCKET_IO_STREAM.name, '*', { text: 'just sent' });

    await trimStreamByAge(client, SOCKET_IO_STREAM.name, SOCKET_IO_STREAM.retentionMs);

    const left = await client.xRange(SOCKET_IO_STREAM.name, '-', '+');
    expect(left?.map(({ id }) => id)).toEqual([current]);
  });
});
