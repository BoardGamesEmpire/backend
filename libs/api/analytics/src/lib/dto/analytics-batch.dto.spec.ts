import { validationCatalogKeys } from '@bge/testing';
import type { ValidationError } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import { AnalyticsBatchDto } from './analytics-batch.dto';

type PlainPayload = Record<string, unknown>;

/** The api's global pipe options, with the errors themselves thrown, so their catalog keys can be read. */
const pipe = new ValidationPipe({
  exceptionFactory: (errors) => errors,
  forbidNonWhitelisted: true,
  transform: true,
  transformOptions: { enableImplicitConversion: true },
  validationError: { target: false, value: false },
  whitelist: true,
});

const bind = (payload: unknown): Promise<AnalyticsBatchDto> =>
  pipe.transform(payload, { metatype: AnalyticsBatchDto, type: 'body' });

/** Each failed constraint, with the catalog key its message names; `{}` when the body is taken. */
const keysFor = (payload: unknown): Promise<Record<string, string>> =>
  bind(payload).then(
    () => ({}),
    (errors: ValidationError[]) => validationCatalogKeys(errors),
  );

const event = (overrides: PlainPayload = {}): PlainPayload => ({
  id: 'event-0123456789',
  name: 'collection.game_added',
  occurredAt: '2026-01-01T10:00:00Z',
  properties: {},
  ...overrides,
});

const body = (overrides: PlainPayload = {}): PlainPayload => ({
  deviceId: 'device-0123456789',
  events: [event()],
  recipients: ['0123456789abcdef0123456789abcdef'],
  schemaVersion: 1,
  ...overrides,
});

const withProperty = (value: unknown): PlainPayload => body({ events: [event({ properties: { kind: value } })] });

/** The paths that failed, without the constraint. */
const refusedAt = async (payload: unknown): Promise<string[]> => [
  ...new Set(Object.keys(await keysFor(payload)).map((key) => key.slice(0, key.lastIndexOf('.')))),
];

