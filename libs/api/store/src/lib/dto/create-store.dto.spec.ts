import { plainToInstance } from 'class-transformer';
import type { ValidationError } from 'class-validator';
import { validate } from 'class-validator';
import { CreateStoreDto, STORE_NAME_MAX_LENGTH, STORE_SITE_URL_MAX_LENGTH } from './create-store.dto';

/**
 * Transforms and validates a body as the global pipe does (apps/api/src/main.ts):
 * implicit conversion on, unknown keys refused (#933).
 */
async function check(body: Record<string, unknown>): Promise<{ dto: CreateStoreDto; errors: ValidationError[] }> {
  const dto = plainToInstance(CreateStoreDto, body, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return { dto, errors };
}

const failed = (errors: ValidationError[]): string[] => errors.map(({ property }) => property);

/** An https address exactly `length` characters long. */
const urlOfLength = (length: number): string => {
  const prefix = 'https://store.example/';

  return prefix + 'a'.repeat(length - prefix.length);
};

describe('CreateStoreDto (#933)', () => {
  it('trims the name, and keeps an https site address', async () => {
    const { dto, errors } = await check({ name: '  Humble Store ', siteUrl: 'https://www.humblebundle.com/store' });

    expect(errors).toEqual([]);
    expect(dto).toEqual({ name: 'Humble Store', siteUrl: 'https://www.humblebundle.com/store' });
  });

  it('takes a store with no site address, left out or null (#933)', async () => {
    expect((await check({ name: 'Humble Store' })).errors).toEqual([]);
    expect((await check({ name: 'Humble Store', siteUrl: null })).errors).toEqual([]);
  });

  // Trimmed before the length check, so spaces neither make a name nor push
  // one over the limit (#933).
  it('refuses a missing name, one of only spaces, and one over the limit once trimmed', async () => {
    expect(failed((await check({})).errors)).toEqual(['name']);
    expect(failed((await check({ name: '   ' })).errors)).toEqual(['name']);
    expect(failed((await check({ name: 'a'.repeat(STORE_NAME_MAX_LENGTH + 1) })).errors)).toEqual(['name']);
    expect((await check({ name: ` ${'a'.repeat(STORE_NAME_MAX_LENGTH)} ` })).errors).toEqual([]);
  });

  // The name's unique index compares bytes, so "Café" written with a
  // combining accent must arrive as the stored form, and the limit counts
  // what is stored (#933).
  it('stores the name in composed form, and counts its length composed', async () => {
    const { dto, errors } = await check({ name: 'Cafe\u0301' });

    expect(errors).toEqual([]);
    expect(dto.name).toBe('Caf\u00e9');
    expect((await check({ name: 'e\u0301'.repeat(STORE_NAME_MAX_LENGTH) })).errors).toEqual([]);
  });

  // A retried add answers the store it made (ADR 0002). The shared rules
  // trim the key, and refuse a blank one rather than drop it.
  it('takes a client request id, trimmed, and refuses a blank one', async () => {
    const { dto, errors } = await check({ name: 'S', clientRequestId: ' req-1 ' });

    expect(errors).toEqual([]);
    expect(dto.clientRequestId).toBe('req-1');
    expect(failed((await check({ name: 'S', clientRequestId: '  ' })).errors)).toEqual(['clientRequestId']);
  });

  // Postgres refuses a null character in text, so the key answers 400 here
  // rather than 500 from the database (#1654).
  it('refuses a client request id containing a null character (#1654)', async () => {
    expect(failed((await check({ name: 'S', clientRequestId: 'a\u0000b' })).errors)).toEqual(['clientRequestId']);
  });

  // Read as sent: implicit conversion would turn 5 into '5' and let it pass.
  it('refuses a name that is not a string', async () => {
    expect(failed((await check({ name: 5 })).errors)).toEqual(['name']);
  });

  // The server never fetches the address, but a reader follows it, so only
  // https is taken (#933).
  it.each([
    ['plain http', 'http://store.example/'],
    ['no scheme', 'store.example/games'],
    ['another scheme', 'ftp://store.example/'],
    ['not an address', 'a store'],
    ['a number', 5],
  ])('refuses a site address that is %s', async (_, siteUrl) => {
    expect(failed((await check({ name: 'Humble Store', siteUrl })).errors)).toEqual(['siteUrl']);
  });

  // The anonymous store list shows the address, and the server never fetches
  // it, so it never needs a user name or password in it (#933).
  it('refuses a site address that carries a user name or password', async () => {
    for (const siteUrl of ['https://user:pass@example.com', 'https://user@example.com/store']) {
      expect(failed((await check({ name: 'Humble Store', siteUrl })).errors)).toEqual(['siteUrl']);
    }
  });

  it('refuses a site address with a NUL character, which the database would refuse (#933)', async () => {
    expect(failed((await check({ name: 'Humble Store', siteUrl: 'https://store.example/a\u0000b' })).errors)).toEqual([
      'siteUrl',
    ]);
  });

  it(`refuses a site address longer than ${STORE_SITE_URL_MAX_LENGTH} characters`, async () => {
    expect((await check({ name: 'S', siteUrl: urlOfLength(STORE_SITE_URL_MAX_LENGTH) })).errors).toEqual([]);
    expect(failed((await check({ name: 'S', siteUrl: urlOfLength(STORE_SITE_URL_MAX_LENGTH + 1) })).errors)).toEqual([
      'siteUrl',
    ]);
  });

  // The key is how the server finds the stores it seeds; nobody sends one.
  it('refuses a key, or any other unknown field', async () => {
    expect(failed((await check({ name: 'S', key: 'humble' })).errors)).toEqual(['key']);
    expect(failed((await check({ name: 'S', retiredAt: null })).errors)).toEqual(['retiredAt']);
  });
});
