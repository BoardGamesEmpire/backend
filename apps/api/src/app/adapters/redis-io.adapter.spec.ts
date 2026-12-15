import { SOCKET_IO_STREAM } from '@bge/live';
import type { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-streams-adapter';
import type { ServerOptions } from 'socket.io';
import { RedisIoAdapter } from './redis-io.adapter';

jest.mock('redis', () => ({
  createClient: jest.fn(() => ({ connect: jest.fn().mockResolvedValue(undefined) })),
}));
jest.mock('@socket.io/redis-streams-adapter', () => ({ createAdapter: jest.fn() }));

describe('RedisIoAdapter', () => {
  afterEach(() => jest.restoreAllMocks());

  it('leaves connection state recovery off, so a reconnected socket is in no room (#1536)', () => {
    const createIOServer = jest
      .spyOn(IoAdapter.prototype, 'createIOServer')
      .mockReturnValue({ adapter: jest.fn() } as never);

    new RedisIoAdapter(jest.fn()).createIOServer(0, {} as ServerOptions);

    const [, options] = createIOServer.mock.calls[0];
    expect(options).not.toHaveProperty('connectionStateRecovery');
  });

  it('hands the Host check to engine.io, which answers ahead of Express (#977)', () => {
    const createIOServer = jest
      .spyOn(IoAdapter.prototype, 'createIOServer')
      .mockReturnValue({ adapter: jest.fn() } as never);
    const allowRequest = jest.fn();

    new RedisIoAdapter(allowRequest).createIOServer(0, {} as ServerOptions);

    expect(createIOServer).toHaveBeenCalledWith(0, expect.objectContaining({ allowRequest }));
  });

  it("keeps the Host check when a gateway's options name their own allowRequest (#977)", () => {
    const createIOServer = jest
      .spyOn(IoAdapter.prototype, 'createIOServer')
      .mockReturnValue({ adapter: jest.fn() } as never);
    const allowRequest = jest.fn();

    new RedisIoAdapter(allowRequest).createIOServer(0, { allowRequest: jest.fn() } as unknown as ServerOptions);

    expect(createIOServer).toHaveBeenCalledWith(0, expect.objectContaining({ allowRequest }));
  });

  it('pins the adapter to the one stream the emitter writes to, so worker frames reach it (#1538)', async () => {
    const configService = { getOrThrow: jest.fn().mockReturnValue({}) } as unknown as ConfigService;

    await new RedisIoAdapter(jest.fn()).connectToRedis(configService);

    expect(createAdapter).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        streamName: SOCKET_IO_STREAM.name,
        streamCount: 1,
        maxLen: SOCKET_IO_STREAM.maxLen,
      }),
    );
  });
});
