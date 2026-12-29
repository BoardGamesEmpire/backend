import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListGameCollectionsQueryDto, ListUserGameCollectionsQueryDto } from './list-game-collections.query.dto';

/** Mirrors the global I18nValidationPipe configuration (see apps/api main.ts). */
async function validated(
  dtoClass: typeof ListGameCollectionsQueryDto | typeof ListUserGameCollectionsQueryDto,
  query: Record<string, unknown>,
) {
  const dto = plainToInstance(dtoClass, query, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return {
    dto,
    properties: errors.map((error) => error.property),
    constraints: errors.flatMap((error) => Object.keys(error.constraints ?? {})),
  };
}

// Both collection lists filter by the store a copy was bought from (#933).
describe.each([
  ['ListGameCollectionsQueryDto', ListGameCollectionsQueryDto],
  ['ListUserGameCollectionsQueryDto', ListUserGameCollectionsQueryDto],
])('%s storeId (#933)', (_, dtoClass) => {
  it('takes a store id', async () => {
    const { dto, properties } = await validated(dtoClass, { storeId: 'store-steam' });

    expect(properties).toEqual([]);
    expect(dto.storeId).toBe('store-steam');
  });

  it('is optional', async () => {
    await expect(validated(dtoClass, {})).resolves.toMatchObject({ properties: [] });
  });

  // `?storeId=` names no store, so it is refused rather than read as no filter.
  it('refuses an empty storeId', async () => {
    const { properties, constraints } = await validated(dtoClass, { storeId: '' });

    expect(properties).toEqual(['storeId']);
    expect(constraints).toContain('isNotEmpty');
  });

  // A repeated `?storeId=` arrives as an array; the filter takes one store.
  it('refuses a repeated storeId', async () => {
    const { properties, constraints } = await validated(dtoClass, { storeId: ['a', 'b'] });

    expect(properties).toEqual(['storeId']);
    expect(constraints).toContain('isString');
  });
});

describe.each([
  ['ListGameCollectionsQueryDto', ListGameCollectionsQueryDto],
  ['ListUserGameCollectionsQueryDto', ListUserGameCollectionsQueryDto],
])('%s favorite (#1980)', (_, dtoClass) => {
  // Implicit conversion would read any text as true, "false" included. Only
  // "true" is, as in every filter `TransformBoolean` reads.
  it.each([
    ['true', true],
    ['false', false],
    ['maybe', false],
  ])('reads %s as a boolean', async (sent, expected) => {
    const { dto, properties } = await validated(dtoClass, { favorite: sent });

    expect(properties).toEqual([]);
    expect(dto.favorite).toBe(expected);
  });

  it('is unset when it is not sent', async () => {
    const { dto, properties } = await validated(dtoClass, {});

    expect(properties).toEqual([]);
    expect(dto.favorite).toBeUndefined();
  });
});