describe('AnalyticsBatchDto (#49)', () => {
  it('takes a batch', async () => {
    await expect(keysFor(body())).resolves.toEqual({});
  });

  it('keeps each property as it was sent', async () => {
    const properties = {
      count: 5,
      half: -0.5,
      shared: true,
      gameId: 'clh2k3j4l5m6n7o8p9q0r1s2',
      gameKind: 'StrategyNight',
      typedNumber: 'N5',
    };

    const dto = await bind(body({ events: [event({ properties })] }));

    expect(dto.events[0].properties).toEqual(properties);
    expect(dto.events[0].properties['count']).toBe(5);
    expect(dto.events[0].properties['shared']).toBe(true);
  });

  it.each([
    ['unknown', 'unknown'],
    ['Unknown', 'Unknown'],
    ['UNKNOWN', 'UNKNOWN'],
    ['free text', 'played with Sam'],
    ['a nested object', { name: 'Sam' }],
    ['an array', ['Strategy']],
    ['null', null],
    ['a number that is not finite', Number.POSITIVE_INFINITY],
    ['an email address', 'sam@example.test'],
    ['an id that is too short', 'abc123'],
    ['a token that is too long', `A${'a'.repeat(64)}`],
  ])('refuses %s as a property value', async (_case, value) => {
    await expect(keysFor(withProperty(value))).resolves.toEqual({
      'events.0.properties.isAnalyticsProperties': 'validation.isAnalyticsProperties',
    });
  });

  // Converted rather than read as sent, an entry named after an Object method
  // is dropped before any check, so free text under it would pass unseen.
  it('checks a property named after an Object method like any other', async () => {
    await expect(refusedAt(body({ events: [event({ properties: { valueOf: 'played with Sam' } })] }))).resolves.toEqual(
      ['events.0.properties'],
    );

    const dto = await bind(body({ events: [event({ properties: { valueOf: 1 } })] }));

    expect(dto.events[0].properties).toEqual({ valueOf: 1 });
  });

  it.each([
    ['a list', ['Strategy']],
    ['a string', 'Strategy'],
    ['null', null],
    ['a missing value', undefined],
    ['a name that starts with a capital', { Kind: 'Strategy' }],
    ['a name with a space', { 'game kind': 'Strategy' }],
    ['a name that is too long', { [`a${'a'.repeat(64)}`]: 1 }],
    ['21 entries', Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`p${index}`, index]))],
  ])('refuses %s for the properties', async (_case, properties) => {
    await expect(refusedAt(body({ events: [event({ properties })] }))).resolves.toEqual(['events.0.properties']);
  });

  it.each([
    ['schemaVersion', 0],
    ['schemaVersion', 1.5],
    ['schemaVersion', '1'],
    ['deviceId', 42],
    ['deviceId', 'short'],
    ['deviceId', `d${'a'.repeat(128)}`],
    ['deviceId', 'sam@example.test.a'],
    ['recipients', []],
    ['recipients', 'one'],
    ['recipients', [5]],
    ['recipients', ['']],
    ['recipients', ['a'.repeat(65)]],
    ['recipients', ['one', 'one']],
    ['recipients', Array.from({ length: 21 }, (_, index) => `recipient-${index}`)],
    ['events', []],
    ['events', Array.from({ length: 101 }, () => event())],
  ])('refuses the %s %j', async (field, value) => {
    await expect(refusedAt(body({ [field]: value }))).resolves.toEqual([field]);
  });

  // Every check on a list runs, whatever the size check says, so a full body
  // of entries would hold the server up while each was looked at.
  it('looks no further into a list that is too long than it takes to refuse it', async () => {
    const recipients = Array.from({ length: 21 }, (_, index) => `recipient-${index}`);
    const events = Array.from({ length: 101 }, () => event());

    await expect(
      keysFor(body({ events: [...events, 'x', { id: 1 }], recipients: [...recipients, 'recipient-0', 5] })),
    ).resolves.toEqual({
      'events.arrayMaxSize': 'validation.arrayMaxSize',
      'recipients.arrayMaxSize': 'validation.arrayMaxSize',
    });
  });

  it.each([
    ['an object', event()],
    ['a list in a list', [[event()]]],
    ['a number', [5]],
    ['a string', ['x']],
    ['null', [null]],
  ])('refuses events sent as %s', async (_case, events) => {
    const paths = await refusedAt(body({ events }));

    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((path) => path === 'events' || path.startsWith('events.'))).toBe(true);
  });

  it.each([
    ['id', 'short'],
    ['id', 'a'.repeat(65)],
    ['id', 'event 0123456789'],
    ['id', 1234567890123456],
    ['name', 'game_added'],
    ['name', 'Collection.game_added'],
    ['name', 'collection.Game'],
    ['name', 'collection..added'],
    ['name', `a.${'a'.repeat(63)}`],
    ['occurredAt', '2026-01-01'],
    ['occurredAt', '2026-01-01T10:00:00'],
    ['occurredAt', '2026-02-31T10:00:00Z'],
    ['occurredAt', '2026-W01-1T10:00Z'],
    ['occurredAt', 1767261600000],
  ])("refuses an event's %s of %j", async (field, value) => {
    await expect(refusedAt(body({ events: [event({ [field]: value })] }))).resolves.toEqual([`events.0.${field}`]);
  });

  it.each(['schemaVersion', 'recipients', 'deviceId', 'events'])('refuses a batch without %s', async (field) => {
    await expect(refusedAt(body({ [field]: undefined }))).resolves.toEqual([field]);
  });

  it.each([
    ['the batch', body({ userId: 'user-1' }), 'userId.whitelistValidation'],
    ['an event', body({ events: [event({ userId: 'user-1' })] }), 'events.0.userId.whitelistValidation'],
  ])('refuses an unknown field on %s', async (_case, payload, key) => {
    expect(Object.keys(await keysFor(payload))).toEqual([key]);
  });

  it('names a catalog message for every constraint it can fail', async () => {
    const keys = Object.values(
      await keysFor({ deviceId: 1, events: [{ id: 1, name: 1, occurredAt: 1, properties: 1 }], recipients: [1, 1] }),
    );

    expect(keys.filter((key) => !key.startsWith('validation.'))).toEqual([]);
  });
});
