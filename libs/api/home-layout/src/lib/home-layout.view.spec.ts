import type { AuditContextService } from '@bge/actor-context';
import { I18nResponseInterceptor } from '@bge/i18n';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import type { I18nService } from 'nestjs-i18n';
import { firstValueFrom, of } from 'rxjs';
import { viewOfLayout } from './home-layout.view';

describe('viewOfLayout', () => {
  it('keeps marker-shaped settings opaque to I18nResponseInterceptor (#1830)', async () => {
    const marker = { __i18nMessage: true, key: 'errors.home_layout.changed' };
    const settings = { nested: { marker }, top: marker };
    const translate = jest.fn().mockReturnValue('TRANSLATED');
    const interceptor = new I18nResponseInterceptor(
      { translate } as unknown as I18nService,
      { getLocale: () => 'en' } as unknown as AuditContextService,
    );
    const context = { getType: () => 'http' } as unknown as ExecutionContext;
    const body = {
      layout: viewOfLayout({
        entries: [{ hidden: false, id: 'core.stats', settings }],
        id: 'layout-1',
        updatedAt: new Date('2026-12-17T12:00:00.000Z'),
        version: 1,
      }),
    };
    const next: CallHandler = { handle: () => of(body) };

    const result = await firstValueFrom(interceptor.intercept(context, next));

    expect(translate).not.toHaveBeenCalled();
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual({
      layout: {
        entries: [{ hidden: false, id: 'core.stats', settings }],
        updatedAt: '2026-12-17T12:00:00.000Z',
        version: 1,
      },
    });
  });
});
