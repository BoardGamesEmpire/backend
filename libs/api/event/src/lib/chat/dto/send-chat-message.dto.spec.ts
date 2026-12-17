import { validationCatalogKeys } from '@bge/testing';
import { DECORATORS } from '@nestjs/swagger';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  MAX_CHAT_ID_LENGTH,
  MAX_CHAT_MENTIONS,
  MAX_CHAT_MESSAGE_LENGTH,
  SendChatMessageDto,
} from './send-chat-message.dto';

type PlainPayload = Record<string, unknown>;

/** Bound as the global pipe binds a body: implicit conversion on. */
const bind = (payload: PlainPayload): SendChatMessageDto =>
  plainToInstance(SendChatMessageDto, payload, { enableImplicitConversion: true });

/**
 * Each failed constraint, with the catalog key its message names. Validated as
 * the global pipe validates a body: an unknown field is refused, not dropped.
 * A constraint whose message has no translation shows its English default
 * here, and fails the comparison.
 */
const keysFor = async (payload: PlainPayload): Promise<Record<string, string>> =>
  validationCatalogKeys(await validate(bind(payload), { whitelist: true, forbidNonWhitelisted: true }));

/** The DTO a payload becomes, once it is seen to be refused nothing. */
async function accepted(payload: PlainPayload): Promise<SendChatMessageDto> {
  await expect(keysFor(payload)).resolves.toEqual({});

  return bind(payload);
}

/** What a non-string is refused with, on a field that takes a limited string with no null character. */
const notAString = (field: string) => ({
  [`${field}.isString`]: 'validation.isString',
  [`${field}.maxLength`]: 'validation.maxLength',
  [`${field}.notContains`]: 'validation.noNullCharacter',
});

/** One emoji outside the basic plane: two UTF-16 units, and one character as the limit counts. */
const EMOJI = '\u{1F3B2}';

