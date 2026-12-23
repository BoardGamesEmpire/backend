import { SOCKET_IO_STREAM, STREAM_TRIM_INTERVAL_MS } from '@bge/live';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import type { RedisClientType } from 'redis';
import { createClient } from 'redis';
import type { ServerOptions } from 'socket.io';
import { RedisIoAdapter, resolveRefusedPublish } from './redis-io.adapter';

jest.mock('redis', () => ({
  createClient: jest.fn(() => ({
    connect: jest.fn().mockResolvedValue(undefined),
    publish: jest.fn(),
    time: jest.fn().mockResolvedValue(['1000', '0']),
    xTrim: jest.fn().mockResolvedValue(0),
  })),
}));
jest.mock('@socket.io/redis-streams-adapter', () => ({ createAdapter: jest.fn() }));

/** A client whose `PUBLISH` Redis refuses, as when the connection drops with it in flight. */
const refusingClient = () => ({
  connect: jest.fn().mockResolvedValue(undefined),
  publish: jest.fn().mockRejectedValue(new Error('Socket closed unexpectedly')),
  time: jest.fn().mockResolvedValue(['1000', '0']),
  xTrim: jest.fn().mockResolvedValue(0),
});

const noOptions = () => ({ getOrThrow: jest.fn().mockReturnValue({}) }) as unknown as ConfigService;

/** A Redis client that takes every command, for the trim specs to watch. */
const trimmingClient = () => ({
  connect: jest.fn().mockResolvedValue(undefined),
  publish: jest.fn(),
  time: jest.fn().mockResolvedValue(['1000', '0']),
  xTrim: jest.fn().mockResolvedValue(0),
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

// The stream holds every frame sent, chat messages' text included, so the api
// trims it by age as well as by length (#1546).
describe('RedisIoAdapter stream trim (#1546)', () => {
  let client: ReturnType<typeof trimmingClient>;
  let adapter: RedisIoAdapter;

  /** Five minutes before the time the client answers, 1000 seconds. */
  const TRIM = [SOCKET_IO_STREAM.name, 'MINID', 700_000, { strategyModifier: '=' }];

  beforeEach(() => {
    jest.useFakeTimers();
    client = trimmingClient();
    jest.mocked(createClient).mockReturnValue(client as never);
    adapter = new RedisIoAdapter(handshakePolicy());
  });

  afterEach(async () => {
    await adapter.dispose();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('trims the stream as it connects, then once an interval', async () => {
    await adapter.connectToRedis(noOptions());
    await jest.advanceTimersByTimeAsync(0);

    expect(client.xTrim.mock.calls).toEqual([TRIM]);

    await jest.advanceTimersByTimeAsync(STREAM_TRIM_INTERVAL_MS);

    expect(client.xTrim.mock.calls).toEqual([TRIM, TRIM]);
  });

  it('logs one warning for a trim Redis refuses, boots anyway, and trims again next time', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    client.xTrim.mockRejectedValueOnce(new Error('LOADING Redis is loading'));

    await expect(adapter.connectToRedis(noOptions())).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(0);

    expect(warn.mock.calls).toEqual([[expect.stringContaining('LOADING Redis is loading')]]);

    await jest.advanceTimersByTimeAsync(STREAM_TRIM_INTERVAL_MS);

    expect(client.xTrim).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  // node-redis queues a command while it is offline, so a connection that drops
  // as the api boots would leave a trim unanswered until it came back.
  it('boots without waiting for Redis to answer the first trim', async () => {
    client.xTrim.mockReturnValueOnce(new Promise<number>(() => undefined));

    await expect(adapter.connectToRedis(noOptions())).resolves.toBeUndefined();
  });

  it('stops trimming when disposed, as the app closes', async () => {
    await adapter.connectToRedis(noOptions());
    await jest.advanceTimersByTimeAsync(0);

    await adapter.dispose();
    await jest.advanceTimersByTimeAsync(STREAM_TRIM_INTERVAL_MS * 2);

    expect(client.xTrim).toHaveBeenCalledTimes(1);
  });

  it('holds no process open with its timer', async () => {
    jest.useRealTimers();
    const setInterval = jest.spyOn(global, 'setInterval');

    await adapter.connectToRedis(noOptions());

    const [timer] = setInterval.mock.results.map(({ value }) => value as NodeJS.Timeout);
    expect(timer.hasRef()).toBe(false);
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
