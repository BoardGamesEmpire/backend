import { GatewayRegistryModule } from '@bge/gateway-registry';
import { PluginModule } from '@bge/plugin';
import type { DynamicModule, Type } from '@nestjs/common';
import { AppModule } from './app.module';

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
});
