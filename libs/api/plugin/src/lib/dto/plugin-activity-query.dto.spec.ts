import { PluginActivityCounter } from '@bge/database';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PluginActivityQueryDto, pluginActivityQueryOf } from './plugin-activity-query.dto';

describe('PluginActivityQueryDto (#67)', () => {
  // Mirrors the global pipe (apps/api/src/main.ts).
  const toDto = (plain: Record<string, unknown>): PluginActivityQueryDto =>
    plainToInstance(PluginActivityQueryDto, plain, { enableImplicitConversion: true });

  const failedProperties = async (plain: Record<string, unknown>): Promise<string[]> =>
    (await validate(toDto(plain))).map((error) => error.property);

  it('accepts an empty query: the reader fills in the last 24 hours and every counter', async () => {
    await expect(failedProperties({})).resolves.toEqual([]);
  });

  it.each(['2026-11-30T12:00:00Z', '2026-11-30T12:00:00.000+01:00', '2026-11-30T12:00-05:00', '2026-11-30'])(
    'accepts the ISO 8601 instant %p',
    async (value) => {
      await expect(failedProperties({ from: value, to: value })).resolves.toEqual([]);
    },
  );

  // Each of these passes a loose ISO 8601 check, or looks like a date, but
  // reads as no one instant: the read would compare against NaN and query
  // with an invalid date, or, for a time with no zone, read it in the
  // server's own time zone while buckets are UTC-aligned. The validator takes
  // any whitespace between the date and the time, so a zoneless time after a
  // space, tab, line break or no-break space is refused as well.
  it.each([
    'yesterday',
    '2026-02-30T00:00:00Z',
    '2026-W48',
    '2026-334',
    '',
    '2026-11-30T10:00',
    '2026-11-30T10:00:00.000',
    '2026-11-30 10:00',
    '2026-11-30\t10:00',
    '2026-11-30\n10:00:00',
    '2026-11-30\u00a010:00',
  ])('refuses %p as a range end, with the instant message', async (value) => {
    const errors = await validate(toDto({ from: value, to: value }));

    expect(errors.map((error) => error.property)).toEqual(['from', 'to']);
    expect(Object.values(errors[0]?.constraints ?? {})).toEqual([expect.stringContaining('validation.isInstant')]);
  });

  it.each(Object.values(PluginActivityCounter))('accepts the counter %p', async (counter) => {
    await expect(failedProperties({ counter })).resolves.toEqual([]);
  });

  it('refuses a counter the server does not keep', async () => {
    await expect(failedProperties({ counter: 'Bytes' })).resolves.toEqual(['counter']);
  });
});

/**
 * What every activity route hands the reader (#67). The routes' own specs
 * check only that they pass this on, so the mapping is pinned once, here,
 * on a query built as the global pipe builds it.
 */
describe('pluginActivityQueryOf (#67)', () => {
  // Mirrors the global pipe (apps/api/src/main.ts).
  const mapped = (plain: Record<string, unknown>) =>
    pluginActivityQueryOf(plainToInstance(PluginActivityQueryDto, plain, { enableImplicitConversion: true }));

  it('leaves out each end and the counter the query leaves out, so the reader fills in its defaults', () => {
    expect(mapped({})).toEqual({ from: undefined, to: undefined, counter: undefined });
  });

  it.each([
    ['a time in UTC', '2026-11-30T00:00:00Z', '2026-11-30T00:00:00.000Z'],
    ['a time with an offset, as the instant it names', '2026-11-30T06:00:00.000+01:00', '2026-11-30T05:00:00.000Z'],
    ['a time to the minute, with a negative offset', '2026-11-30T12:00-05:00', '2026-11-30T17:00:00.000Z'],
    ['a date alone, as UTC midnight', '2026-11-30', '2026-11-30T00:00:00.000Z'],
  ])('reads %s as a date at each end', (_case, value, instant) => {
    const query = mapped({ from: value, to: value });

    expect(query.from).toBeInstanceOf(Date);
    expect(query.from?.toISOString()).toBe(instant);
    expect(query.to).toBeInstanceOf(Date);
    expect(query.to?.toISOString()).toBe(instant);
  });

  it('maps each end on its own, leaving the other to its default', () => {
    expect(mapped({ from: '2026-11-30T00:00:00Z' })).toEqual({
      from: new Date('2026-11-30T00:00:00Z'),
      to: undefined,
      counter: undefined,
    });
    expect(mapped({ to: '2026-12-01T00:00:00Z' })).toEqual({
      from: undefined,
      to: new Date('2026-12-01T00:00:00Z'),
      counter: undefined,
    });
  });

  it.each(Object.values(PluginActivityCounter))('passes the counter %p as given', (counter) => {
    expect(mapped({ counter })).toEqual({ from: undefined, to: undefined, counter });
  });
});
