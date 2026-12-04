import { IoAdapter } from '@nestjs/platform-socket.io';
import type { ServerOptions } from 'socket.io';
import { RedisIoAdapter } from './redis-io.adapter';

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
});
