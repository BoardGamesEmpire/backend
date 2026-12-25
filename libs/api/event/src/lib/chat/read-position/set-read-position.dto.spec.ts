import { validationCatalogKeys } from '@bge/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MAX_CHAT_CURSOR } from '../dto/list-chat-messages.query.dto';
import { SetReadPositionDto } from './set-read-position.dto';

type PlainPayload = Record<string, unknown>;

/** Bound as the global pipe binds a body: implicit conversion on. */
const bind = (payload: PlainPayload): SetReadPositionDto =>
  plainToInstance(SetReadPositionDto, payload, { enableImplicitConversion: true });

/** Each failed constraint, with the catalog key its message names, validated as the global pipe validates a body. */
const keysFor = async (payload: PlainPayload): Promise<Record<string, string>> =>
  validationCatalogKeys(await validate(bind(payload), { whitelist: true, forbidNonWhitelisted: true }));

/** What a value that is no number at all is refused with. */
const NOT_A_NUMBER = {
  'sequence.isInt': 'validation.isInt',
  'sequence.min': 'validation.min',
  'sequence.max': 'validation.max',
};

describe('SetReadPositionDto (#1550)', () => {
  it.each([0, 7, MAX_CHAT_CURSOR])('accepts %p', async (sequence) => {
    await expect(keysFor({ sequence })).resolves.toEqual({});
    expect(bind({ sequence }).sequence).toBe(sequence);
  });

  // Implicit conversion would read '5' as 5, '' and false as 0, and true as 1,
  // and accept each. Read as sent, none is a number.
  it.each([['5'], [''], [null], [true], [false], [[5]], [undefined]])('refuses %p', async (sequence) => {
    await expect(keysFor({ sequence })).resolves.toEqual(NOT_A_NUMBER);
  });

  it('refuses a body with no sequence', async () => {
    await expect(keysFor({})).resolves.toEqual(NOT_A_NUMBER);
  });

  it.each([
    [1.5, { 'sequence.isInt': 'validation.isInt' }],
    [-1, { 'sequence.min': 'validation.min' }],
    [MAX_CHAT_CURSOR + 1, { 'sequence.max': 'validation.max' }],
  ])('refuses %p', async (sequence, keys) => {
    await expect(keysFor({ sequence })).resolves.toEqual(keys);
  });

  it('refuses a field it does not name', async () => {
    const keys = await keysFor({ sequence: 1, attendeeId: 'attendee-2' });

    expect(Object.keys(keys)).toEqual(['attendeeId.whitelistValidation']);
  });
});
