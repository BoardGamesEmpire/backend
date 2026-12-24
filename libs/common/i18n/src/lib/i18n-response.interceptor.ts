import { AuditContextService } from '@bge/actor-context';
import type { I18nTranslations } from '@bge/i18n-core';
import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { I18nService } from 'nestjs-i18n';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { FALLBACK_LOCALE } from './locale.constants';
import { resolveMarkers } from './resolve-markers';

/**
 * Success-path counterpart to {@link I18nExceptionFilter}. Controllers embed a
 * deferred {@link t} marker in their response body for user-facing success copy
 * (e.g. `map((game) => ({ game, message: t('success.game.created') }))`); this
 * interceptor resolves every marker against the request locale before Nest
 * serializes the body, so services/controllers stay decoupled from
 * `I18nService` exactly as the exception path does.
 *
 * Only the HTTP path is transformed. Locale comes from
 * `AuditContextService.getLocale()` (the CLS value resolved before guards run),
 * matching the filter; if no CLS scope is active it degrades to
 * {@link FALLBACK_LOCALE}. Marker-free bodies are returned by reference: see
 * {@link resolveMarkers}, the walk an error body's fields share (#1173).
 *
 * Registered as the outermost interceptor, outside the response cache: the
 * cache stores locale-independent markers, and on a cache hit this interceptor
 * still resolves the marker even though Valkey rehydrates it as a prototype-less
 * object — `isI18nMessage` matches its serializable brand, not `instanceof`.
 */
@Injectable()
export class I18nResponseInterceptor implements NestInterceptor {
  constructor(
    private readonly i18n: I18nService<I18nTranslations>,
    private readonly auditContext: AuditContextService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    return next.handle().pipe(map((body) => resolveMarkers(body, this.i18n, this.locale())));
  }

  private locale(): string {
    try {
      return this.auditContext.getLocale() ?? FALLBACK_LOCALE;
    } catch {
      // No active CLS scope (a wiring bug, not a normal request): degrade to the
      // fallback locale rather than failing the response.
      return FALLBACK_LOCALE;
    }
  }
}
