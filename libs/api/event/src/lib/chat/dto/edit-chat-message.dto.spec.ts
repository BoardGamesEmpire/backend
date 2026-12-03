import { validationCatalogKeys } from '@bge/testing';
import { DECORATORS } from '@nestjs/swagger';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { EditChatMessageDto } from './edit-chat-message.dto';
import { SendChatMessageDto } from './send-chat-message.dto';

type PlainPayload = Record<string, unknown>;

/** Bound as the global pipe binds a body: implicit conversion on. */
const bind = (payload: PlainPayload): EditChatMessageDto =>
  plainToInstance(EditChatMessageDto, payload, { enableImplicitConversion: true });

/** Each failed constraint, with the catalog key its message names. An unknown field is refused, not dropped. */
const keysFor = async (payload: PlainPayload): Promise<Record<string, string>> =>
  validationCatalogKeys(await validate(bind(payload), { whitelist: true, forbidNonWhitelisted: true }));

describe('EditChatMessageDto (#1545)', () => {
  it('accepts a body, kept as sent', async () => {
    const payload = { body: '    indented\n\ntext  ' };

    await expect(keysFor(payload)).resolves.toEqual({});
    expect(bind(payload)).toEqual(payload);
  });

  // An edit changes the text alone: not what the message replies to, nor its
  // occurrence tag, nor the key it was sent with.
  it.each(['replyToId', 'occurrenceId', 'clientRequestId', 'authorId', 'editedAt'])(
    'refuses the field %s, which it does not name',
    async (field) => {
      const keys = await keysFor({ body: 'hello', [field]: 'x' });

      expect(Object.keys(keys)).toEqual([`${field}.whitelistValidation`]);
    },
  );

  // Implicit conversion would store the number 5 as the text '5'.
  it.each([[undefined], [null], [5], [['hello']]])('refuses the body %p', async (body) => {
    await expect(keysFor({ body })).resolves.toEqual({
      'body.isString': 'validation.isString',
      'body.maxLength': 'validation.maxLength',
      'body.notContains': 'validation.noNullCharacter',
    });
  });

  it('accepts 4,000 characters, and refuses 4,001', async () => {
    await expect(keysFor({ body: 'a'.repeat(4_000) })).resolves.toEqual({});
    await expect(keysFor({ body: 'a'.repeat(4_001) })).resolves.toEqual({ 'body.maxLength': 'validation.maxLength' });
  });

  it('accepts a blank body, for the service to refuse with its own code', async () => {
    await expect(keysFor({ body: '   ' })).resolves.toEqual({});
  });

  it('refuses a null character', async () => {
    await expect(keysFor({ body: 'a\u0000b' })).resolves.toEqual({ 'body.notContains': 'validation.noNullCharacter' });
  });

  it('says how to prefill a mention, after all a send says of the text', () => {
    const descriptionOf = (dto: object): unknown =>
      Reflect.getMetadata(DECORATORS.API_MODEL_PROPERTIES, dto, 'body').description;
    const sent = descriptionOf(SendChatMessageDto.prototype);

    expect(descriptionOf(EditChatMessageDto.prototype)).toBe(
      `${sent} A client prefilling a mention sends \`<@id|Name>\` using the names in \`mentions\`: the stored text ` +
        'holds only `<@id>`, and an edit that sends it back is saved with the text `@id` in its place if that user ' +
        'can no longer read the event chat.',
    );
  });
});