describe('SendChatMessageDto (#1545)', () => {
  // The limits are written out here rather than read from the constants, so
  // changing one fails.
  it('holds the limits of a message', () => {
    expect(MAX_CHAT_MESSAGE_LENGTH).toBe(4_000);
    expect(MAX_CHAT_MENTIONS).toBe(20);
    expect(MAX_CHAT_ID_LENGTH).toBe(128);
  });

  it('accepts a body alone', async () => {
    await expect(accepted({ body: 'hello' })).resolves.toEqual({ body: 'hello' });
  });

  it('accepts a body, a key, a reply and an occurrence', async () => {
    const payload = { body: 'hello', clientRequestId: 'key-1', replyToId: 'message-0', occurrenceId: 'occurrence-1' };

    await expect(accepted(payload)).resolves.toEqual(payload);
  });

  // The author is the caller and the sequence is the server's.
  it.each(['authorId', 'sequence', 'eventId', 'mentions'])(
    'refuses the field %s, which it does not name',
    async (field) => {
      const keys = await keysFor({ body: 'hello', [field]: 'x' });

      expect(Object.keys(keys)).toEqual([`${field}.whitelistValidation`]);
    },
  );

  describe('body', () => {
    it.each([[undefined], [null]])('is required: refuses %p', async (body) => {
      await expect(keysFor({ body })).resolves.toEqual(notAString('body'));
    });

    // Implicit conversion would store the number 5 as the text '5', and an
    // object as '[object Object]'. Read as sent, each is refused.
    it.each([[5], [true], [{ text: 'hello' }], [['hello']]])('refuses the non-string %p', async (body) => {
      await expect(keysFor({ body })).resolves.toEqual(notAString('body'));
    });

    it('accepts 4,000 characters, and refuses 4,001', async () => {
      await expect(keysFor({ body: 'a'.repeat(4_000) })).resolves.toEqual({});
      await expect(keysFor({ body: 'a'.repeat(4_001) })).resolves.toEqual({ 'body.maxLength': 'validation.maxLength' });
    });

    // The limit counts Unicode code points, not UTF-16 units: 4,000 emoji of
    // one code point each are 8,000 units long.
    it('counts a code point as one character: accepts 4,000 emoji of one each, and refuses 4,001', async () => {
      expect(EMOJI.repeat(4_000)).toHaveLength(8_000);

      await expect(keysFor({ body: EMOJI.repeat(4_000) })).resolves.toEqual({});
      await expect(keysFor({ body: EMOJI.repeat(4_001) })).resolves.toEqual({
        'body.maxLength': 'validation.maxLength',
      });
    });

    // A message with nothing to show is refused by the service, with its own
    // code, EVENT_CHAT_MESSAGE_EMPTY, whether it is blank or reduced to
    // nothing. So a blank body passes here, as it was sent.
    it.each([[''], ['   '], ['\n\t']])('accepts the blank body %j, for the service to refuse', async (body) => {
      await expect(accepted({ body })).resolves.toEqual({ body });
    });

    // Markdown reads the spaces a line starts with, so the text isn't trimmed.
    it('keeps the text as sent, untrimmed', async () => {
      const body = '    indented\n\ntext  ';

      await expect(accepted({ body })).resolves.toEqual({ body });
    });

    // Postgres refuses the character in text, which would answer 500.
    it('refuses a null character', async () => {
      await expect(keysFor({ body: 'a\u0000b' })).resolves.toEqual({
        'body.notContains': 'validation.noNullCharacter',
      });
    });

    it('publishes its limit', () => {
      const published: Record<string, unknown> = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        SendChatMessageDto.prototype,
        'body',
      );

      expect(published).toMatchObject({ maxLength: 4_000 });
      expect(published['required']).not.toBe(false);
    });
  });

  describe.each(['replyToId', 'occurrenceId'])('%s', (field) => {
    const send = (value: unknown): PlainPayload => ({ body: 'hello', [field]: value });

    it.each([[undefined], [null]])('is optional: accepts %p', async (value) => {
      await expect(keysFor(send(value))).resolves.toEqual({});
    });

    // Read as sent: converted to a string, the 5 would arrive as '5' and pass.
    it.each([[5], [true], [{ id: 'x' }], [['x']]])('refuses the non-string %p', async (value) => {
      await expect(keysFor(send(value))).resolves.toEqual(notAString(field));
    });

    it('refuses an empty id, rather than reading it as none', async () => {
      await expect(keysFor(send(''))).resolves.toEqual({ [`${field}.isNotEmpty`]: 'validation.isNotEmpty' });
    });

    it('accepts an id of 128 characters, and refuses one of 129', async () => {
      await expect(keysFor(send('a'.repeat(128)))).resolves.toEqual({});
      await expect(keysFor(send('a'.repeat(129)))).resolves.toEqual({ [`${field}.maxLength`]: 'validation.maxLength' });
    });

    it('refuses a null character', async () => {
      await expect(keysFor(send('a\u0000b'))).resolves.toEqual({
        [`${field}.notContains`]: 'validation.noNullCharacter',
      });
    });

    it('publishes its limit, and that it may be null', () => {
      const published: Record<string, unknown> = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        SendChatMessageDto.prototype,
        field,
      );

      expect(published).toMatchObject({ required: false, nullable: true, minLength: 1, maxLength: 128 });
    });
  });

  describe('clientRequestId', () => {
    const send = (clientRequestId: unknown): PlainPayload => ({ body: 'hello', clientRequestId });

    it.each([[undefined], [null]])('is optional: accepts %p', async (clientRequestId) => {
      await expect(keysFor(send(clientRequestId))).resolves.toEqual({});
    });

    it('trims a padded key, so a retry that differs only in padding finds the same message (#252)', async () => {
      await expect(accepted(send('  key-1 '))).resolves.toEqual({ body: 'hello', clientRequestId: 'key-1' });
    });

    it.each([[''], ['   ']])('refuses the blank key %j', async (clientRequestId) => {
      await expect(keysFor(send(clientRequestId))).resolves.toEqual({
        'clientRequestId.minLength': 'validation.minLength',
      });
    });

    it('refuses a key longer than 128 characters', async () => {
      await expect(keysFor(send('k'.repeat(129)))).resolves.toEqual({
        'clientRequestId.maxLength': 'validation.maxLength',
      });
    });

    it.each([[5], [{ key: 'k' }]])('refuses the non-string %p', async (clientRequestId) => {
      await expect(keysFor(send(clientRequestId))).resolves.toMatchObject({
        'clientRequestId.isString': 'validation.isString',
        'clientRequestId.notContains': 'validation.noNullCharacter',
      });
    });

    // ClientRequestIdProperty refuses it for every keyed create, so the send
    // stacks no check of its own (#1654).
    it('refuses a null character', async () => {
      await expect(keysFor(send('a\u0000b'))).resolves.toEqual({
        'clientRequestId.notContains': 'validation.noNullCharacter',
      });
    });

    // The key is found within one author's messages in one event chat, and a
    // repeat needs only to read the chat (#1545).
    it('says what the key is scoped to, and what a repeat needs', () => {
      const published: Record<string, unknown> = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        SendChatMessageDto.prototype,
        'clientRequestId',
      );

      expect(published['description']).toEqual(expect.stringContaining('ORIGINAL chat message'));
      expect(published['description']).toEqual(expect.stringContaining('scoped per author and event chat'));
      expect(published['description']).toEqual(expect.stringContaining('read the event chat'));
      expect(published['description']).not.toEqual(expect.stringContaining('by a ban for instance'));
    });
  });
});
