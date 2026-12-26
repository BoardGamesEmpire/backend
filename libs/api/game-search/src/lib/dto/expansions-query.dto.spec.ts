import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { EXPANSIONS_ID_MAX_LENGTH, ExpansionsQueryDto } from './expansions-query.dto';

/**
 * #1067. Every field is bounded. All but `gameId`, which the API resolves to
 * DataGateway links itself, reach the coordinator and key its expansions
 * cache, and the external ID and the search language are sent on to the
 * DataGateway on the server's credentials. The key holds those two hashed
 * (#1969), so their bounds limit what a DataGateway is sent.
 */
describe('ExpansionsQueryDto', () => {
  const failingFields = async (plain: Record<string, unknown>): Promise<string[]> => {
    const errors = await validate(plainToInstance(ExpansionsQueryDto, plain));
    return errors.map((error) => error.property);
  };

  it('accepts each id at its limit, and a search language at its limit', async () => {
    const id = 'a'.repeat(EXPANSIONS_ID_MAX_LENGTH);

    expect(
      await failingFields({
        gatewayId: id,
        externalId: id,
        gameId: id,
        searchLanguage: 'a'.repeat(LANGUAGE_TAG_MAX_LENGTH),
      }),
    ).toEqual([]);
  });

  it.each(['gatewayId', 'externalId', 'gameId'])('refuses a %s one character past the limit', async (field) => {
    expect(await failingFields({ [field]: 'a'.repeat(EXPANSIONS_ID_MAX_LENGTH + 1) })).toEqual([field]);
  });

  it('refuses a search language one character past the limit', async () => {
    expect(await failingFields({ searchLanguage: 'a'.repeat(LANGUAGE_TAG_MAX_LENGTH + 1) })).toEqual([
      'searchLanguage',
    ]);
  });
});
