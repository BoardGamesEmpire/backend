import { GatewayRegistryModule } from '@bge/gateway-registry';
import { PluginModule } from '@bge/plugin';
import { RedisModule, SOCKETS_REDIS_CLIENT } from '@bge/redis';
import { ServerLogsModule } from '@bge/server-logs';
import type { DynamicModule, Type } from '@nestjs/common';
import { AppModule } from './app.module';
import { baseLogger } from './lib/logger';

describe('AppModule', () => {
  const imports = Reflect.getMetadata('imports', AppModule) as ReadonlyArray<Type | DynamicModule>;
  const indexOf = (module: Type): number =>
    imports.findIndex((entry) => ('module' in entry ? entry.module : entry) === module);

  // Nest runs one phase's shutdown hooks in reverse import order (pinned by
  // shutdown-order.spec.ts), so the plugins' own dispose hooks must run after
  // the gateway registry disposes the drivers built from them (#1686).
  it('imports the plugin runtime before the gateway registry, so drivers are disposed before their plugins (#1686)', () => {
    const plugins = indexOf(PluginModule);
    const registry = indexOf(GatewayRegistryModule);

    expect(plugins).toBeGreaterThanOrEqual(0);
    expect(registry).toBeGreaterThanOrEqual(0);
    expect(plugins).toBeLessThan(registry);
  });

  it('publishes its log records as the coordinator process role (#876)', () => {
    expect(imports.filter((entry) => 'module' in entry && entry.module === ServerLogsModule)).toEqual([
      ServerLogsModule.forRoot({ logger: baseLogger, processRole: 'coordinator' }),
    ]);
  });

  it('connects to the sockets database, which its log records are published on (#876)', () => {
    const redis = imports.find((entry) => 'module' in entry && entry.module === RedisModule);

    expect(redis).toMatchObject({ exports: expect.arrayContaining([SOCKETS_REDIS_CLIENT]) });
  });
});
