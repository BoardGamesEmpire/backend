import { DECORATORS } from '@nestjs/swagger';
import { plainToInstance } from 'class-transformer';
import type { ValidationError } from 'class-validator';
import { validate } from 'class-validator';
import { ClientRequestIdProperty, MAX_CLIENT_REQUEST_ID_LENGTH } from './client-request-id-property.decorator';

class CreateDto {
  @ClientRequestIdProperty('event')
  clientRequestId?: string;
}

/** Mirrors the global I18nValidationPipe configuration (see apps/api main.ts). */
async function validated(payload: Record<string, unknown>) {
  const dto = plainToInstance(CreateDto, payload, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return { dto, properties: errors.map((error) => error.property) };
}

// The catalog key each failed constraint's message names, keyed
// `<property>.<constraint>`: the part of the `key|{…}` marker before the first
// `|`. Read here rather than through `validationCatalogKeys`, because
// `@bge/testing`, which holds that helper, depends on this lib.
const catalogKeys = (errors: readonly ValidationError[]): Record<string, string> =>
  Object.fromEntries(
    errors.flatMap((error) =>
      Object.entries(error.constraints ?? {}).map(([constraint, message]) => [
        `${error.property}.${constraint}`,
        message.split('|')[0],
      ]),
    ),
  );

describe('ClientRequestIdProperty (#252)', () => {
  it('accepts the key left out, for a create nobody will retry', async () => {
    await expect(validated({})).resolves.toMatchObject({ properties: [] });
  });

  it('trims a padded key, so a retry that differs only in padding finds the same row (#252)', async () => {
    const { dto, properties } = await validated({ clientRequestId: '  k ' });

    expect(properties).toEqual([]);
    expect(dto.clientRequestId).toBe('k');
  });

  it(`accepts a key of exactly ${MAX_CLIENT_REQUEST_ID_LENGTH} characters`, async () => {
    await expect(validated({ clientRequestId: 'k'.repeat(MAX_CLIENT_REQUEST_ID_LENGTH) })).resolves.toMatchObject({
      properties: [],
    });
  });

  // A blank key answers 400 rather than reaching the service, where it would be
  // read as no key and silently cost the caller its retry guarantee. The trim
  // runs before the length check, so whitespace alone is blank too.
  it.each([[''], ['   '], ['k'.repeat(MAX_CLIENT_REQUEST_ID_LENGTH + 1)]])('rejects %p', async (clientRequestId) => {
    await expect(validated({ clientRequestId })).resolves.toMatchObject({ properties: ['clientRequestId'] });
  });

  // Postgres refuses a null character in text, so a key carrying one would
  // reach the replay lookup and answer 500 from the database, not 400 (#933,
  // #1654). Every keyed create takes its key through this decorator.
  it('refuses a key containing a null character, with its catalog key (#1654)', async () => {
    const dto = plainToInstance(CreateDto, { clientRequestId: 'a\u0000b' }, { enableImplicitConversion: true });
    const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

    expect(catalogKeys(errors)).toEqual({ 'clientRequestId.notContains': 'validation.noNullCharacter' });
  });

  // The global pipe's implicit conversion would otherwise accept these as the
  // strings '5', 'true' and '[object Object]', and every create keyed with an
  // object would share the last one, each replaying the first (#252).
  it.each([[5], [true], [{ key: 'k' }], [['k']]])('rejects the non-string %p', async (clientRequestId) => {
    await expect(validated({ clientRequestId })).resolves.toMatchObject({ properties: ['clientRequestId'] });
  });

  it('publishes its bounds, and names the record a replay returns', () => {
    const published: Record<string, unknown> = Reflect.getMetadata(
      DECORATORS.API_MODEL_PROPERTIES,
      CreateDto.prototype,
      'clientRequestId',
    );

    expect(published).toMatchObject({ required: false, minLength: 1, maxLength: 128 });
    expect(published['description']).toEqual(expect.stringContaining('ORIGINAL event'));
  });

  // The route's own permission check runs before the replay lookup, so a key
  // is no way around a ban, and the description must not promise one (#251).
  it('tells the client that a repeat is still refused to a user refused the create since', () => {
    const published: Record<string, unknown> = Reflect.getMetadata(
      DECORATORS.API_MODEL_PROPERTIES,
      CreateDto.prototype,
      'clientRequestId',
    );

    expect(published['description']).toEqual(expect.stringContaining('is refused the repeat too'));
  });

  it("adds the route's sentence on what a repeat does not do again", () => {
    class NotifyingCreateDto {
      @ClientRequestIdProperty('report', 'A repeat does not forward the report to its sinks again.')
      clientRequestId?: string;
    }

    const published: Record<string, unknown> = Reflect.getMetadata(
      DECORATORS.API_MODEL_PROPERTIES,
      NotifyingCreateDto.prototype,
      'clientRequestId',
    );

    expect(published['description']).toEqual(
      expect.stringContaining('too. A repeat does not forward the report to its sinks again. The repeat'),
    );
  });

  // A key kept per entry, or whose repeat may write, must not also carry the
  // usual sentence that says otherwise (#1613).
  it('says a create’s own scope, permission and payload in place of the usual ones (#1613)', () => {
    class ScopedCreateDto {
      @ClientRequestIdProperty('copy', undefined, {
        payload: 'A found key ignores the payload.',
        permission: 'The repeat needs update.',
        scope: 'collection entry',
      })
      clientRequestId?: string;
    }

    const published: Record<string, unknown> = Reflect.getMetadata(
      DECORATORS.API_MODEL_PROPERTIES,
      ScopedCreateDto.prototype,
      'clientRequestId',
    );

    expect(published['description']).toEqual(expect.stringContaining('scoped per collection entry.'));
    expect(published['description']).toEqual(
      expect.stringContaining('since. The repeat needs update. A found key ignores the payload. Keys are kept'),
    );
    expect(published['description']).not.toMatch(/per user|kind of create|first writer wins/);
  });

  // A route that can't be retried safely without a key asks for one (#1577).
  it('requires the key where the create says it does, and publishes it as required (#1577)', async () => {
    class RequiredKeyDto {
      @ClientRequestIdProperty('product', undefined, { required: true })
      clientRequestId!: string;
    }

    const errorsOf = async (payload: Record<string, unknown>) =>
      catalogKeys(
        await validate(plainToInstance(RequiredKeyDto, payload, { enableImplicitConversion: true }), {
          whitelist: true,
          forbidNonWhitelisted: true,
        }),
      );

    await expect(errorsOf({ clientRequestId: 'k' })).resolves.toEqual({});
    for (const payload of [{}, { clientRequestId: null }]) {
      await expect(errorsOf(payload)).resolves.toMatchObject({ 'clientRequestId.isString': 'validation.isString' });
    }

    expect(
      Reflect.getMetadata(DECORATORS.API_MODEL_PROPERTIES, RequiredKeyDto.prototype, 'clientRequestId'),
    ).toMatchObject({ required: true });
  });
});
