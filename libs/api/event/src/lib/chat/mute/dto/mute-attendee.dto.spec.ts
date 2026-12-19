import { validationCatalogKeys } from '@bge/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MuteAttendeeDto } from './mute-attendee.dto';

type PlainPayload = Record<string, unknown>;

/** Bound as the global pipe binds a body: implicit conversion on. */
const bind = (payload: PlainPayload): MuteAttendeeDto =>
  plainToInstance(MuteAttendeeDto, payload, { enableImplicitConversion: true });

/** Each failed constraint, with the catalog key its message names. An unknown field is refused, not dropped. */
const keysFor = async (payload: PlainPayload): Promise<Record<string, string>> =>
  validationCatalogKeys(await validate(bind(payload), { whitelist: true, forbidNonWhitelisted: true }));

describe('MuteAttendeeDto (#1552)', () => {
  // Left out or null, the host mute holds until it is lifted.
  it.each([[{}], [{ until: null }], [{ until: undefined }]])('accepts %p, a host mute with no end', async (payload) => {
    await expect(keysFor(payload)).resolves.toEqual({});
  });

  it.each(['2026-12-18T12:00:00Z', '2026-12-18T12:00:00.250+02:00', '2026-12-18T12:00:00-05:00'])(
    'accepts the end %s, kept as sent',
    async (until) => {
      await expect(keysFor({ until })).resolves.toEqual({});
      expect(bind({ until }).until).toBe(until);
    },
  );

  // A time with no offset would be read in the server's own zone.
  it.each([
    ['2026-12-18'],
    ['2026-12-18T12:00:00'],
    ['tomorrow'],
    ['2026-02-31T12:00:00Z'],
    [''],
    [5],
    [true],
    [['x']],
  ])('refuses the end %p', async (until) => {
    const keys = await keysFor({ until });

    expect(Object.keys(keys).length).toBeGreaterThan(0);
    expect(Object.keys(keys).every((key) => key.startsWith('until.'))).toBe(true);
  });

  // A valid ISO 8601 time with no offset, or one `Date` can't read, isn't "not a valid ISO 8601 string": the
  // message names the form that is read. Each of the unreadable ones became an invalid date, which reached
  // the write and answered 500 (#1552).
  it.each([
    '2026-12-18T12:00:00',
    '2026-12-18T12:00:00.250',
    '2026-12-18T12:00:00+01',
    '2026-12-18T12:00:00-0500',
    '2026-12-18T12:00:00z',
    '2026-W51-1T12:00Z',
    '2026-352T12:00Z',
    '2026-12-18T12Z',
    '2026-12-18T12:00:00,5Z',
    '20261218T120000Z',
  ])('names the form that is read, not a bad format, for the end %s', async (until) => {
    await expect(keysFor({ until })).resolves.toEqual({
      'until.isInstantWithOffset': 'validation.isISO8601WithOffset',
    });
  });

  it.each(['tomorrow', '2026-02-31T12:00:00Z'])('names a bad format for the end %s', async (until) => {
    const keys = await keysFor({ until });

    expect(keys['until.isIso8601']).toBe('validation.isISO8601');
  });

  it.each(['attendeeId', 'hostMutedAt', 'hostMutedUntil', 'userId'])(
    'refuses the field %s, which it does not name',
    async (field) => {
      const keys = await keysFor({ [field]: 'x' });

      expect(Object.keys(keys)).toEqual([`${field}.whitelistValidation`]);
    },
  );
});
