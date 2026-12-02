import { PrismaError } from '@status/codes';
import { Prisma } from '../client';
import { driverAdapterCauseOf, sqlStateOf, sqlStateOfError } from './driver-error';
import { checkViolation, deadlock, foreignKeyViolation, uniqueViolation } from './prisma-error.fixtures';

describe('sqlStateOfError (#67)', () => {
  it.each([
    ['a raw statement (P2010), under meta', deadlock({ shape: 'raw' }), '40P01'],
    ['a model write (P2034), under meta', deadlock(), '40P01'],
    ['a mapped foreign key violation (P2003), under meta', foreignKeyViolation(), '23503'],
    ['a raw foreign key violation (P2010), under meta', foreignKeyViolation({ shape: 'raw' }), '23503'],
    ['a bare foreign key violation', foreignKeyViolation({ shape: 'bare' }), '23503'],
    ['a raw check violation (P2010), under meta', checkViolation(), '23514'],
    ['a mapped unique violation (P2002), under meta', uniqueViolation(), '23505'],
    ['a bare driver adapter error (the #398 shape)', deadlock({ shape: 'bare' }), '40P01'],
    ['a bare one with only the passthrough code', deadlock({ shape: 'bare', omitOriginalCode: true }), '40P01'],
  ])('reads the SQLSTATE of %s', (_label, error, sqlState) => {
    expect(sqlStateOfError(error)).toBe(sqlState);
  });

  // Another library's error can carry a `cause` with a `code`; only a driver
  // adapter's cause names a `kind` (#1172).
  it('reads a bare cause only when it names a kind', () => {
    expect(sqlStateOfError({ cause: { originalCode: '23503' } })).toBeUndefined();
    expect(sqlStateOfError({ cause: { kind: 'postgres', originalCode: '23503' } })).toBe('23503');
  });

  it('is undefined for an error that carries no driver cause, and for anything not an object', () => {
    const unmapped = new Prisma.PrismaClientKnownRequestError('not found', {
      code: PrismaError.RecordNotFound,
      clientVersion: 'test',
    });

    expect(sqlStateOfError(unmapped)).toBeUndefined();
    expect(sqlStateOfError(new Error('deadlock detected'))).toBeUndefined();
    expect(sqlStateOfError('23503')).toBeUndefined();
    expect(sqlStateOfError(null)).toBeUndefined();
  });
});

describe('driverAdapterCauseOf (#67)', () => {
  it("returns the cause record itself, for the fields beside the SQLSTATE (the constraint, Postgres's message)", () => {
    expect(driverAdapterCauseOf(foreignKeyViolation({ index: 'test_fkey' }))).toMatchObject({
      kind: 'ForeignKeyConstraintViolation',
      constraint: { index: 'test_fkey' },
    });
  });
});

describe('sqlStateOf (#67)', () => {
  it('prefers originalCode, falls back to the passthrough code, and reads nothing else', () => {
    expect(sqlStateOf({ originalCode: '23503', code: '40P01' })).toBe('23503');
    expect(sqlStateOf({ code: '40P01' })).toBe('40P01');
    expect(sqlStateOf({ kind: 'postgres' })).toBeUndefined();
    expect(sqlStateOf(undefined)).toBeUndefined();
  });
});
