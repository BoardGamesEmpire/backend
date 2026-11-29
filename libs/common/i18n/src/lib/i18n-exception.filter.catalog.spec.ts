import { AuditContextService } from '@bge/actor-context';
import { I18N_CATALOG_DIR, t } from '@bge/i18n-core';
import type { INestApplication, MiddlewareConsumer, NestMiddleware, NestModule } from '@nestjs/common';
import { Controller, Get, Module, NotFoundException, Param, UnauthorizedException } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { I18nModule } from 'nestjs-i18n';
import { I18nExceptionFilter } from './i18n-exception.filter';
import { LocaleResolutionService } from './locale-resolution.service';
import { FALLBACK_LOCALE } from './locale.constants';

/**
 * Complements the (stubbed-`I18nService`) integration spec by exercising the
 * REAL translation path end-to-end: a real `I18nService` loaded from the shipped
 * `en` catalog resolves the key and interpolates `{id}`. This is the only spec
 * that would catch a catalog placeholder-syntax mismatch, a renamed/missing
 * catalog file, or a wrong loader path — the stubs elsewhere cannot.
 *
 * `I18N_CATALOG_DIR` is the same catalog directory the app loads, so a wrong
 * loader path fails here too.
 * No resolver is configured — the filter always translates with an explicit
 * `lang`, so `I18nContext` is unnecessary.
 */
@Controller('languages')
class TestController {
  @Get('translated/:id')
  translated(@Param('id') id: string): never {
    throw new NotFoundException(t('errors.language.not_found', { id }));
  }
}

// Mirrors HttpActorMiddleware, which refuses by handing a marker to `next()`
// before any route handler runs. Scoped to its own controller so the other
// route stays reachable; the error takes the same path either way.
class RefusingMiddleware implements NestMiddleware {
  use(_req: unknown, _res: unknown, next: (error?: unknown) => void): void {
    next(new UnauthorizedException(t('errors.api_key.invalid')));
  }
}

@Controller('refused')
class RefusedController {
  @Get()
  refused(): never {
    throw new Error('unreachable: the middleware refuses first');
  }
}

@Module({ controllers: [RefusedController] })
class RefusingModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RefusingMiddleware).forRoutes(RefusedController);
  }
}

describe('I18nExceptionFilter (real catalog)', () => {
  let app: INestApplication;
  const getLocale = jest.fn().mockReturnValue(FALLBACK_LOCALE);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        I18nModule.forRoot({
          fallbackLanguage: FALLBACK_LOCALE,
          loaderOptions: { path: I18N_CATALOG_DIR, watch: false },
        }),
        RefusingModule,
      ],
      controllers: [TestController],
      providers: [
        { provide: AuditContextService, useValue: { getLocale } },
        { provide: LocaleResolutionService, useValue: { resolveAcceptLanguage: () => FALLBACK_LOCALE } },
        { provide: APP_FILTER, useClass: I18nExceptionFilter },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  it('resolves the key against the shipped en catalog and interpolates args', async () => {
    const res = await fetch(`${await app.getUrl()}/languages/translated/42`);

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({
      statusCode: 404,
      message: 'Language with id 42 not found',
      error: 'Not Found',
    });
  });

  it('shows text put into a message as written (#1603)', async () => {
    const id = '$t(errors.game.not_found)';
    const res = await fetch(`${await app.getUrl()}/languages/translated/${encodeURIComponent(id)}`);

    expect(res.status).toBe(404);
    await expect(res.json()).resolves.toEqual({
      statusCode: 404,
      message: `Language with id ${id} not found`,
      error: 'Not Found',
    });
  });

  it('renders a marker that middleware passes to next()', async () => {
    const res = await fetch(`${await app.getUrl()}/refused`);

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      statusCode: 401,
      message: 'Invalid API key',
      error: 'Unauthorized',
    });
  });
});
