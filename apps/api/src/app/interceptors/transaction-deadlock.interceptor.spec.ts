import { deadlock, uniqueViolation } from '@bge/database/testing';
import { CodedHttpException, t, TransactionDeadlockError } from '@bge/i18n';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Http } from '@status/codes';
import { lastValueFrom, of, throwError } from 'rxjs';
import { TransactionDeadlockInterceptor } from './transaction-deadlock.interceptor';

describe('TransactionDeadlockInterceptor', () => {
  const interceptor = new TransactionDeadlockInterceptor();
  const context = { getType: () => 'http' } as unknown as ExecutionContext;
  const handlerThrowing = (error: unknown): CallHandler => ({ handle: () => throwError(() => error) });

  const intercepted = (error: unknown): Promise<unknown> =>
    lastValueFrom(interceptor.intercept(context, handlerThrowing(error)));

  it('renders a deadlock as a coded, retryable 409 instead of a bare 500 (#1260)', async () => {
    const victim = deadlock();
    const failure = await intercepted(victim).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TransactionDeadlockError);
    expect(failure).toBeInstanceOf(CodedHttpException);
    expect((failure as TransactionDeadlockError).name).toBe('TransactionDeadlockError');
    expect((failure as TransactionDeadlockError).getStatus()).toBe(Http.Conflict);
    expect((failure as TransactionDeadlockError).getResponse()).toEqual({
      statusCode: Http.Conflict,
      error: 'Conflict',
      message: t('errors.database.deadlock'),
      code: 'TRANSACTION_DEADLOCK',
      retryable: true,
    });
  });

  it('keeps the driver error as the cause, so the log still says which cycle it was', async () => {
    const victim = deadlock();
    const failure = (await intercepted(victim).catch((error: unknown) => error)) as Error;

    expect(failure.cause).toBe(victim);
  });

  it.each([
    ['raw-statement', 'raw'],
    ['pre-7.10 bare model-write', 'bare'],
  ] as const)('renders the %s shape too, not only the model-write one', async (_label, shape) => {
    const failure = await intercepted(deadlock({ shape })).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TransactionDeadlockError);
  });

  it('passes every other failure through untouched', async () => {
    const violation = uniqueViolation();

    await expect(intercepted(violation)).rejects.toBe(violation);
  });

  // Nest runs global interceptors on a gateway's frames too; a frame's failure
  // is its gateway filter's to answer (#426).
  it("leaves a gateway frame's deadlock to the gateway", async () => {
    const victim = deadlock();
    const frame = { getType: () => 'ws' } as unknown as ExecutionContext;

    await expect(lastValueFrom(interceptor.intercept(frame, handlerThrowing(victim)))).rejects.toBe(victim);
  });

  it('leaves a successful response alone', async () => {
    await expect(lastValueFrom(interceptor.intercept(context, { handle: () => of('ok') }))).resolves.toBe('ok');
  });
});
