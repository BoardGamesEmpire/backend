import { ServerLogsModule } from '@bge/server-logs';
import type { DynamicModule, Type } from '@nestjs/common';
import { GatewayWorkerModule } from './gateway-worker.module';
import { baseLogger } from './lib/logger';

describe('GatewayWorkerModule', () => {
  const imports = Reflect.getMetadata('imports', GatewayWorkerModule) as ReadonlyArray<Type | DynamicModule>;

  it('publishes its log records as the gateway-worker process role (#876)', () => {
    expect(imports.filter((entry) => 'module' in entry && entry.module === ServerLogsModule)).toEqual([
      ServerLogsModule.forRoot({ logger: baseLogger, processRole: 'gateway-worker' }),
    ]);
  });
});
