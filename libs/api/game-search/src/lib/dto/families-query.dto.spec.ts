import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { EXPANSIONS_ID_MAX_LENGTH } from './expansions-query.dto';
import { FamiliesQueryDto } from './families-query.dto';

/**
 * #1450. Every field reaches the coordinator, and all key its cache of a
 * family's pages, so each is bounded. The page is 1 to 50 games from an
 * offset of 0 to 100 000, which keeps it inside the proto's int32.
 */
describe('FamiliesQueryDto', () => {
  const failingFields = async (plain: Record<string, unknown>): Promise<string[]> => {
    const errors = await validate(plainToInstance(FamiliesQueryDto, { gatewayId: 'bgg', externalId: '13', ...plain }));
    return errors.map((error) => error.property);
  };

  it('pages 20 games from the start when the request names no page', () => {
    const dto = plainToInstance(FamiliesQueryDto, { gatewayId: 'bgg', externalId: '13' });

    expect(dto.pageSize).toBe(20);
    expect(dto.offset).toBe(0);
  });

  it('reads the page the query string names as numbers', () => {
    const dto = plainToInstance(FamiliesQueryDto, {
      gatewayId: 'bgg',
      familyExternalId: '3',
      limit: '5',
      offset: '10',
    });

    expect(dto.pageSize).toBe(5);
    expect(dto.offset).toBe(10);
  });

  it('accepts a page at each bound, and each id at its limit', async () => {
    const id = 'a'.repeat(EXPANSIONS_ID_MAX_LENGTH);

    expect(await failingFields({ limit: '1', offset: '0' })).toEqual([]);
    expect(await failingFields({ limit: '50', offset: '100000' })).toEqual([]);
    expect(await failingFields({ gatewayId: id, externalId: id, familyExternalId: id })).toEqual([]);
  });

  it.each([
    ['limit', '0'],
    ['limit', '51'],
    ['limit', '1.5'],
    ['offset', '-1'],
    ['offset', '100001'],
  ])('refuses a %s of %s', async (field, value) => {
    expect(await failingFields({ [field]: value })).toEqual([field]);
  });

  it.each(['gatewayId', 'externalId', 'familyExternalId'])(
    'refuses a %s one character past the limit',
    async (field) => {
      expect(await failingFields({ [field]: 'a'.repeat(EXPANSIONS_ID_MAX_LENGTH + 1) })).toEqual([field]);
    },
  );

  it('takes a search language of the longest tag length and refuses one longer (#1969)', async () => {
    expect(await failingFields({ searchLanguage: 'a'.repeat(LANGUAGE_TAG_MAX_LENGTH) })).toEqual([]);
    expect(await failingFields({ searchLanguage: 'a'.repeat(LANGUAGE_TAG_MAX_LENGTH + 1) })).toEqual([
      'searchLanguage',
    ]);
  });

  it('refuses a request with no DataGateway', async () => {
    const errors = await validate(plainToInstance(FamiliesQueryDto, { externalId: '13' }));

    expect(errors.map((error) => error.property)).toEqual(['gatewayId']);
  });
});
