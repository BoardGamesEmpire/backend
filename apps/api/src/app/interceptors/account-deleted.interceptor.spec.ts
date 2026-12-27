import type { Actor, AuditContextService } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { foreignKeyViolation } from '@bge/database/testing';
import { AccountDeletedError } from '@bge/i18n';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { NotFoundException } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import { AccountDeletedInterceptor } from './account-deleted.interceptor';

describe('AccountDeletedInterceptor (#1824)', () => {
  const findUnique = jest.fn();
  const getActor = jest.fn<Actor | null, []>();
  const interceptor = new AccountDeletedInterceptor(
    { user: { findUnique } } as unknown as DatabaseService,
    { getActor } as unknown as AuditContextService,
  );
  const context = (type: string) => ({ getType: () => type }) as unknown as ExecutionContext;
  const handlerThrowing = (error: unknown): CallHandler => ({ handle: () => throwError(() => error) });

  const intercepted = (error: unknown, type = 'http'): Promise<unknown> =>
    lastValueFrom(interceptor.intercept(context(type), handlerThrowing(error)));

  beforeEach(() => {
    findUnique.mockReset().mockResolvedValue(null);
    getActor.mockReset().mockReturnValue({ kind: 'user', userId: 'user-1' });
  });

  it('answers a write whose actor was deleted meanwhile with AccountDeletedError', async () => {
    const violation = foreignKeyViolation();
    const failure = intercepted(violation);

    await expect(failure).rejects.toBeInstanceOf(AccountDeletedError);
    expect(await failure.catch((error: AccountDeletedError) => error.cause)).toBe(violation);
  });

  it('rethrows the same error while the actor exists', async () => {
    findUnique.mockResolvedValue({ id: 'user-1' });
    const violation = foreignKeyViolation();

    await expect(intercepted(violation)).rejects.toBe(violation);
  });

  it('passes a refusal through with no lookup', async () => {
    const refusal = new NotFoundException();

    await expect(intercepted(refusal)).rejects.toBe(refusal);
    expect(findUnique).not.toHaveBeenCalled();
  });

  // A frame's failure is its gateway filter's to answer (#426).
  it("leaves a gateway frame's failure to the gateway, with no lookup", async () => {
    const violation = foreignKeyViolation();

    await expect(intercepted(violation, 'ws')).rejects.toBe(violation);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('leaves a successful response alone, with no lookup', async () => {
    await expect(lastValueFrom(interceptor.intercept(context('http'), { handle: () => of('ok') }))).resolves.toBe('ok');
    expect(findUnique).not.toHaveBeenCalled();
  });
});
