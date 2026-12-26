import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { plainToInstance } from 'class-transformer';
import type { ValidationError } from 'class-validator';
import { validateSync } from 'class-validator';
import { ImportStartDto } from './import-start.dto';

const CORRELATION_ID = '0198c0de-0000-7000-8000-000000000001';

const read = (games: unknown) =>
  plainToInstance(ImportStartDto, { correlationId: CORRELATION_ID, games }, { enableImplicitConversion: true });

/** The names of the failed checks, nested ones included. */
const failures = (games: unknown): string[] => {
  const constraints = (errors: ValidationError[]): string[] =>
    errors.flatMap((error) => [...Object.keys(error.constraints ?? {}), ...constraints(error.children ?? [])]);

  return constraints(validateSync(read(games)));
};

describe('ImportStartDto', () => {
  it('takes several games, each with its own expansions or none (#122)', () => {
    expect(
      failures([
        { gatewayId: 'bgg', externalId: '13', expansionExternalIds: ['926'] },
        { gatewayId: 'igdb', externalId: '13' },
      ]),
    ).toEqual([]);
  });

  it('takes a search language of the longest tag length and refuses one longer (#1969)', () => {
    const failed = (searchLanguage: string) =>
      validateSync(
        plainToInstance(ImportStartDto, {
          correlationId: CORRELATION_ID,
          games: [{ gatewayId: 'bgg', externalId: '13' }],
          searchLanguage,
        }),
      ).map((e) => [e.property, Object.keys(e.constraints ?? {})]);

    expect(failed('a'.repeat(LANGUAGE_TAG_MAX_LENGTH))).toEqual([]);
    expect(failed('a'.repeat(LANGUAGE_TAG_MAX_LENGTH + 1))).toEqual([['searchLanguage', ['maxLength']]]);
  });

  // The api's pipe converts by the declared type, and null must survive it:
  // turned into 'null', it would be refused as no language tag.
  it('reads a null search language as null, not as text (#39)', () => {
    const dto = plainToInstance(
      ImportStartDto,
      { correlationId: CORRELATION_ID, games: [{ gatewayId: 'bgg', externalId: '13' }], searchLanguage: null },
      { enableImplicitConversion: true },
    );

    expect(validateSync(dto)).toEqual([]);
    expect(dto.searchLanguage).toBeNull();
  });

  it('trims every id, so a padded id names the same game', () => {
    const { games } = read([{ gatewayId: ' bgg ', externalId: ' 13', expansionExternalIds: ['926 '] }]);

    expect(games).toEqual([{ gatewayId: 'bgg', externalId: '13', expansionExternalIds: ['926'] }]);
  });

  it.each([
    ['no games', [], 'arrayNotEmpty'],
    ['games that are no list', 'bgg', 'isArray'],
    ['a list in place of a game', [[]], 'isObject'],
    ['a blank external id', [{ gatewayId: 'bgg', externalId: '  ' }], 'isNotEmpty'],
    ['no DataGateway', [{ externalId: '13' }], 'isString'],
    ['an external id over 128 characters', [{ gatewayId: 'bgg', externalId: '1'.repeat(129) }], 'maxLength'],
    [
      'a blank expansion id',
      [{ gatewayId: 'bgg', externalId: '13', expansionExternalIds: ['926', ' '] }],
      'isNotEmpty',
    ],
    [
      'an expansion id over 128 characters',
      [{ gatewayId: 'bgg', externalId: '13', expansionExternalIds: ['1'.repeat(129)] }],
      'maxLength',
    ],
  ])('refuses %s', (_case, games, constraint) => {
    expect(failures(games)).toContain(constraint);
  });
});
