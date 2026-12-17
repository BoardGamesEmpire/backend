import { SOCKET_IO_STREAM } from '@bge/live';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import type { RedisClientType } from 'redis';
import { createClient } from 'redis';
import type { ServerOptions } from 'socket.io';
import { RedisIoAdapter, resolveRefusedPublish } from './redis-io.adapter';

jest.mock('redis', () => ({
  createClient: jest.fn(() => ({ connect: jest.fn().mockResolvedValue(undefined), publish: jest.fn() })),
}));
jest.mock('@socket.io/redis-streams-adapter', () => ({ createAdapter: jest.fn() }));

/** A client whose `PUBLISH` Redis refuses, as when the connection drops with it in flight. */
const refusingClient = () => ({
  connect: jest.fn().mockResolvedValue(undefined),
  publish: jest.fn().mockRejectedValue(new Error('Socket closed unexpectedly')),
});

const handshakePolicy = () => ({ allowRequest: jest.fn(), cors: { origin: 'https://app.example' } });

describe('RedisIoAdapter', () => {
  afterEach(() => jest.restoreAllMocks());

  it('leaves connection state recovery off, so a reconnected socket is in no room (#1536)', () => {
    const createIOServer = jest
      .spyOn(IoAdapter.prototype, 'createIOServer')
      .mockReturnValue({ adapter: jest.fn() } as never);

    new RedisIoAdapter(handshakePolicy()).createIOServer(0, {} as ServerOptions);

    const [, options] = createIOServer.mock.calls[0];
    expect(options).not.toHaveProperty('connectionStateRecovery');
  });

  it('hands the handshake check and the CORS options to engine.io, which answers ahead of Express (#977, #1507)', () => {
    const createIOServer = jest
      .spyOn(IoAdapter.prototype, 'createIOServer')
      .mockReturnValue({ adapter: jest.fn() } as never);
    const policy = handshakePolicy();

    new RedisIoAdapter(policy).createIOServer(0, {} as ServerOptions);

    expect(createIOServer).toHaveBeenCalledWith(0, expect.objectContaining(policy));
  });

  it("keeps both when a gateway's options name their own (#977, #1507)", () => {
    const createIOServer = jest
      .spyOn(IoAdapter.prototype, 'createIOServer')
      .mockReturnValue({ adapter: jest.fn() } as never);
    const policy = handshakePolicy();
    const gatewayOptions = { allowRequest: jest.fn(), cors: { origin: '*' } } as unknown as ServerOptions;

    new RedisIoAdapter(policy).createIOServer(0, gatewayOptions);

    const [, options] = createIOServer.mock.calls[0];
    expect(options?.allowRequest).toBe(policy.allowRequest);
    expect(options?.cors).toBe(policy.cors);
  });

  it('pins the adapter to the one stream the emitter writes to, so worker frames reach it (#1538)', async () => {
    const configService = { getOrThrow: jest.fn().mockReturnValue({}) } as unknown as ConfigService;

    await new RedisIoAdapter(handshakePolicy()).connectToRedis(configService);

    expect(createAdapter).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        streamName: SOCKET_IO_STREAM.name,
        streamCount: 1,
        maxLen: SOCKET_IO_STREAM.maxLen,
      }),
    );
  });

  // The streams adapter drops the promise of a `PUBLISH` it starts, so a
  // rejected one would end the process (#1535).
  it('hands the streams adapter a client whose refused PUBLISH resolves (#1535)', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const client = refusingClient();
    jest.mocked(createClient).mockReturnValue(client as never);
    const config = { getOrThrow: jest.fn().mockReturnValue({}) } as unknown as ConfigService;

    await new RedisIoAdapter(handshakePolicy()).connectToRedis(config);

    const [handed] = jest.mocked(createAdapter).mock.lastCall as unknown as [Pick<RedisClientType, 'publish'>];
    expect(handed).toBe(client);
    await expect(handed.publish('channel', 'message')).resolves.toBe(0);
  });
});

describe('resolveRefusedPublish', () => {
  afterEach(() => jest.restoreAllMocks());

  it('resolves a PUBLISH Redis refuses, and logs why (#1535)', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const client = resolveRefusedPublish(refusingClient() as unknown as Pick<RedisClientType, 'publish'>);

    await expect(client.publish('channel', 'message')).resolves.toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Socket closed unexpectedly'));
  });

  it('answers a PUBLISH Redis takes with its count of receivers (#1535)', async () => {
    const publish = jest.fn().mockResolvedValue(2);
    const client = resolveRefusedPublish({ publish } as unknown as Pick<RedisClientType, 'publish'>);

    await expect(client.publish('channel', 'message')).resolves.toBe(2);
    expect(publish).toHaveBeenCalledWith('channel', 'message');
  });
});
