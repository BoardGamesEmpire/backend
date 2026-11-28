import { LocaleResolutionMiddleware } from '@bge/actor-context-transport';
import { AbilityContextMiddleware } from '@bge/permissions';
import { withEnvironmentAsync } from '@bge/testing';
import type { MiddlewareConsumer } from '@nestjs/common';
import { UnreadablePathMiddleware } from './http/unreadable-path.middleware';

describe('AppModule', () => {
  let middleware: unknown[];

  beforeAll(async () => {
    // Importing the module runs its `ConfigModule.forRoot`, which this satisfies.
    const { AppModule } = await withEnvironmentAsync(
      { NODE_ENV: 'development', OTEL_SDK_DISABLED: 'true', LOG_LEVEL: 'silent' },
      () => import('./app.module.js'),
    );

    const apply = jest.fn().mockReturnValue({ forRoutes: jest.fn() });
    new AppModule().configure({ apply } as unknown as MiddlewareConsumer);
    middleware = apply.mock.calls.flat();
  });

  // After the locale, so the refusal is in the request's language.
  it('refuses an unreadable path after the locale is resolved and before the abilities are read (#1504)', () => {
    const order = [LocaleResolutionMiddleware, UnreadablePathMiddleware, AbilityContextMiddleware];

    expect(middleware.filter((each) => order.includes(each as never))).toEqual(order);
  });
});
