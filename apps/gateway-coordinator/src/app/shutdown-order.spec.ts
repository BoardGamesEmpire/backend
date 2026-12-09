import type { OnApplicationShutdown } from '@nestjs/common';
import { Global, Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';

// The coordinator relies on this rule of Nest's (see app.module.ts, #1686): of
// two sibling modules, the one imported later has its providers'
// onApplicationShutdown hooks run first. A Nest upgrade that changes the rule
// fails here, before it disposes a plugin under a driver still in use.
describe('Nest shutdown order of sibling modules', () => {
  it('runs onApplicationShutdown of the later-imported global module first (#1686)', async () => {
    const order: string[] = [];

    @Injectable()
    class EarlyService implements OnApplicationShutdown {
      onApplicationShutdown(): void {
        order.push('early');
      }
    }

    @Injectable()
    class LateService implements OnApplicationShutdown {
      onApplicationShutdown(): void {
        order.push('late');
      }
    }

    @Global()
    @Module({ providers: [EarlyService], exports: [EarlyService] })
    class EarlyModule {}

    @Global()
    @Module({ providers: [LateService], exports: [LateService] })
    class LateModule {}

    @Module({ imports: [EarlyModule, LateModule] })
    class RootModule {}

    const app = await Test.createTestingModule({ imports: [RootModule] }).compile();
    await app.init();
    await app.close();

    expect(order).toEqual(['late', 'early']);
  });
});
