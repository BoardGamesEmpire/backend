import { DEFAULT_MAX_PAGE_SIZE, DEFAULT_PAGE_SIZE } from '@bge/shared';
import { validationCatalogKeys } from '@bge/testing';
import { DECORATORS } from '@nestjs/swagger';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ListChatMessagesQueryDto, MAX_CHAT_CURSOR } from './list-chat-messages.query.dto';
import { MAX_CHAT_ID_LENGTH } from './send-chat-message.dto';

type PlainQuery = Record<string, unknown>;

/**
 * Bound as the global pipe binds a query string: implicit conversion on, and
 * every value a string, or an array of them for a repeated parameter.
 */
const bind = (query: PlainQuery): ListChatMessagesQueryDto =>
  plainToInstance(ListChatMessagesQueryDto, query, { enableImplicitConversion: true });

/** Each failed constraint, with the catalog key its message names. An unknown parameter is refused, not dropped. */
const keysFor = async (query: PlainQuery): Promise<Record<string, string>> =>
  validationCatalogKeys(await validate(bind(query), { whitelist: true, forbidNonWhitelisted: true }));

/** The DTO a query becomes, once it is seen to be refused nothing. */
async function accepted(query: PlainQuery): Promise<ListChatMessagesQueryDto> {
  await expect(keysFor(query)).resolves.toEqual({});

  return bind(query);
}

