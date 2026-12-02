import type { Actor, AuditContextService, SystemActorScope } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import { PluginActivityCounter, PluginActivityResolution, PluginGrantScope } from '@bge/database';
import { checkViolation, connectionTerminated, deadlock } from '@bge/database/testing';
import { BGE_OTEL_ATTRIBUTES } from '@bge/otel';
import { Logger } from '@nestjs/common';
import type { Meter } from '@opentelemetry/api';
import { metrics } from '@opentelemetry/api';
import type { PluginActivityBucketDelta } from './plugin-activity.accumulator';
import { PluginActivityRecorder } from './plugin-activity.recorder';
import type { PluginActivityStore } from './plugin-activity.store';
import type { PluginActivitySample } from './plugin-activity.types';

const DAY_MS = 24 * 60 * 60 * 1000;

/** When plugin p1 was installed: which install its samples come from. */
const INSTALLED_AT = new Date('2026-01-01T00:00:00.000Z');

/** A sample of any counter but Refusal, whose label is free text rather than a fixed reason. */
type CountedSample = Exclude<PluginActivitySample, { readonly counter: typeof PluginActivityCounter.Refusal }>;

/** One outbound call by plugin p1, with whatever the test overrides. */
const sample = (overrides: Partial<CountedSample> = {}): CountedSample => ({
  pluginId: 'p1',
  installedAt: INSTALLED_AT,
  slug: 'weather',
  counter: PluginActivityCounter.OutboundCall,
  label: 'api.example.com',
  failed: false,
  ...overrides,
});

const pluginActor = (pluginId: string, unit: Extract<Actor, { kind: 'plugin' }>['unit']): Actor => ({
  kind: 'plugin',
  pluginId,
  unit,
  trigger: { kind: 'system', reason: 'test' },
});

/** A promise the test settles by hand. */
const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });

  return { promise, resolve };
};

