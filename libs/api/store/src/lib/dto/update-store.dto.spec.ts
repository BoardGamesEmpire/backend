import { plainToInstance } from 'class-transformer';
import type { ValidationError } from 'class-validator';
import { validate } from 'class-validator';
import { STORE_NAME_MAX_LENGTH } from './create-store.dto';
import { UpdateStoreDto } from './update-store.dto';

/**
 * Transforms and validates a body as the global pipe does (apps/api/src/main.ts):
 * implicit conversion on, unknown keys refused (#933).
 */
async function check(body: Record<string, unknown>): Promise<{ dto: UpdateStoreDto; errors: ValidationError[] }> {
  const dto = plainToInstance(UpdateStoreDto, body, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return { dto, errors };
}

const failed = (errors: ValidationError[]): string[] => errors.map(({ property }) => property);

describe('UpdateStoreDto (#933)', () => {
  // The service, not the DTO, refuses an edit that names no field.
  it('accepts an empty body', async () => {
    expect((await check({})).errors).toEqual([]);
  });

  it('trims a new name and keeps a new https site address', async () => {
    const { dto, errors } = await check({ name: ' Steam Store ', siteUrl: 'https://store.steampowered.com/' });

    expect(errors).toEqual([]);
    expect(dto).toEqual({ name: 'Steam Store', siteUrl: 'https://store.steampowered.com/' });
  });

  // null clears the site address; a store always has a name (#933).
  it('takes a null site address, and refuses a null name', async () => {
    const cleared = await check({ siteUrl: null });

    expect(cleared.errors).toEqual([]);
    expect(cleared.dto.siteUrl).toBeNull();
    expect(failed((await check({ name: null })).errors)).toEqual(['name']);
  });

  it('refuses a name of only spaces, and one over the limit once trimmed', async () => {
    expect(failed((await check({ name: '   ' })).errors)).toEqual(['name']);
    expect(failed((await check({ name: 'a'.repeat(STORE_NAME_MAX_LENGTH + 1) })).errors)).toEqual(['name']);
  });

  // As on an add: one stored form, so a rename can't slip past the name's
  // unique index with a combining accent (#933).
  it('renames in composed form', async () => {
    expect((await check({ name: 'Cafe\u0301' })).dto.name).toBe('Caf\u00e9');
  });

  it('refuses a site address that is not https', async () => {
    expect(failed((await check({ siteUrl: 'http://store.example/' })).errors)).toEqual(['siteUrl']);
  });

  // As on an add: the anonymous store list would show it (#933).
  it('refuses a site address that carries a user name or password', async () => {
    expect(failed((await check({ siteUrl: 'https://user:pass@example.com' })).errors)).toEqual(['siteUrl']);
  });

  it('refuses a site address with a NUL character, which the database would refuse (#933)', async () => {
    expect(failed((await check({ siteUrl: 'https://store.example/a\u0000b' })).errors)).toEqual(['siteUrl']);
  });

  // An edit that rewrote the client request id would strand the retry it
  // exists for (ADR 0002).
  it('refuses a key, a client request id, or a retirement sent as a field', async () => {
    expect(failed((await check({ key: 'steam' })).errors)).toEqual(['key']);
    expect(failed((await check({ clientRequestId: 'req-2' })).errors)).toEqual(['clientRequestId']);
    expect(failed((await check({ retiredAt: '2026-12-05T12:00:00.000Z' })).errors)).toEqual(['retiredAt']);
  });
});