describe('ListChatMessagesQueryDto (#1545)', () => {
  // The limits are written out here rather than read from the constants, so
  // changing one fails.
  it('holds the limits of a page', () => {
    // The page's size is the shared rule's, which is the one an event chat's page is held to.
    expect(DEFAULT_PAGE_SIZE).toBe(25);
    expect(DEFAULT_MAX_PAGE_SIZE).toBe(100);
    expect(MAX_CHAT_CURSOR).toBe(2_147_483_647);
  });

  it('accepts a query with nothing in it', async () => {
    await expect(accepted({})).resolves.toEqual({});
  });

  it('reads each number from its string', async () => {
    await expect(accepted({ before: '10', limit: '50', occurrenceId: 'occurrence-1' })).resolves.toEqual({
      before: 10,
      limit: 50,
      occurrenceId: 'occurrence-1',
    });

    await expect(accepted({ after: '10' })).resolves.toEqual({ after: 10 });
  });

  it('refuses a parameter it does not name', async () => {
    // The page is a keyset read: an offset has no meaning, and a stale one is a 400.
    for (const field of ['page', 'skip', 'offset', 'cursor', 'eventId']) {
      const keys = await keysFor({ [field]: '1' });

      expect(Object.keys(keys)).toEqual([`${field}.whitelistValidation`]);
    }
  });

  describe('before', () => {
    it('starts at 1: the first message is number 1, and nothing is before it', async () => {
      await expect(accepted({ before: '1' })).resolves.toEqual({ before: 1 });
      await expect(keysFor({ before: '0' })).resolves.toEqual({ 'before.min': 'validation.min' });
    });

    it('ends at the largest number the sequence column holds', async () => {
      await expect(accepted({ before: '2147483647' })).resolves.toEqual({ before: 2_147_483_647 });
      await expect(keysFor({ before: '2147483648' })).resolves.toEqual({ 'before.max': 'validation.max' });
    });
  });

  describe('after', () => {
    // 0 is the position before the first message, so a page after it starts at the first.
    it('starts at 0', async () => {
      await expect(accepted({ after: '0' })).resolves.toEqual({ after: 0 });
    });

    it('ends at the largest number the sequence column holds', async () => {
      await expect(accepted({ after: '2147483647' })).resolves.toEqual({ after: 2_147_483_647 });
      await expect(keysFor({ after: '2147483648' })).resolves.toEqual({ 'after.max': 'validation.max' });
    });
  });

  describe('limit', () => {
    it('is at least 1 and at most 100', async () => {
      await expect(accepted({ limit: '1' })).resolves.toEqual({ limit: 1 });
      await expect(accepted({ limit: '100' })).resolves.toEqual({ limit: 100 });
      await expect(keysFor({ limit: '0' })).resolves.toEqual({ 'limit.isPositive': 'validation.isPositive' });
      await expect(keysFor({ limit: '-1' })).resolves.toEqual({ 'limit.isPositive': 'validation.isPositive' });
      await expect(keysFor({ limit: '101' })).resolves.toEqual({ 'limit.max': 'validation.max' });
    });

    it('is a whole number', async () => {
      await expect(keysFor({ limit: '1.5' })).resolves.toEqual({ 'limit.isInt': 'validation.isInt' });
    });
  });

  // Implicit conversion reads a query string with `Number()`, which takes more
  // than a count: '' is 0, ' 5' is 5, '1e3' is 1000, '0x10' is 16 and ['1'] is 1.
  // A cursor read as another number would start a page somewhere the client did
  // not ask for, and an empty `after` would turn a newest-first page into the
  // oldest.
  describe.each(['before', 'after'])('%s, read as sent', (field) => {
    // A value that is not a number fails the bounds as well as the integer check.
    const refused = {
      [`${field}.isInt`]: 'validation.isInt',
      [`${field}.min`]: 'validation.min',
      [`${field}.max`]: 'validation.max',
    };

    it.each([['1.5'], [''], [' '], [' 5'], ['5 '], ['1e3'], ['0x10'], ['+5'], ['-5'], ['abc'], ['NaN'], ['Infinity']])(
      'refuses the string %j',
      async (value) => {
        await expect(keysFor({ [field]: value })).resolves.toEqual(refused);
      },
    );

    it.each([[['1']], [['1', '2']], [[]], [{ 0: '1' }], [true]])('refuses the value %j', async (value) => {
      await expect(keysFor({ [field]: value })).resolves.toEqual(refused);
    });

    it('reads a number sent as one', async () => {
      await expect(accepted({ [field]: 5 })).resolves.toEqual({ [field]: 5 });
    });
  });

  describe('occurrenceId', () => {
    it('is a string, as sent', async () => {
      // A repeated parameter arrives as an array, which implicit conversion
      // would join into one string.
      const notAString = {
        'occurrenceId.isString': 'validation.isString',
        'occurrenceId.maxLength': 'validation.maxLength',
        'occurrenceId.notContains': 'validation.noNullCharacter',
      };

      await expect(keysFor({ occurrenceId: ['a', 'b'] })).resolves.toEqual(notAString);
      await expect(keysFor({ occurrenceId: 5 })).resolves.toEqual(notAString);
    });

    it('is not empty', async () => {
      await expect(keysFor({ occurrenceId: '' })).resolves.toEqual({
        'occurrenceId.isNotEmpty': 'validation.isNotEmpty',
      });
    });

    it('is at most as long as an id a message may name', async () => {
      await expect(keysFor({ occurrenceId: 'a'.repeat(MAX_CHAT_ID_LENGTH) })).resolves.toEqual({});
      await expect(keysFor({ occurrenceId: 'a'.repeat(MAX_CHAT_ID_LENGTH + 1) })).resolves.toEqual({
        'occurrenceId.maxLength': 'validation.maxLength',
      });
    });

    // Postgres refuses the character in text, which would answer 500.
    it('refuses a null character', async () => {
      await expect(keysFor({ occurrenceId: 'a\u0000b' })).resolves.toEqual({
        'occurrenceId.notContains': 'validation.noNullCharacter',
      });
    });
  });

  it('publishes its limits', () => {
    const published = (field: string): Record<string, unknown> =>
      Reflect.getMetadata(DECORATORS.API_MODEL_PROPERTIES, ListChatMessagesQueryDto.prototype, field);

    expect(published('limit')).toMatchObject({ maximum: 100, default: 25 });
    expect(published('before')).toMatchObject({ minimum: 1, maximum: 2_147_483_647 });
    expect(published('after')).toMatchObject({ minimum: 0, maximum: 2_147_483_647 });
    expect(published('occurrenceId')).toMatchObject({ maxLength: MAX_CHAT_ID_LENGTH });

    for (const field of ['before', 'after', 'limit', 'occurrenceId']) {
      expect(published(field)['required']).toBe(false);
    }
  });
});