describe('PluginActivityRecorder (#67)', () => {
  let actor: Actor | null;
  let audit: { getActor: jest.Mock<Actor | null, []> };
  let systemActorScope: { run: jest.Mock };
  let store: { add: jest.Mock<Promise<void>, [readonly PluginActivityBucketDelta[]]> };
  let counterAdd: jest.Mock;
  let histogramRecord: jest.Mock;
  let errorLog: jest.SpyInstance;
  let infoLog: jest.SpyInstance;
  let warnLog: jest.SpyInstance;
  let recorder: PluginActivityRecorder;

  beforeEach(() => {
    actor = null;
    audit = { getActor: jest.fn(() => actor) };
    systemActorScope = { run: jest.fn((_reason: string, fn: () => unknown) => fn()) };
    store = { add: jest.fn<Promise<void>, [readonly PluginActivityBucketDelta[]]>(async () => undefined) };
    counterAdd = jest.fn();
    histogramRecord = jest.fn();

    jest.spyOn(metrics, 'getMeter').mockReturnValue({
      createCounter: () => ({ add: counterAdd }),
      createHistogram: () => ({ record: histogramRecord }),
    } as unknown as Meter);

    errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    infoLog = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    warnLog = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    recorder = new PluginActivityRecorder(
      store as unknown as PluginActivityStore,
      audit as unknown as AuditContextService,
      systemActorScope as unknown as SystemActorScope,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** The deltas of the `call`th write. */
  const written = (call = 0): readonly PluginActivityBucketDelta[] => store.add.mock.calls[call]?.[0] ?? [];

  /** Total count per resolution across one write, so a minute boundary crossed mid-test doesn't matter. */
  const countsByResolution = (deltas: readonly PluginActivityBucketDelta[]): Record<string, bigint> =>
    deltas.reduce<Record<string, bigint>>(
      (totals, delta) => ({ ...totals, [delta.resolution]: (totals[delta.resolution] ?? 0n) + delta.count }),
      {},
    );

  it.each([
    ['Household', { scopeType: 'Household', householdId: 'h1' }, 'h1'],
    ['User', { scopeType: 'User', userId: 'u1' }, 'u1'],
  ] as const)("counts against the plugin actor's %s unit (#67)", async (scopeType, unit, scopeId) => {
    actor = pluginActor('p1', unit);

    recorder.record(sample());
    await recorder.flush();

    expect(store.add).toHaveBeenCalledTimes(1);
    expect(written()).toHaveLength(3);
    expect(written()).toEqual(
      expect.arrayContaining(
        Object.values(PluginActivityResolution).map((resolution) =>
          expect.objectContaining({
            pluginId: 'p1',
            installedAt: INSTALLED_AT,
            scopeType,
            scopeId,
            counter: PluginActivityCounter.OutboundCall,
            label: 'api.example.com',
            resolution,
            count: 1n,
            errors: 0n,
          }),
        ),
      ),
    );
  });

  it.each([
    ['no actor', null],
    ['a user actor', { kind: 'user', userId: 'u1' }],
    ['another plugin', pluginActor('p2', { scopeType: 'Household', householdId: 'h1' })],
    ['its own Server unit', pluginActor('p1', SERVER_PLUGIN_UNIT)],
  ] as const)('counts against the Server unit with %s in scope (#67)', async (_name, inScope) => {
    actor = inScope as Actor | null;

    recorder.record(sample());
    await recorder.flush();

    expect(written()).toHaveLength(3);

    for (const delta of written()) {
      expect(delta).toMatchObject({ pluginId: 'p1', scopeType: PluginGrantScope.Server, scopeId: '' });
    }
  });

  it('adds up errors and durations (#67)', async () => {
    recorder.record(sample({ failed: true, durationMs: 120 }));
    recorder.record(sample({ durationMs: 30 }));
    await recorder.flush();

    // Summed over the Day buckets, so a UTC midnight between the two samples,
    // which puts them in two Day buckets, doesn't split the tally.
    const days = written().filter((delta) => delta.resolution === PluginActivityResolution.Day);
    const total = (field: 'count' | 'durationMsSum' | 'errors'): bigint =>
      days.reduce((sum, delta) => sum + delta[field], 0n);

    expect({ count: total('count'), errors: total('errors'), durationMsSum: total('durationMsSum') }).toEqual({
      count: 2n,
      errors: 1n,
      durationMsSum: 150n,
    });
  });

  // A reinstall stamps a new install time; the store leaves out the counts of
  // any install but the current one, so the two must not merge (#67).
  it('keeps the counts of two installs of one plugin apart (#67)', async () => {
    const reinstalledAt = new Date(INSTALLED_AT.getTime() + DAY_MS);

    recorder.record(sample());
    recorder.record(sample({ installedAt: reinstalledAt }));
    await recorder.flush();

    // Day counts per install, summed so a UTC midnight between the samples doesn't matter.
    const dayCountsByInstall = written()
      .filter((delta) => delta.resolution === PluginActivityResolution.Day)
      .reduce<Record<string, bigint>>((totals, delta) => {
        const install = delta.installedAt.toISOString();
        return { ...totals, [install]: (totals[install] ?? 0n) + delta.count };
      }, {});

    expect(dayCountsByInstall).toEqual({
      [INSTALLED_AT.toISOString()]: 1n,
      [reinstalledAt.toISOString()]: 1n,
    });
  });

  it('does not write when nothing was recorded (#67)', async () => {
    await recorder.flush();

    expect(store.add).not.toHaveBeenCalled();
  });

  it('writes inside a system actor scope (#67)', async () => {
    recorder.record(sample());
    await recorder.flush();

    expect(systemActorScope.run).toHaveBeenCalledWith('plugin-activity-flush', expect.any(Function));
  });

  it('puts failed counts back for the next flush (#67)', async () => {
    store.add.mockRejectedValueOnce(connectionTerminated());

    recorder.record(sample());
    await recorder.flush();
    recorder.record(sample());
    await recorder.flush();

    expect(store.add).toHaveBeenCalledTimes(2);
    expect(countsByResolution(written(1))).toEqual({ Minute: 2n, Hour: 2n, Day: 2n });
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]?.[0]).toContain('Connection terminated unexpectedly');
  });

  it('drops counts a failed batch held past their retention (#67)', async () => {
    store.add.mockRejectedValueOnce(connectionTerminated());

    recorder.record(sample());
    // Two days on, the minute buckets are past their 24 hours and the sweep
    // would delete them; the hour and day buckets are still kept.
    await recorder.flush(new Date(Date.now() + 2 * DAY_MS));
    await recorder.flush();

    expect(countsByResolution(written(1))).toEqual({ Hour: 1n, Day: 1n });
  });

  it('puts a batch back after it lost a deadlock (#67)', async () => {
    store.add.mockRejectedValueOnce(deadlock({ shape: 'raw' }));

    recorder.record(sample());
    await recorder.flush();
    await recorder.flush();

    expect(store.add).toHaveBeenCalledTimes(2);
    expect(countsByResolution(written(1))).toEqual({ Minute: 1n, Hour: 1n, Day: 1n });
  });

  it('drops a batch that failed in a way a retry is not known to cure (#67)', async () => {
    store.add.mockRejectedValueOnce(new TypeError("Cannot read properties of undefined (reading 'toISOString')"));

    recorder.record(sample());
    await recorder.flush();
    await recorder.flush();

    expect(store.add).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]?.[0]).toContain('Dropped');
    expect(errorLog.mock.calls[0]?.[1]).toContain('TypeError');
  });

  it('logs an outage when it starts, at most once a minute while it lasts, and when it ends (#67)', async () => {
    const start = Date.now();
    const at = (seconds: number): Date => new Date(start + seconds * 1000);

    store.add.mockRejectedValue(connectionTerminated());
    recorder.record(sample());

    await recorder.flush(at(0));
    await recorder.flush(at(15));
    await recorder.flush(at(30));
    await recorder.flush(at(45));

    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]?.[1]).toContain('Connection terminated unexpectedly');

    await recorder.flush(at(60));

    expect(errorLog).toHaveBeenCalledTimes(2);
    expect(errorLog.mock.calls[1]?.[0]).toContain('4 since the last report');

    store.add.mockResolvedValue(undefined);
    await recorder.flush(at(75));

    expect(infoLog).toHaveBeenCalledTimes(1);
    expect(infoLog.mock.calls[0]?.[0]).toContain('recovered');
    expect(countsByResolution(written(5))).toEqual({ Minute: 1n, Hour: 1n, Day: 1n });
  });

  // A recovery closes the outage, so the next failure is a new outage that
  // logs at once, with its stack, rather than waiting out the old one's minute.
  it('logs a second outage when it starts, after the first recovered (#67)', async () => {
    const start = Date.now();
    const at = (seconds: number): Date => new Date(start + seconds * 1000);

    store.add.mockRejectedValueOnce(connectionTerminated());
    recorder.record(sample());
    await recorder.flush(at(0));

    await recorder.flush(at(15));

    expect(infoLog).toHaveBeenCalledTimes(1);

    store.add.mockRejectedValueOnce(connectionTerminated());
    recorder.record(sample());
    await recorder.flush(at(30));

    expect(errorLog).toHaveBeenCalledTimes(2);
    expect(errorLog.mock.calls[1]?.[0]).toContain('started failing');
    expect(errorLog.mock.calls[1]?.[1]).toContain('Connection terminated unexpectedly');
  });

  it('drops a batch Postgres refused as data, never retrying it (#67)', async () => {
    store.add.mockRejectedValueOnce(checkViolation());

    recorder.record(sample());
    await recorder.flush();
    await recorder.flush();

    expect(store.add).toHaveBeenCalledTimes(1);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]?.[0]).toContain('23514');
  });

  it('never runs two flushes at once (#67)', async () => {
    const write = deferred();
    let firstDone = false;

    store.add.mockReturnValueOnce(write.promise);
    recorder.record(sample());

    const first = recorder.flush().then(() => {
      firstDone = true;
    });

    // Held for the next flush: a second write now could run beside the first.
    recorder.record(sample());

    const second = recorder.flush();

    expect(store.add).toHaveBeenCalledTimes(1);

    write.resolve();
    await second;
    await first;

    expect(firstDone).toBe(true);
    expect(store.add).toHaveBeenCalledTimes(1);
  });

  it('resolves a second flush only after the running one (#67)', async () => {
    const write = deferred();
    const settled: string[] = [];

    store.add.mockReturnValueOnce(write.promise);
    recorder.record(sample());

    const first = recorder.flush().then(() => settled.push('first'));
    const second = recorder.flush().then(() => settled.push('second'));

    write.resolve();
    await Promise.all([first, second]);

    expect(settled).toEqual(['first', 'second']);
  });

  it('flushes at shutdown (#67)', async () => {
    recorder.record(sample());

    await recorder.beforeApplicationShutdown();

    expect(store.add).toHaveBeenCalledTimes(1);
  });

  it('waits for a running flush at shutdown, then flushes what came in meanwhile (#67)', async () => {
    const write = deferred();

    store.add.mockReturnValueOnce(write.promise);
    recorder.record(sample({ label: 'first.example.com' }));

    const running = recorder.flush();

    recorder.record(sample({ label: 'second.example.com' }));

    const shutdown = recorder.beforeApplicationShutdown();

    write.resolve();
    await running;
    await shutdown;

    expect(store.add).toHaveBeenCalledTimes(2);
    expect(written(1).map((delta) => delta.label)).toEqual([
      'second.example.com',
      'second.example.com',
      'second.example.com',
    ]);
  });

  // No flush follows the last one, so counts it couldn't write are lost.
  // Logged as held for the next flush, or not logged at all mid-outage, they
  // would vanish without a word (#67).
  it.each([
    ['the database was unavailable', connectionTerminated],
    ['the write lost a deadlock', () => deadlock({ shape: 'raw' })],
  ])(
    'reports the counts the last flush at shutdown could not write as dropped, when %s (#67)',
    async (_name, fault) => {
      store.add.mockRejectedValueOnce(fault());
      recorder.record(sample());

      await recorder.beforeApplicationShutdown();

      expect(store.add).toHaveBeenCalledTimes(1);
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(errorLog.mock.calls[0]?.[0]).toContain('Dropped 3 plugin activity bucket delta(s) at shutdown');
      expect(errorLog.mock.calls[0]?.[0]).not.toContain('holding');
    },
  );

  it('reports dropped counts at shutdown even while an outage keeps its log quiet (#67)', async () => {
    const start = Date.now();
    store.add.mockRejectedValue(connectionTerminated());
    recorder.record(sample());

    await recorder.flush(new Date(start));
    await recorder.flush(new Date(start + 15_000));
    await recorder.beforeApplicationShutdown();

    expect(errorLog).toHaveBeenCalledTimes(2);
    expect(errorLog.mock.calls[1]?.[0]).toContain('Dropped 3 plugin activity bucket delta(s) at shutdown');
  });

  // The running flush isn't the last: what it puts back, the last one writes.
  it('puts back what a flush running at shutdown failed to write, for the last flush to write (#67)', async () => {
    let failRunning: (error: unknown) => void = () => undefined;
    store.add.mockReturnValueOnce(
      new Promise<void>((_resolve, reject) => {
        failRunning = reject;
      }),
    );
    recorder.record(sample());

    const running = recorder.flush();
    const shutdown = recorder.beforeApplicationShutdown();

    failRunning(connectionTerminated());
    await running;
    await shutdown;

    expect(store.add).toHaveBeenCalledTimes(2);
    expect(countsByResolution(written(1))).toEqual({ Minute: 1n, Hour: 1n, Day: 1n });
  });

  it('records OTel without household or user ids (#67)', () => {
    actor = pluginActor('p1', { scopeType: 'Household', householdId: 'h1' });

    recorder.record(sample({ durationMs: 42 }));

    const attributes = {
      [BGE_OTEL_ATTRIBUTES.PLUGIN_SLUG]: 'weather',
      [BGE_OTEL_ATTRIBUTES.PLUGIN_ACTIVITY_COUNTER]: 'OutboundCall',
      [BGE_OTEL_ATTRIBUTES.PLUGIN_ACTIVITY_LABEL]: 'api.example.com',
      [BGE_OTEL_ATTRIBUTES.ACTOR_PLUGIN_UNIT_SCOPE]: 'Household',
    };

    expect(counterAdd).toHaveBeenCalledWith(1, attributes);
    expect(histogramRecord).toHaveBeenCalledWith(42, attributes);
    expect(Object.keys(counterAdd.mock.calls[0]?.[1] ?? {}).sort()).toEqual(Object.keys(attributes).sort());
    expect(JSON.stringify([counterAdd.mock.calls, histogramRecord.mock.calls])).not.toContain('h1');
  });

  it('records no duration for a sample without one (#67)', () => {
    recorder.record(sample());

    expect(counterAdd).toHaveBeenCalledTimes(1);
    expect(histogramRecord).not.toHaveBeenCalled();
  });

  it('swallows a broken sample and logs its cause once (#67)', async () => {
    audit.getActor.mockImplementation(() => {
      throw new Error('No CLS context');
    });

    expect(() => recorder.record(sample())).not.toThrow();
    expect(() => recorder.record(sample())).not.toThrow();
    await recorder.flush();

    expect(store.add).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalledTimes(1);
    expect(warnLog.mock.calls[0]?.[0]).toContain('No CLS context');
  });

  it.each([
    ['an unknown counter', { counter: 'Bogus' as CountedSample['counter'] }],
    ['an empty plugin id', { pluginId: '' }],
    // Written as an ISO instant, which an invalid Date throws on, failing the batch.
    ['an invalid install time', { installedAt: new Date(Number.NaN) }],
    ['an empty label', { label: '' }],
    ['a NUL byte in the label', { label: 'api.example.com\u0000' }],
    // The label is part of the primary key's index, which refuses an entry
    // past about 2.7 KB and would fail every other plugin's counts with it.
    ['a label past 512 bytes', { label: `plugin.long.${'a'.repeat(501)}` }],
    ['a label past 512 bytes in UTF-8, though not in characters', { label: 'é'.repeat(257) }],
  ])('drops a sample with %s, which Postgres would refuse (#67)', async (_name, overrides) => {
    expect(() => recorder.record(sample(overrides))).not.toThrow();
    recorder.record(sample(overrides));
    await recorder.flush();

    expect(store.add).not.toHaveBeenCalled();
    expect(counterAdd).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalledTimes(1);
  });

  it('keeps a label of exactly 512 bytes (#67)', async () => {
    const label = `plugin.long.${'a'.repeat(500)}`;
    recorder.record(sample({ label }));
    await recorder.flush();

    expect(written()).toHaveLength(3);
    expect(written().every((delta) => delta.label === label)).toBe(true);
    expect(warnLog).not.toHaveBeenCalled();
  });

  // The type is the guard: a misspelt refusal reason must not compile, so a
  // refusal can never carry a free-text label such as a refused host (#67).
  it('holds a Refusal sample to the fixed reasons at compile time (#67)', () => {
    // @ts-expect-error -- the label is not one of the PluginActivityRefusal reasons
    const misspelt: PluginActivitySample = {
      pluginId: 'p1',
      slug: 'weather',
      counter: PluginActivityCounter.Refusal,
      label: 'undeclared_emitt',
      failed: false,
    };

    expect(misspelt.label).toBe('undeclared_emitt');
  });

  it('flushes every 15 seconds (#67)', () => {
    const flush = Object.getOwnPropertyDescriptor(PluginActivityRecorder.prototype, 'flush')?.value as object;

    // SchedulerType.INTERVAL. The package's types export the enum, but its
    // runtime index doesn't, so the spec names the value.
    expect(Reflect.getMetadata('SCHEDULER_TYPE', flush)).toBe(3);
    expect(Reflect.getMetadata('SCHEDULER_NAME', flush)).toBe('plugin-activity-flush');
    expect(Reflect.getMetadata('SCHEDULE_INTERVAL_OPTIONS', flush)).toEqual({ timeout: 15_000 });
  });

  it('keeps the count when the OTel mirror throws (#67)', async () => {
    counterAdd.mockImplementation(() => {
      throw new Error('meter gone');
    });

    expect(() => recorder.record(sample())).not.toThrow();
    await recorder.flush();

    expect(countsByResolution(written())).toEqual({ Minute: 1n, Hour: 1n, Day: 1n });
  });
});
