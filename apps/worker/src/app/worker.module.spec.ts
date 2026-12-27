import { ServerLogsModule } from '@bge/server-logs';
import type { DynamicModule, Type } from '@nestjs/common';
import { baseLogger } from './lib/logger';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  const imports = Reflect.getMetadata('imports', WorkerModule) as ReadonlyArray<Type | DynamicModule>;

  it('publishes its log records as the worker process role (#876)', () => {
    expect(imports.filter((entry) => 'module' in entry && entry.module === ServerLogsModule)).toEqual([
      ServerLogsModule.forRoot({ logger: baseLogger, processRole: 'worker' }),
    ]);
  });
});
