import { LocaleResolutionMiddleware } from '@bge/actor-context-transport';
import { AbilityContextMiddleware } from '@bge/permissions';
import { ServerLogsModule } from '@bge/server-logs';
import { withEnvironmentAsync } from '@bge/testing';
import type { DynamicModule, MiddlewareConsumer, Type } from '@nestjs/common';
import type { Logger } from 'pino';
import { UnreadablePathMiddleware } from './http/unreadable-path.middleware';

describe('AppModule', () => {
  let baseLogger: Logger;
  let imports: ReadonlyArray<Type | DynamicModule>;
  let middleware: unknown[];

  beforeAll(async () => {
    // Importing the module runs its `ConfigModule.forRoot`, which this satisfies.
    const { AppModule } = await withEnvironmentAsync(
      { NODE_ENV: 'development', OTEL_SDK_DISABLED: 'true', LOG_LEVEL: 'silent' },
      async () => {
        ({ baseLogger } = await import('./lib/logger.js'));

        return import('./app.module.js');
      },
    );
    imports = Reflect.getMetadata('imports', AppModule);

    const apply = jest.fn().mockReturnValue({ forRoutes: jest.fn() });
    new AppModule().configure({ apply } as unknown as MiddlewareConsumer);
    middleware = apply.mock.calls.flat();
  });

  // After the locale, so the refusal is in the request's language.
  it('refuses an unreadable path after the locale is resolved and before the abilities are read (#1504)', () => {
    const order = [LocaleResolutionMiddleware, UnreadablePathMiddleware, AbilityContextMiddleware];

    expect(middleware.filter((each) => order.includes(each as never))).toEqual(order);
  });

  it('publishes its log records as the api process role (#876)', () => {
    expect(imports.filter((entry) => 'module' in entry && entry.module === ServerLogsModule)).toEqual([
      ServerLogsModule.forRoot({ logger: baseLogger, processRole: 'api' }),
    ]);
  });
});
