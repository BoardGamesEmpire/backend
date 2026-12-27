import { AuditContextService } from '@bge/actor-context';
import { DatabaseService } from '@bge/database';
import { asAccountDeleted } from '@bge/i18n';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { catchError } from 'rxjs';

/**
 * Turns a write that failed because its own actor's account was deleted while
 * it ran into 401 `ACCOUNT_DELETED`, everywhere, once (#1824). Without it, a
 * row that records who made it can't name that user any more, and the answer
 * is a bare 500. The write has rolled back by then, so nothing of it is
 * saved.
 *
 * An interceptor for the reasons `TransactionDeadlockInterceptor` gives, and
 * with its reach: every HTTP handler, and no guard or middleware. A write
 * whose service answers such a failure itself keeps that answer, so one that
 * could be over the actor is left for this to answer. A
 * route that answers its own errors, such as the tus upload route, asks
 * `asAccountDeleted` itself.
 *
 * It costs a failed write one lookup, and only when a row it named was gone.
 */
@Injectable()
export class AccountDeletedInterceptor implements NestInterceptor {
  constructor(
    private readonly db: DatabaseService,
    private readonly auditContext: AuditContextService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    // Nest runs global interceptors on a gateway's frames too, and a frame's
    // failure is its gateway filter's to answer (#426).
    if (context.getType() !== 'http') {
      return next.handle();
    }

    return next.handle().pipe(
      catchError(async (error: unknown) => {
        throw (await asAccountDeleted(error, this.db, this.auditContext.getActor())) ?? error;
      }),
    );
  }
}
