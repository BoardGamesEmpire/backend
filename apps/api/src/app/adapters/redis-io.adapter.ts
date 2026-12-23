import type { StreamTrimClient } from '@bge/live';
import { SOCKET_IO_STREAM, STREAM_TRIM_INTERVAL_MS, trimStreamByAge } from '@bge/live';
import { describeThrown } from '@bge/logger';
import type { INestApplicationContext } from '@nestjs/common';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import type { RedisClientOptions, RedisClientType } from 'redis';
import { createClient } from 'redis';
import type { ServerOptions } from 'socket.io';

const logger = new Logger('RedisIoAdapter');

/**
 * Makes `client`'s `PUBLISH` resolve, and log, when Redis refuses it, rather
 * than reject (#1535).
 *
 * The streams adapter sends some messages with `PUBLISH`, a server-side emit
 * among them, and drops the promise the client returns. A refused `PUBLISH`,
 * such as one in flight when the connection to Redis drops, would reject with
 * nothing to handle it, and Node ends the process on an unhandled rejection.
 * A sign-out tells the other api processes this way, and so does a live
 * topic's re-check, so either could take the api down with Redis. The message
 * is lost either way: the other processes miss it, as they would any message
 * sent while Redis is away, and the live sweep catches up.
 */
export function resolveRefusedPublish<Client extends Pick<RedisClientType, 'publish'>>(client: Client): Client {
  const publish = client.publish.bind(client);
  // Defined, not assigned: the client's type marks its commands read-only.
  Object.defineProperty(client, 'publish', {
    configurable: true,
    writable: true,
    value: async (...args: Parameters<typeof publish>): Promise<number> => {
      try {
        return await publish(...args);
      } catch (error) {
        logger.warn(`Could not publish to the other api processes over Redis: ${describeThrown(error)}`);
        return 0;
      }
    },
  });

  return client;
}

/** Who may open a Socket.IO connection, decided once for every gateway. */
export type HandshakePolicy = Required<Pick<ServerOptions, 'allowRequest' | 'cors'>>;

export class RedisIoAdapter extends IoAdapter {
  private adapterConstructor!: ReturnType<typeof createAdapter>;
  private trimTimer?: NodeJS.Timeout;

  // The policy is required, so an entrypoint can't leave `/socket.io/` without
  // the Host and origin checks by leaving it out (#977, #1507).
  constructor(
    private readonly handshake: HandshakePolicy,
    app?: INestApplicationContext,
  ) {
    super(app);
  }

  async connectToRedis(configService: ConfigService): Promise<void> {
    const options = configService.getOrThrow<RedisClientOptions>('redis.websocket');
    const redisClient = createClient({
      ...options,
    });
    await redisClient.connect();

    // One stream, not a sharded set: the emitter the worker processes publish
    // through (0.1.1) has no `streamCount` and writes only to the base stream,
    // so sharding the adapter would cut off every publish from them (#1538).
    this.adapterConstructor = createAdapter(resolveRefusedPublish(redisClient), {
      maxLen: SOCKET_IO_STREAM.maxLen,
      streamCount: 1,
      streamName: SOCKET_IO_STREAM.name,
    });

    this.trimStreamFromNowOn(redisClient);
  }

  override createIOServer(port: number, options?: ServerOptions): any {
    const serverOptions: Partial<ServerOptions> = {
      ...options,
      // engine.io answers `/socket.io/` ahead of Express, so neither the Host
      // check nor the CORS options on the Express app reach it (#977). These
      // follow the gateway's options, so a gateway can't widen them (#1507).
      allowRequest: this.handshake.allowRequest,
      cors: this.handshake.cors,
      // Socket.IO would answer its client files ahead of `allowRequest`, which
      // runs only for a handshake, and no client of this server loads them (#977).
      serveClient: false,
    };

    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Nest declares a full ServerOptions here but hands it to socket.io's `new Server()`, which takes a Partial; so do the gateways' own options
    const server = super.createIOServer(port, serverOptions as ServerOptions);
    server.adapter(this.adapterConstructor);
    return server;
  }

  /** Nest calls this as the app closes, after the servers. */
  override async dispose(): Promise<void> {
    clearInterval(this.trimTimer);
    await super.dispose();
  }

  /**
   * Trims the adapter's stream by age, now and then on an interval (#1546).
   * Every api does, and one trimming is enough. A trim Redis refuses is one
   * warning, and the next one covers it: it must not stop the api.
   */
  private trimStreamFromNowOn(client: StreamTrimClient): void {
    const trim = async (): Promise<void> => {
      try {
        await trimStreamByAge(client, SOCKET_IO_STREAM.name, SOCKET_IO_STREAM.retentionMs);
      } catch (error) {
        logger.warn(`Could not trim the live frames' Redis stream: ${describeThrown(error)}`);
      }
    };

    // Not awaited: node-redis holds a command while it is offline, and boot
    // would wait with it.
    void trim();

    this.trimTimer = setInterval(() => void trim(), STREAM_TRIM_INTERVAL_MS);
    this.trimTimer.unref();
  }
}
