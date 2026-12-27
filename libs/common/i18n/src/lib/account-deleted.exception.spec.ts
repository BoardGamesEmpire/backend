import type { Actor } from '@bge/actor-context';
import { Prisma } from '@bge/database';
import { deadlock, foreignKeyViolation, uniqueViolation } from '@bge/database/testing';
import { t } from '@bge/i18n-core';
import { Http } from '@status/codes';
import { AccountDeletedError, asAccountDeleted } from './account-deleted.exception';
import { CodedHttpException } from './coded-http.exception';

const USER_ID = 'user-1';

/** What Prisma raises for a nested `connect` to a row that isn't there. */
const recordNotFound = () =>
  new Prisma.PrismaClientKnownRequestError('No record was found for a nested connect', {
    code: 'P2025',
    clientVersion: 'test',
  });

describe('asAccountDeleted (#1824)', () => {
  const findUnique = jest.fn();
  const db = { user: { findUnique } } as unknown as Parameters<typeof asAccountDeleted>[1];

  beforeEach(() => {
    findUnique.mockReset().mockResolvedValue(null);
  });

  it.each<[string, Actor]>([
    ['user', { kind: 'user', userId: USER_ID }],
    ['anonymous user', { kind: 'anonymous', userId: USER_ID }],
    ["API key's owner", { kind: 'apiKey', apiKeyId: 'key-1', userId: USER_ID }],
  ])('answers 401 ACCOUNT_DELETED once the acting %s is gone', async (_label, actor) => {
    const violation = foreignKeyViolation();

    const refusal = await asAccountDeleted(violation, db, actor);

    expect(refusal).toBeInstanceOf(AccountDeletedError);
    expect(refusal).toBeInstanceOf(CodedHttpException);
    expect(refusal?.name).toBe('AccountDeletedError');
    expect(refusal?.getResponse()).toEqual({
      statusCode: Http.Unauthorized,
      error: 'Unauthorized',
      message: t('errors.auth.account_deleted'),
      code: 'ACCOUNT_DELETED',
    });
    // Whoever logs the refusal can still say what refused the write.
    expect(refusal?.cause).toBe(violation);
    expect(findUnique).toHaveBeenCalledWith({ where: { id: USER_ID }, select: { id: true } });
  });

  // `createdBy: { connect: { id } }` looks the user up before the insert, so a
  // user who has gone never reaches the foreign key.
  it('answers 401 for a create that connects to the acting user, once they are gone', async () => {
    const notFound = recordNotFound();

    const refusal = await asAccountDeleted(notFound, db, { kind: 'user', userId: USER_ID });

    expect(refusal?.getStatus()).toBe(Http.Unauthorized);
    expect(refusal?.cause).toBe(notFound);
  });

  it.each([
    ['a foreign-key failure', foreignKeyViolation()],
    ['a record not found', recordNotFound()],
  ])('leaves %s alone while the acting user exists: another row went', async (_label, error) => {
    findUnique.mockResolvedValue({ id: USER_ID });

    await expect(asAccountDeleted(error, db, { kind: 'user', userId: USER_ID })).resolves.toBeUndefined();
  });

  it.each<[string, Actor | null]>([
    ['nobody', null],
    ['the system', { kind: 'system', reason: 'sweep' }],
    ['an external system', { kind: 'external', system: 'bgg', identifier: 'x' }],
  ])('leaves a foreign-key failure alone when %s acts, with no lookup', async (_label, actor) => {
    await expect(asAccountDeleted(foreignKeyViolation(), db, actor)).resolves.toBeUndefined();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['a unique violation', uniqueViolation()],
    ['a deadlock', deadlock()],
    ['any other error', new Error('boom')],
  ])('leaves %s alone, with no lookup', async (_label, error) => {
    await expect(asAccountDeleted(error, db, { kind: 'user', userId: USER_ID })).resolves.toBeUndefined();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("leaves the write's own error to answer when the lookup fails", async () => {
    findUnique.mockRejectedValue(new Error('the database went away'));

    await expect(
      asAccountDeleted(foreignKeyViolation(), db, { kind: 'user', userId: USER_ID }),
    ).resolves.toBeUndefined();
  });
});
