import { asTransactionDeadlock } from '@bge/i18n';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import { Injectable } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { catchError, throwError } from 'rxjs';

/**
 * Turns a Postgres deadlock into {@link TransactionDeadlockError}, everywhere,
 * once. A route that answers its own errors, such as the tus upload route, asks
 * `asTransactionDeadlock` itself (#62).
 *
 * An INTERCEPTOR rather than an exception filter, deliberately. A deadlock
 * reaches the edge as a `PrismaClientKnownRequestError` whose code depends on
 * the losing statement — P2010 when it was raw, P2034 when it was a model write
 * — and up to `@prisma/adapter-pg@7.8` the model-write case escaped as a bare
 * `DriverAdapterError` (#398). That class is internal to the driver adapter,
 * so there is no constructor to hand `@Catch(...)`, and a filter on the Prisma
 * class alone would go blind again if the shape regressed — and the
 * alternative, a catch-all filter, would have to sit ahead of
 * `I18nExceptionFilter` and take over the rendering of every OTHER exception in
 * the app to reach this one. Converting in the error channel instead leaves that
 * chain exactly as it was: this throws an `HttpException` carrying a `t()`
 * marker, and the existing filters translate and render it like any other.
 *
 * Coverage, stated precisely rather than generously. Every controller and every
 * service reached through one is covered. No call site retries a deadlock
 * itself (#1152), so this is how a deadlock victim in an HTTP handler
 * answers: a typed refusal the client can retry, which is not the same as a
 * retry.
 *
 * What it does NOT cover: middleware and guards, which Nest runs BEFORE the
 * interceptor chain. `HttpActorMiddleware`, `AbilityContextMiddleware`, and
 * `PoliciesGuard` all query the database, and a deadlock victim in one of
 * them still renders as a bare 500. Those paths are reads today, apart from
 * the one-row update verifying an API key makes in a statement of its own,
 * so a deadlock there needs a writer to contend with and has never been
 * observed; the honest statement is that this is the HTTP handler's answer,
 * not the whole request's.
 */
@Injectable()
export class TransactionDeadlockInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    // Nest runs global interceptors on a gateway's frames too. This answer is
    // the HTTP handler's, so a frame's deadlock stays its filter's to answer
    // (#426).
    if (context.getType() !== 'http') {
      return next.handle();
    }

    return next.handle().pipe(catchError((error: unknown) => throwError(() => asTransactionDeadlock(error) ?? error)));
  }
}
