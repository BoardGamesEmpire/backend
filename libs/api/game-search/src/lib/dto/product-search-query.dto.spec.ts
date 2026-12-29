import { GameType, PlatformType, ProductKind } from '@bge/database';
import { GAME_SEARCH_MAX_GATEWAY_IDS } from '@bge/shared';
import { validationCatalogKeys } from '@bge/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { EXPANSIONS_ID_MAX_LENGTH } from './expansions-query.dto';
import { ProductSearchQueryDto } from './product-search-query.dto';
import { ProductsForGameQueryDto } from './products-for-game-query.dto';

/** As the global pipe builds and checks a query (apps/api/src/main.ts). */
const check = async <T extends object>(type: new () => T, plain: Record<string, unknown>) => {
  const dto = plainToInstance(type, plain, { enableImplicitConversion: true });
  const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });

  return { dto, errors, failing: errors.map(({ property }) => property) };
};

describe('ProductSearchQueryDto (#1574)', () => {
  const search = (plain: Record<string, unknown> = {}) => check(ProductSearchQueryDto, { query: 'dice', ...plain });

  it('splits its comma-separated lists', async () => {
    const { dto, failing } = await search({
      gatewayIds: 'bgg-1,igdb-1',
      platformTypes: 'Tabletop,PC',
      gameTypes: 'BoardGame',
      excludedGameTypes: '',
      productKinds: 'Book, Deck',
    });

    expect(failing).toEqual([]);
    expect(dto.gatewayIds).toEqual(['bgg-1', 'igdb-1']);
    expect(dto.platformTypes).toEqual([PlatformType.Tabletop, PlatformType.PC]);
    expect(dto.gameTypes).toEqual([GameType.BoardGame]);
    expect(dto.excludedGameTypes).toEqual([]);
    expect(dto.productKinds).toEqual([ProductKind.Book, ProductKind.Deck]);
  });

  // Cut before the blank ones are dropped, the list would lose the id it
  // names, and an empty list asks every DataGateway.
  it('keeps a DataGateway sent after more blank ids than a search may name', async () => {
    const blanks = Array.from({ length: GAME_SEARCH_MAX_GATEWAY_IDS + 1 }, () => '');
    const { dto, failing } = await search({ gatewayIds: [...blanks, 'bgg-1'] });

    expect(failing).toEqual([]);
    expect(dto.gatewayIds).toEqual(['bgg-1']);
  });

  it('refuses more DataGateways than a search may name with validation.arrayMaxSize alone', async () => {
    const ids = [...Array.from({ length: GAME_SEARCH_MAX_GATEWAY_IDS + 1 }, () => 'bgg-1'), 'x'.repeat(200)];
    const { dto, errors } = await search({ gatewayIds: ids.join(',') });

    expect(dto.gatewayIds).toHaveLength(GAME_SEARCH_MAX_GATEWAY_IDS + 1);
    expect(validationCatalogKeys(errors)).toEqual({ 'gatewayIds.arrayMaxSize': 'validation.arrayMaxSize' });
  });

  it('defaults to both halves and a first page of 20', async () => {
    const { dto, failing } = await search();

    expect(failing).toEqual([]);
    expect(dto).toMatchObject({ includeLocal: true, includeExternal: true, offset: 0, pageSize: 20 });
    expect(dto.limit).toBeUndefined();
  });

  it('refuses an unknown product kind with validation.each.isIn', async () => {
    const { errors } = await search({ productKinds: 'Book,Miniature' });

    expect(validationCatalogKeys(errors)).toEqual({ 'productKinds.isIn': 'validation.each.isIn' });
  });

  it.each(['contentTypes', 'playerCountMin', 'playerCountMax', 'playTimeMin', 'playTimeMax'])(
    'refuses %s, which narrows games and not products',
    async (parameter) => {
      const { errors, failing } = await search({ [parameter]: '1' });

      expect(failing).toEqual([parameter]);
      expect(errors[0]?.constraints).toHaveProperty('whitelistValidation');
    },
  );

  // An empty query is dropped on its way over gRPC, and reaches a DataGateway
  // as none at all.
  it('refuses an empty query with validation.isNotEmpty', async () => {
    expect(validationCatalogKeys((await search({ query: '' })).errors)).toEqual({
      'query.isNotEmpty': 'validation.isNotEmpty',
    });
  });

  it('requires a query, and refuses a limit past 100', async () => {
    expect((await check(ProductSearchQueryDto, {})).failing).toEqual(['query']);
    expect((await search({ limit: '101' })).failing).toEqual(['limit']);
  });
});

describe('ProductsForGameQueryDto (#1574)', () => {
  const forGame = (plain: Record<string, unknown>) => check(ProductsForGameQueryDto, plain);

  it('takes its target, the language, publish years, kinds and the page', async () => {
    const { dto, failing } = await forGame({
      gatewayId: 'bgg',
      externalId: '13',
      searchLanguage: 'de',
      publishYearMin: '1990',
      publishYearMax: '2000',
      publishYearIncludeUnknown: 'true',
      productKinds: 'Accessory',
      limit: '5',
      offset: '10',
    });

    expect(failing).toEqual([]);
    expect(dto).toMatchObject({
      publishYearMin: 1990,
      publishYearMax: 2000,
      publishYearIncludeUnknown: true,
      productKinds: [ProductKind.Accessory],
      pageSize: 5,
      offset: 10,
    });
  });

  // The DataGateways list a game's products whole (#1572): nothing else narrows them.
  it.each([
    'query',
    'platformTypes',
    'gameTypes',
    'excludedGameTypes',
    'gatewayIds',
    'includeLocal',
    'contentTypes',
    'playerCountMin',
    'playerCountMax',
    'playTimeMin',
    'playTimeMax',
  ])('refuses %s', async (parameter) => {
    const { errors, failing } = await forGame({ gameId: 'g1', [parameter]: 'x' });

    expect(failing).toEqual([parameter]);
    expect(errors[0]?.constraints).toHaveProperty('whitelistValidation');
  });

  it.each(['gatewayId', 'externalId', 'gameId'])('refuses an empty %s, or one past its length', async (field) => {
    expect((await forGame({ [field]: '' })).failing).toEqual([field]);
    expect((await forGame({ [field]: 'a'.repeat(EXPANSIONS_ID_MAX_LENGTH + 1) })).failing).toEqual([field]);
    expect((await forGame({ [field]: 'a'.repeat(EXPANSIONS_ID_MAX_LENGTH) })).failing).toEqual([]);
  });

  it('refuses a maximum year below the minimum', async () => {
    const { errors } = await forGame({ gameId: 'g1', publishYearMin: '2000', publishYearMax: '1990' });

    expect(validationCatalogKeys(errors)).toEqual({
      'publishYearMax.notLessThanProperty': 'validation.notLessThanProperty',
    });
  });
});
