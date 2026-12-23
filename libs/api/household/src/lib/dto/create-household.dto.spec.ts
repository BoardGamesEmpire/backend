import { Reach } from '@bge/database';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { MAX_CLIENT_REQUEST_ID_LENGTH } from '@bge/shared';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateHouseholdDto } from './create-household.dto';

type PlainPayload = Record<string, unknown>;

const VALID_PAYLOAD: PlainPayload = { name: 'Home' };

/** Mirrors the global I18nValidationPipe configuration (see apps/api main.ts). */
function instantiate(payload: PlainPayload): CreateHouseholdDto {
  return plainToInstance(CreateHouseholdDto, payload, { enableImplicitConversion: true });
}

async function propertiesWithErrors(payload: PlainPayload): Promise<string[]> {
  const errors = await validate(instantiate(payload), { whitelist: true, forbidNonWhitelisted: true });

  return errors.map((error) => error.property);
}

describe('CreateHouseholdDto', () => {
  it('accepts the minimal payload', async () => {
    await expect(propertiesWithErrors(VALID_PAYLOAD)).resolves.toEqual([]);
  });

  it('accepts a fully populated payload', async () => {
    const payload: PlainPayload = {
      ...VALID_PAYLOAD,
      reach: Reach.Friends,
      description: 'Board game night crew',
      image: 'https://example.test/avatar.png',
      language: 'pt-BR',
      clientRequestId: 'tz4a98xxat96iws9zmbrgj3a',
    };

    await expect(propertiesWithErrors(payload)).resolves.toEqual([]);
  });

  describe('name (#884)', () => {
    it.each([
      ['an empty string', ''],
      ['whitespace only', '   '],
    ])('rejects %s, so no household is stored without a name', async (_label, name) => {
      await expect(propertiesWithErrors({ ...VALID_PAYLOAD, name })).resolves.toEqual(['name']);
    });

    it('trims surrounding whitespace, so padding is never stored', () => {
      expect(instantiate({ ...VALID_PAYLOAD, name: '  Game Night  ' }).name).toBe('Game Night');
    });
  });

  it.each([Reach.Private, Reach.Friends])('accepts reach %s', async (reach) => {
    await expect(propertiesWithErrors({ ...VALID_PAYLOAD, reach })).resolves.toEqual([]);
  });

  // The rungs a household read rule serves, and no others. `Public` waits on
  // #231 (#495), and so do `FriendsOfFriends` (#496) and `ExtendedNetwork`
  // (#497). Null would reach a non-nullable column as a 500.
  it.each([['Public'], ['FriendsOfFriends'], ['ExtendedNetwork'], ['Household'], [null]])(
    'rejects reach %p',
    async (reach) => {
      await expect(propertiesWithErrors({ ...VALID_PAYLOAD, reach })).resolves.toEqual(['reach']);
    },
  );

  // Reading a tag takes time that grows with the square of its length, so a
  // body-sized one would hold up every other request for seconds (#725).
  it('rejects a language longer than a tag has to be, before anything reads it (#725)', async () => {
    const longest = 'en-u-'.padEnd(LANGUAGE_TAG_MAX_LENGTH, 'a');

    await expect(propertiesWithErrors({ ...VALID_PAYLOAD, language: longest })).resolves.toEqual([]);
    await expect(propertiesWithErrors({ ...VALID_PAYLOAD, language: `${longest}a` })).resolves.toEqual(['language']);
  });

  describe('clientRequestId (#210)', () => {
    it('is optional', async () => {
      const dto = instantiate(VALID_PAYLOAD);

      expect(dto.clientRequestId).toBeUndefined();
      await expect(propertiesWithErrors(VALID_PAYLOAD)).resolves.toEqual([]);
    });

    it('trims surrounding whitespace so padded retries resolve to one key', () => {
      const dto = instantiate({ ...VALID_PAYLOAD, clientRequestId: '  key-1  ' });

      expect(dto.clientRequestId).toBe('key-1');
    });

    it.each([
      ['an empty string', ''],
      ['whitespace only', '   '],
    ])('rejects %s rather than silently dropping the idempotency guarantee', async (_label, value) => {
      // A blank key must 400. Accepting it would leave the caller believing the
      // request was idempotent when the server had treated it as keyless.
      await expect(propertiesWithErrors({ ...VALID_PAYLOAD, clientRequestId: value })).resolves.toEqual([
        'clientRequestId',
      ]);
    });

    // Postgres refuses a null character in text, so the key answers 400 here
    // rather than 500 from the database (#1654).
    it('rejects a key containing a null character (#1654)', async () => {
      await expect(propertiesWithErrors({ ...VALID_PAYLOAD, clientRequestId: 'a\u0000b' })).resolves.toEqual([
        'clientRequestId',
      ]);
    });

    it('accepts a key at the length cap', async () => {
      const key = 'k'.repeat(MAX_CLIENT_REQUEST_ID_LENGTH);

      await expect(propertiesWithErrors({ ...VALID_PAYLOAD, clientRequestId: key })).resolves.toEqual([]);
    });

    it('rejects a key over the length cap', async () => {
      const key = 'k'.repeat(MAX_CLIENT_REQUEST_ID_LENGTH + 1);

      await expect(propertiesWithErrors({ ...VALID_PAYLOAD, clientRequestId: key })).resolves.toEqual([
        'clientRequestId',
      ]);
    });

    it('measures the cap after trimming', async () => {
      const key = ` ${'k'.repeat(MAX_CLIENT_REQUEST_ID_LENGTH)} `;

      await expect(propertiesWithErrors({ ...VALID_PAYLOAD, clientRequestId: key })).resolves.toEqual([]);
    });
  });
});
