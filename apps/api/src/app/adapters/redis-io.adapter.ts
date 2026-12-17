import { SOCKET_IO_STREAM } from '@bge/live';
import type { INestApplicationContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import type { RedisClientOptions } from 'redis';
import { createClient } from 'redis';
import type { ServerOptions } from 'socket.io';

export class RedisIoAdapter extends IoAdapter {
  private adapterConstructor!: ReturnType<typeof createAdapter>;

  // `allowRequest` is required, so an entrypoint can't leave `/socket.io/` without
  // the Host check by leaving it out (#977).
  constructor(
    private readonly allowRequest: NonNullable<ServerOptions['allowRequest']>,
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
    this.adapterConstructor = createAdapter(redisClient, {
      maxLen: SOCKET_IO_STREAM.maxLen,
      streamCount: 1,
      streamName: SOCKET_IO_STREAM.name,
    });
  }

  override createIOServer(port: number, options?: ServerOptions): any {
    const serverOptions: Partial<ServerOptions> = {
      ...options,
      // engine.io answers `/socket.io/` ahead of Express, so the Host check on
      // the Express app never sees these handshakes (#977).
      allowRequest: this.allowRequest,
      // Socket.IO would answer its client files ahead of `allowRequest`, which
      // runs only for a handshake, and no client of this server loads them (#977).
      serveClient: false,
    };

    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Nest declares a full ServerOptions here but hands it to socket.io's `new Server()`, which takes a Partial; so do the gateways' own options
    const server = super.createIOServer(port, serverOptions as ServerOptions);
    server.adapter(this.adapterConstructor);
    return server;
  }
}
