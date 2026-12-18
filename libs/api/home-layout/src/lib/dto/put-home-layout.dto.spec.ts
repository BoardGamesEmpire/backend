import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DeleteHomeLayoutQuery } from './delete-home-layout.query';
import { PutHomeLayoutDto } from './put-home-layout.dto';

/** Mirrors the global I18nValidationPipe configuration (see apps/api main.ts). */
async function validateAsThePipeDoes<T extends object>(cls: new () => T, payload: Record<string, unknown>) {
  const dto = plainToInstance(cls, payload, { enableImplicitConversion: true });
  const errors = await validate(dto, { forbidNonWhitelisted: true, whitelist: true });

  return { dto, properties: errors.map((error) => error.property) };
}

describe('PutHomeLayoutDto', () => {
  const entries = [{ hidden: false, id: 'core.stats' }];

  it('takes a null baseVersion for a first layout (#1830)', async () => {
    await expect(validateAsThePipeDoes(PutHomeLayoutDto, { baseVersion: null, entries })).resolves.toMatchObject({
      properties: [],
    });
  });

  it.each([
    ['left out', {}],
    ['0', { baseVersion: 0 }],
    ['a fraction', { baseVersion: 1.5 }],
    ['sent as text', { baseVersion: '3' }],
  ])('refuses a baseVersion %s (#1830)', async (_, extra) => {
    const { properties } = await validateAsThePipeDoes(PutHomeLayoutDto, { entries, ...extra });

    expect(properties).toEqual(['baseVersion']);
  });

  it('refuses entries that are not a list (#1830)', async () => {
    const { properties } = await validateAsThePipeDoes(PutHomeLayoutDto, { baseVersion: 1, entries: 'core.stats' });

    expect(properties).toEqual(['entries']);
  });

  // The global pipe converts values to their declared types. The entries must
  // reach `parseHomeLayoutEntries` as sent, or `hidden: "false"` would be read
  // as true (#1830).
  it('passes each entry through unconverted (#1830)', async () => {
    const { dto, properties } = await validateAsThePipeDoes(PutHomeLayoutDto, {
      baseVersion: 2,
      entries: [{ hidden: 'false', id: 'core.stats', settings: { n: '5' } }],
    });

    expect(properties).toEqual([]);
    expect(dto.entries).toEqual([{ hidden: 'false', id: 'core.stats', settings: { n: '5' } }]);
  });
});

describe('DeleteHomeLayoutQuery', () => {
  it('reads the base version from the query string (#1830)', async () => {
    const { dto, properties } = await validateAsThePipeDoes(DeleteHomeLayoutQuery, { baseVersion: '3' });

    expect(properties).toEqual([]);
    expect(dto.baseVersion).toBe(3);
  });

  it.each([
    ['left out', {}],
    ['0', { baseVersion: '0' }],
    ['not a number', { baseVersion: 'latest' }],
  ])('refuses a base version %s (#1830)', async (_, query) => {
    const { properties } = await validateAsThePipeDoes(DeleteHomeLayoutQuery, query);

    expect(properties).toEqual(['baseVersion']);
  });
});
