import { logTap } from '@bge/logger';
import { SOCKETS_REDIS_CLIENT } from '@bge/redis';
import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ServerLogFeed } from './server-log-feed';
import { ServerLogsModule } from './server-logs.module';

const client = {
  options: { db: 1 },
  pipeline: () => {
    const chain = { eval: () => chain, exec: async () => Array.from({ length: 6 }, () => [null, 0]) };

    return chain;
  },
  publish: jest.fn(),
  status: 'ready',
};

/** Stands in for `RedisModule`, which is global in every process role. */
@Module({})
class StubRedisModule {}

const logger = { level: 'info', levels: { labels: {}, values: { info: 30 } } };

const boot = async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [
      {
        exports: [SOCKETS_REDIS_CLIENT],
        global: true,
        module: StubRedisModule,
        providers: [{ provide: SOCKETS_REDIS_CLIENT, useValue: client }],
      },
      ServerLogsModule.forRoot({ logger, processRole: 'worker' }),
    ],
  }).compile();

  return moduleRef.init();
};

describe('ServerLogsModule (#876)', () => {
  it('starts a feed on the log tap, and lets go of the tap as it closes', async () => {
    const attach = jest.spyOn(logTap, 'attach');
    const first = await boot();
    expect(first.get(ServerLogFeed)).toBeInstanceOf(ServerLogFeed);
    expect(attach).toHaveBeenCalledTimes(1);
    await first.close();

    // A second boot in one process, as a suite of specs makes, finds the tap free.
    const second = await boot();
    expect(attach).toHaveBeenCalledTimes(2);
    await second.close();
  });
});
