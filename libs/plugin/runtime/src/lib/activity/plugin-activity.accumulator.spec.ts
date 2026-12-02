import { PluginActivityCounter, PluginActivityResolution, PluginGrantScope } from '@bge/database';
import type { PluginActivityKey } from './plugin-activity.accumulator';
import { PluginActivityAccumulator } from './plugin-activity.accumulator';

const key: PluginActivityKey = {
  pluginId: 'plugin-1',
  installedAt: new Date('2026-01-01T00:00:00.000Z'),
  scopeType: PluginGrantScope.Server,
  scopeId: '',
  counter: PluginActivityCounter.OutboundCall,
  label: 'api.example.com',
};

const at = new Date('2026-12-01T13:47:22.512Z');

describe('PluginActivityAccumulator (#67)', () => {
  let accumulator: PluginActivityAccumulator;

  beforeEach(() => {
    accumulator = new PluginActivityAccumulator();
  });

  it('drains one delta per resolution for a key and minute', () => {
    accumulator.add(key, false, undefined, at);
    accumulator.add(key, false, undefined, new Date(at.getTime() + 5000));

    const deltas = accumulator.drain();

    expect(deltas).toHaveLength(3);
    expect(deltas.map((delta) => delta.count)).toEqual([2n, 2n, 2n]);
    expect(new Set(deltas.map((delta) => delta.resolution))).toEqual(new Set(Object.values(PluginActivityResolution)));
  });

  it('counts failures and sums durations', () => {
    accumulator.add(key, true, 10, at);
    accumulator.add(key, false, 15, at);

    const [delta] = accumulator.drain();

    expect(delta).toMatchObject({ count: 2n, errors: 1n, durationMsSum: 25n });
  });

  // A reinstall's counts are written only while it is the plugin's install,
  // so they never merge with an earlier install's (#67).
  it('keeps the counts of two installs of one plugin apart', () => {
    const reinstalled = { ...key, installedAt: new Date('2026-06-01T00:00:00.000Z') };

    accumulator.add(key, false, undefined, at);
    accumulator.add(reinstalled, false, undefined, at);

    const days = accumulator.drain().filter((delta) => delta.resolution === PluginActivityResolution.Day);

    expect(days.map((delta) => [delta.installedAt, delta.count])).toEqual([
      [key.installedAt, 1n],
      [reinstalled.installedAt, 1n],
    ]);
  });

  it('empties the accumulator on drain', () => {
    accumulator.add(key, false, undefined, at);
    expect(accumulator.size).toBe(3);

    accumulator.drain();

    expect(accumulator.size).toBe(0);
    expect(accumulator.drain()).toEqual([]);
  });

  it('keeps minutes of one hour apart but shares the hour and day', () => {
    accumulator.add(key, false, undefined, at);
    accumulator.add(key, false, undefined, new Date(at.getTime() + 60_000));

    const deltas = accumulator.drain();
    const by = (resolution: PluginActivityResolution) => deltas.filter((delta) => delta.resolution === resolution);

    expect(by(PluginActivityResolution.Minute)).toHaveLength(2);
    expect(by(PluginActivityResolution.Hour)).toHaveLength(1);
    expect(by(PluginActivityResolution.Day)).toHaveLength(1);
    expect(by(PluginActivityResolution.Hour)[0].count).toBe(2n);
    expect(by(PluginActivityResolution.Day)[0].count).toBe(2n);
  });

  it('returns identical deltas after drain, restore, drain', () => {
    accumulator.add(key, true, 10, at);
    accumulator.add(key, false, 5, new Date(at.getTime() + 60_000));
    const first = accumulator.drain();

    accumulator.restore(first);
    const second = accumulator.drain();

    const sort = (deltas: typeof first) =>
      [...deltas].sort((a, b) =>
        `${a.resolution}${a.bucketStart.toISOString()}`.localeCompare(`${b.resolution}${b.bucketStart.toISOString()}`),
      );
    expect(sort(second)).toEqual(sort(first));
  });

  it('adds restored deltas to newer counts instead of overwriting them', () => {
    accumulator.add(key, false, 4, at);
    const drained = accumulator.drain();

    accumulator.add(key, true, 6, at);
    accumulator.restore(drained);

    const deltas = accumulator.drain();

    expect(deltas).toHaveLength(3);
    for (const delta of deltas) {
      expect(delta).toMatchObject({ count: 2n, errors: 1n, durationMsSum: 10n });
    }
  });

  it('keeps different keys apart', () => {
    accumulator.add(key, false, undefined, at);
    accumulator.add({ ...key, label: 'other.example.com' }, false, undefined, at);

    expect(accumulator.size).toBe(6);
  });

  it('keeps keys apart that differ only in scopeId or counter', () => {
    accumulator.add({ ...key, scopeId: 'household-1' }, false, undefined, at);
    accumulator.add({ ...key, counter: PluginActivityCounter.Emit }, false, undefined, at);
    accumulator.add(key, false, undefined, at);

    expect(accumulator.size).toBe(9);
  });

  it('does not collide labels containing quotes and commas', () => {
    accumulator.add({ ...key, label: 'a","b' }, false, undefined, at);
    accumulator.add({ ...key, label: 'a' }, false, undefined, at);

    expect(accumulator.size).toBe(6);
  });

  it.each([
    ['NaN', Number.NaN, 0n],
    ['Infinity', Number.POSITIVE_INFINITY, 0n],
    ['-Infinity', Number.NEGATIVE_INFINITY, 0n],
    ['a negative value', -5, 0n],
    ['a fraction', 2.6, 3n],
  ])('adds %s without throwing', (_name, durationMs, expected) => {
    accumulator.add(key, false, durationMs, at);

    const [delta] = accumulator.drain();

    expect(delta).toMatchObject({ count: 1n, durationMsSum: expected });
  });
});
