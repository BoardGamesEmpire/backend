import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import { PluginActivityCounter, PluginActivityResolution, PluginGrantScope, PluginScope } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { PluginFeatureStateManifestError } from '../features/feature-state.errors';
import type { PluginFeatureState, PluginFeatureStateService } from '../features/plugin-feature-state.service';
import { PluginUnitScopeError } from '../units/unit.errors';
import { PluginActivityNotFoundError, PluginActivityRangeError } from './plugin-activity.errors';
import type { PluginActivityView } from './plugin-activity.reader';
import { PluginActivityReader } from './plugin-activity.reader';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const SERVER_VIEW: PluginActivityView = { kind: 'server' };
const H1_VIEW: PluginActivityView = { kind: 'unit', unit: { scopeType: 'Household', householdId: 'h1' } };
const U1_VIEW: PluginActivityView = { kind: 'unit', unit: { scopeType: 'User', userId: 'u1' } };

interface ArrangedRow {
  readonly bucketStart: Date;
  readonly count?: bigint;
  readonly counter?: PluginActivityCounter;
  readonly durationMsSum?: bigint;
  readonly errors?: bigint;
  readonly label?: string;
  readonly scopeType?: PluginGrantScope;
}

/** One `groupBy` row as Prisma returns it: an outbound call to `api.example.com` from the Server unit, unless it says otherwise. */
const row = (arranged: ArrangedRow) => ({
  scopeType: arranged.scopeType ?? PluginGrantScope.Server,
  counter: arranged.counter ?? PluginActivityCounter.OutboundCall,
  label: arranged.label ?? 'api.example.com',
  bucketStart: arranged.bucketStart,
  _sum: {
    count: arranged.count ?? 1n,
    errors: arranged.errors ?? 0n,
    durationMsSum: arranged.durationMsSum ?? 0n,
  },
});

describe('PluginActivityReader (#67)', () => {
  const now = new Date('2026-12-01T13:47:22.512Z');

  let db: MockDatabaseService;
  // The mock's deep types can't follow groupBy's generic signature, so the spec holds it as a plain mock.
  let groupBy: jest.Mock;
  let reader: PluginActivityReader;
  let resolveForUnit: jest.MockedFunction<PluginFeatureStateService['resolveForUnit']>;

  beforeEach(() => {
    db = createMockDatabaseService();
    db.plugin.findUnique.mockResolvedValue({
      id: 'plugin-1',
      slug: 'sample',
      scope: PluginScope.Household,
      uninstalledAt: null,
    } as never);
    groupBy = db.pluginActivityBucket.groupBy as unknown as jest.Mock;
    groupBy.mockResolvedValue([]);
    resolveForUnit = jest.fn().mockResolvedValue(null);
    reader = new PluginActivityReader(db as never, { resolveForUnit } as unknown as PluginFeatureStateService);
  });

  /** The arguments of the one `groupBy` the read ran. */
  const groupByArgs = (): Record<string, unknown> => {
    expect(groupBy).toHaveBeenCalledTimes(1);

    return groupBy.mock.calls[0][0] as Record<string, unknown>;
  };

  const whereOf = (): Record<string, unknown> => groupByArgs()['where'] as Record<string, unknown>;

  describe('the range', () => {
    it('defaults to the last 24 hours, at minute resolution', async () => {
      const report = await reader.readBySlug('sample', SERVER_VIEW, {}, now);

      expect(report.from).toEqual(new Date(now.getTime() - DAY_MS));
      expect(report.to).toEqual(now);
      expect(report.resolution).toBe(PluginActivityResolution.Minute);
      expect(whereOf()).toEqual({
        pluginId: 'plugin-1',
        resolution: PluginActivityResolution.Minute,
        // The bucket holding `from` starts before it and still counts in the range.
        bucketStart: { gte: new Date('2026-11-30T13:47:00.000Z'), lt: now },
      });
    });

    it('ends a range given only its start at now', async () => {
      const from = new Date(now.getTime() - 2 * HOUR_MS);

      const report = await reader.readBySlug('sample', SERVER_VIEW, { from }, now);

      expect(report.from).toEqual(from);
      expect(report.to).toEqual(now);
    });

    it('starts a range given only its end 24 hours before it', async () => {
      const to = new Date(now.getTime() - HOUR_MS);

      const report = await reader.readBySlug('sample', SERVER_VIEW, { to }, now);

      expect(report.from).toEqual(new Date(to.getTime() - DAY_MS));
      expect(report.to).toEqual(to);
    });

    it.each([
      [
        'a start after its end',
        { from: new Date(now.getTime() - HOUR_MS), to: new Date(now.getTime() - 2 * HOUR_MS) },
        'from_after_to',
      ],
      [
        'a start equal to its end',
        { from: new Date(now.getTime() - HOUR_MS), to: new Date(now.getTime() - HOUR_MS) },
        'from_after_to',
      ],
      // Ends just ahead of now, so its start is under 365 days ago and only the span is too long.
      [
        'a span over 365 days',
        { from: new Date(now.getTime() + 30_000 - 365 * DAY_MS - 1), to: new Date(now.getTime() + 30_000) },
        'span_too_long',
      ],
      // Its Day buckets would already be swept, and read as no activity (#67).
      [
        'a start more than 365 days ago',
        { from: new Date(now.getTime() - 365 * DAY_MS - 1), to: new Date(now.getTime() - 100 * DAY_MS) },
        'from_too_old',
      ],
      // Only `to` is sent, and its default start reaches past 365 days, so the
      // refusal's copy must hold for a start the client never sent (#67).
      [
        'an end alone whose default start is more than 365 days ago',
        { to: new Date(now.getTime() - 364.5 * DAY_MS) },
        'from_too_old',
      ],
      ['an end more than a minute ahead', { to: new Date(now.getTime() + MINUTE_MS + 1) }, 'to_in_future'],
    ] as const)('refuses %s (#67)', async (_case, query, reason) => {
      const read = reader.readBySlug('sample', SERVER_VIEW, query, now);

      await expect(read).rejects.toThrow(PluginActivityRangeError);
      await expect(read).rejects.toMatchObject({ name: 'PluginActivityRangeError', reason });
      expect(groupBy).not.toHaveBeenCalled();
    });

    it('takes a start exactly 365 days ago, reading from the Day bucket that holds it (#67)', async () => {
      const from = new Date(now.getTime() - 365 * DAY_MS);

      const report = await reader.readBySlug(
        'sample',
        SERVER_VIEW,
        { from, to: new Date(now.getTime() - 100 * DAY_MS) },
        now,
      );

      expect(report.resolution).toBe(PluginActivityResolution.Day);
      // The sweep keeps this bucket: it deletes only Day buckets that start before it.
      expect(whereOf()['bucketStart']).toMatchObject({ gte: new Date('2025-12-01T00:00:00.000Z') });
    });

    it('takes a span of exactly 365 days and an end exactly a minute ahead', async () => {
      const to = new Date(now.getTime() + MINUTE_MS);

      await expect(
        reader.readBySlug('sample', SERVER_VIEW, { from: new Date(to.getTime() - 365 * DAY_MS), to }, now),
      ).resolves.toMatchObject({ resolution: PluginActivityResolution.Day });
    });

    it.each([
      [2 * DAY_MS, PluginActivityResolution.Hour],
      [30 * DAY_MS, PluginActivityResolution.Hour],
      [30 * DAY_MS + 1, PluginActivityResolution.Day],
    ])('picks the resolution from how old the start is (%i ms)', async (age, resolution) => {
      const report = await reader.readBySlug('sample', SERVER_VIEW, { from: new Date(now.getTime() - age) }, now);

      expect(report.resolution).toBe(resolution);
      expect(whereOf()['resolution']).toBe(resolution);
    });
  });

  describe('the server view', () => {
    it('groups by unit kind, counter, label and bucket, and never names a household or user', async () => {
      groupBy.mockResolvedValue([
        row({ scopeType: PluginGrantScope.Household, bucketStart: new Date('2026-12-01T13:00:00.000Z'), count: 5n }),
        row({ scopeType: PluginGrantScope.Server, bucketStart: new Date('2026-12-01T13:00:00.000Z'), count: 2n }),
        row({ scopeType: PluginGrantScope.User, bucketStart: new Date('2026-12-01T13:00:00.000Z'), count: 1n }),
      ]);

      const report = await reader.readBySlug('sample', SERVER_VIEW, {}, now);

      expect(groupByArgs()['by']).toEqual(['scopeType', 'counter', 'label', 'bucketStart']);
      expect(whereOf()).not.toHaveProperty('scopeType');
      expect(whereOf()).not.toHaveProperty('scopeId');
      expect(report.series.map((series) => [series.scopeType, series.points[0]?.count])).toEqual([
        [PluginGrantScope.Server, 2],
        [PluginGrantScope.Household, 5],
        [PluginGrantScope.User, 1],
      ]);

      for (const series of report.series) {
        expect(Object.keys(series).sort()).toEqual(['counter', 'label', 'points', 'scopeType']);
      }
    });

    it('serves a Server-scoped plugin', async () => {
      db.plugin.findUnique.mockResolvedValue({
        id: 'plugin-1',
        slug: 'sample',
        scope: PluginScope.Server,
        uninstalledAt: null,
      } as never);

      await expect(reader.readBySlug('sample', SERVER_VIEW, {}, now)).resolves.toMatchObject({
        plugin: { id: 'plugin-1', slug: 'sample' },
      });
    });
  });

  describe('a unit view', () => {
    it("reads only the household's own buckets, with no unit kind on its series", async () => {
      groupBy.mockResolvedValue([
        row({ scopeType: PluginGrantScope.Household, bucketStart: new Date('2026-12-01T13:00:00.000Z'), count: 3n }),
      ]);

      const report = await reader.readBySlug('sample', H1_VIEW, {}, now);

      expect(whereOf()).toMatchObject({ scopeType: PluginGrantScope.Household, scopeId: 'h1' });
      expect(report.series).toHaveLength(1);
      expect(Object.keys(report.series[0]).sort()).toEqual(['counter', 'label', 'points']);
      expect(report.series[0].points).toEqual([
        { at: new Date('2026-12-01T13:00:00.000Z'), count: 3, errors: 0, durationMsSum: 0 },
      ]);
    });

    it("reads only the user's own buckets", async () => {
      await reader.readBySlug('sample', U1_VIEW, {}, now);

      expect(whereOf()).toMatchObject({ scopeType: PluginGrantScope.User, scopeId: 'u1' });
    });

    it('refuses a household view of a Server-scoped plugin, as the unit surface does (#67)', async () => {
      db.plugin.findUnique.mockResolvedValue({
        id: 'plugin-1',
        slug: 'sample',
        scope: PluginScope.Server,
        uninstalledAt: null,
      } as never);

      const read = reader.readBySlug('sample', H1_VIEW, {}, now);

      await expect(read).rejects.toThrow(PluginUnitScopeError);
      await expect(read).rejects.toMatchObject({ pluginSlug: 'sample', scope: 'server' });
      expect(groupBy).not.toHaveBeenCalled();
    });

    it('serves a user view of a Server-scoped plugin: a user unit exists at any plugin scope', async () => {
      db.plugin.findUnique.mockResolvedValue({
        id: 'plugin-1',
        slug: 'sample',
        scope: PluginScope.Server,
        uninstalledAt: null,
      } as never);

      await expect(reader.readBySlug('sample', U1_VIEW, {}, now)).resolves.toMatchObject({ series: [] });
    });
  });

  it('narrows the read to one counter', async () => {
    await reader.readBySlug('sample', SERVER_VIEW, { counter: PluginActivityCounter.Refusal }, now);

    expect(whereOf()).toMatchObject({ counter: PluginActivityCounter.Refusal });
  });

  it('returns the BigInt sums as numbers', async () => {
    groupBy.mockResolvedValue([
      row({ bucketStart: new Date('2026-12-01T13:00:00.000Z'), count: 9_007n, errors: 12n, durationMsSum: 123_456n }),
    ]);

    const report = await reader.readBySlug('sample', SERVER_VIEW, {}, now);

    expect(report.series[0].points[0]).toEqual({
      at: new Date('2026-12-01T13:00:00.000Z'),
      count: 9007,
      errors: 12,
      durationMsSum: 123456,
    });
  });

  it('sorts points by time, and series by counter in declared order, then label, then kind of consent unit (#67)', async () => {
    groupBy.mockResolvedValue([
      // Emit is declared after OutboundCall but sorts before it alphabetically.
      row({
        counter: PluginActivityCounter.Emit,
        label: 'game.imported',
        bucketStart: new Date('2026-12-01T13:04:00.000Z'),
      }),
      row({
        counter: PluginActivityCounter.Refusal,
        label: 'undeclared_host',
        bucketStart: new Date('2026-12-01T13:01:00.000Z'),
      }),
      row({ label: 'b.example.com', bucketStart: new Date('2026-12-01T13:02:00.000Z') }),
      row({
        label: 'a.example.com',
        scopeType: PluginGrantScope.User,
        bucketStart: new Date('2026-12-01T13:00:00.000Z'),
      }),
      row({ label: 'a.example.com', bucketStart: new Date('2026-12-01T13:05:00.000Z') }),
      row({ label: 'a.example.com', bucketStart: new Date('2026-12-01T13:03:00.000Z') }),
    ]);

    const report = await reader.readBySlug('sample', SERVER_VIEW, {}, now);

    expect(report.series.map((series) => [series.counter, series.label, series.scopeType])).toEqual([
      [PluginActivityCounter.OutboundCall, 'a.example.com', PluginGrantScope.Server],
      [PluginActivityCounter.OutboundCall, 'a.example.com', PluginGrantScope.User],
      [PluginActivityCounter.OutboundCall, 'b.example.com', PluginGrantScope.Server],
      [PluginActivityCounter.Emit, 'game.imported', PluginGrantScope.Server],
      [PluginActivityCounter.Refusal, 'undeclared_host', PluginGrantScope.Server],
    ]);
    expect(report.series[0].points.map((point) => point.at.toISOString())).toEqual([
      '2026-12-01T13:03:00.000Z',
      '2026-12-01T13:05:00.000Z',
    ]);
  });

  it('refuses an unknown slug', async () => {
    db.plugin.findUnique.mockResolvedValue(null as never);

    const read = reader.readBySlug('missing', SERVER_VIEW, {}, now);

    await expect(read).rejects.toThrow(PluginActivityNotFoundError);
    await expect(read).rejects.toMatchObject({ pluginSlug: 'missing' });
    expect(groupBy).not.toHaveBeenCalled();
  });

  it('serves an uninstalled plugin: its history is what is left to look into (#67)', async () => {
    db.plugin.findUnique.mockResolvedValue({
      id: 'plugin-1',
      slug: 'sample',
      scope: PluginScope.Household,
      uninstalledAt: new Date('2026-11-30T00:00:00.000Z'),
    } as never);
    groupBy.mockResolvedValue([row({ bucketStart: new Date('2026-12-01T13:00:00.000Z'), count: 4n })]);

    const report = await reader.readBySlug('sample', SERVER_VIEW, {}, now);

    expect(report.series[0].points[0].count).toBe(4);
    expect(db.pluginActivityBucket.findFirst).not.toHaveBeenCalled();
  });

  // Nothing else a household or a user can read names an uninstalled plugin.
  // Their views serve one only where some of its history is theirs, so they
  // can't learn which plugins the server once ran (#67).
  describe("a household's or a user's view of an uninstalled plugin (#67)", () => {
    const uninstalled = (scope: PluginScope) =>
      db.plugin.findUnique.mockResolvedValue({
        id: 'plugin-1',
        slug: 'sample',
        scope,
        uninstalledAt: new Date('2026-11-30T00:00:00.000Z'),
      } as never);

    it.each([
      ['household', H1_VIEW, { scopeType: PluginGrantScope.Household, scopeId: 'h1' }],
      ['user', U1_VIEW, { scopeType: PluginGrantScope.User, scopeId: 'u1' }],
    ] as const)('serves it to a %s some of whose history it holds (#67)', async (_name, view, coordinates) => {
      uninstalled(PluginScope.Household);
      db.pluginActivityBucket.findFirst.mockResolvedValue({ pluginId: 'plugin-1' } as never);

      await expect(reader.readBySlug('sample', view, {}, now)).resolves.toMatchObject({ series: [] });
      expect(db.pluginActivityBucket.findFirst).toHaveBeenCalledWith({
        where: { pluginId: 'plugin-1', ...coordinates },
        select: { pluginId: true },
      });
    });

    it.each([
      ['household', H1_VIEW],
      ['user', U1_VIEW],
    ] as const)('answers it to a %s with none of its history as a slug never installed (#67)', async (_name, view) => {
      uninstalled(PluginScope.Household);
      db.pluginActivityBucket.findFirst.mockResolvedValue(null);

      const read = reader.readBySlug('sample', view, {}, now);

      await expect(read).rejects.toThrow(PluginActivityNotFoundError);
      await expect(read).rejects.toMatchObject({ pluginSlug: 'sample' });
      expect(groupBy).not.toHaveBeenCalled();
    });

    // The scope check's 422 would tell an uninstalled Server-scoped plugin
    // from a slug never installed.
    it('answers a Server-scoped one as not found before the scope check (#67)', async () => {
      uninstalled(PluginScope.Server);
      db.pluginActivityBucket.findFirst.mockResolvedValue(null);

      await expect(reader.readBySlug('sample', H1_VIEW, {}, now)).rejects.toThrow(PluginActivityNotFoundError);
    });
  });

  describe('the plugin activity snapshot', () => {
    const CEILING_WHERE = { id: { in: ['plugin-a', 'plugin-b'] } };
    const ceiling = jest.fn(() => CEILING_WHERE);

    /** A feature as the Server unit's resolution reports it, active unless it says otherwise. */
    const feature = (overrides: Partial<PluginFeatureState> = {}): PluginFeatureState => ({
      name: 'import',
      displayName: 'Import',
      description: '',
      state: 'active',
      reason: null,
      blockingSlugs: [],
      perUnitSlugs: [],
      ...overrides,
    });

    /** The Server unit's resolution for one plugin, carrying only what the snapshot reads. */
    const unitState = (pluginId: string, features: readonly PluginFeatureState[]) =>
      ({ plugin: { id: pluginId, slug: pluginId }, features }) as never;

    /** One `groupBy` row of the snapshot: one plugin's one counter. */
    const totals = (pluginId: string, counter: PluginActivityCounter, count: bigint, errors = 0n) => ({
      pluginId,
      counter,
      _sum: { count, errors },
    });

    /** Every counter at 0, in declared order. */
    const ZERO_DAY = Object.values(PluginActivityCounter).map((counter) => ({ counter, count: 0, errors: 0 }));

    beforeEach(() => {
      ceiling.mockClear();
      db.plugin.findMany.mockResolvedValue([
        { id: 'plugin-b', slug: 'beta' },
        { id: 'plugin-a', slug: 'alpha' },
      ] as never);
    });

    it("lists only installed plugins inside the caller's ceiling (#67)", async () => {
      await reader.snapshot(ceiling, now);

      expect(ceiling).toHaveBeenCalledTimes(1);
      expect(db.plugin.findMany).toHaveBeenCalledTimes(1);
      expect(db.plugin.findMany.mock.calls[0][0]).toMatchObject({
        where: { AND: [CEILING_WHERE, { uninstalledAt: null }] },
      });
    });

    it('sums the Hour buckets of the last 24 hours across every consent unit, in one read (#67)', async () => {
      groupBy.mockResolvedValue([
        totals('plugin-a', PluginActivityCounter.OutboundCall, 12n, 2n),
        totals('plugin-a', PluginActivityCounter.Refusal, 1n),
      ]);

      const snapshot = await reader.snapshot(ceiling, now);

      expect(groupByArgs()).toEqual({
        by: ['pluginId', 'counter'],
        where: {
          pluginId: { in: ['plugin-b', 'plugin-a'] },
          resolution: PluginActivityResolution.Hour,
          // The Hour bucket holding `now − 24h` starts before it and still counts.
          bucketStart: { gte: new Date('2026-11-30T13:00:00.000Z') },
        },
        _sum: { count: true, errors: true },
      });
      expect(whereOf()).not.toHaveProperty('scopeType');
      expect(whereOf()).not.toHaveProperty('scopeId');
      expect(snapshot.find((entry) => entry.plugin.id === 'plugin-a')?.last24h).toEqual([
        { counter: PluginActivityCounter.OutboundCall, count: 12, errors: 2 },
        { counter: PluginActivityCounter.Emit, count: 0, errors: 0 },
        { counter: PluginActivityCounter.DriverCall, count: 0, errors: 0 },
        { counter: PluginActivityCounter.Refusal, count: 1, errors: 0 },
      ]);
    });

    it('lists every counter at 0 for a plugin with no buckets', async () => {
      const snapshot = await reader.snapshot(ceiling, now);

      expect(snapshot.map((entry) => entry.last24h)).toEqual([ZERO_DAY, ZERO_DAY]);
    });

    it('flags a plugin degraded when a feature is refused on the Server unit (#67)', async () => {
      resolveForUnit.mockImplementation(async (pluginId) =>
        pluginId === 'plugin-a'
          ? unitState(pluginId, [feature({ state: 'disabled', reason: 'denied' }), feature({ name: 'export' })])
          : unitState(pluginId, [feature()]),
      );

      const snapshot = await reader.snapshot(ceiling, now);

      expect(resolveForUnit).toHaveBeenCalledWith('plugin-a', SERVER_PLUGIN_UNIT);
      expect(resolveForUnit).toHaveBeenCalledWith('plugin-b', SERVER_PLUGIN_UNIT);
      expect(
        snapshot.map((entry) => [
          entry.plugin.slug,
          entry.degraded,
          entry.disabledFeatureCount,
          entry.manifestUnreadable,
        ]),
      ).toEqual([
        ['alpha', true, 1, false],
        ['beta', false, 0, false],
      ]);
    });

    // A feature waiting on a permission does nothing until someone decides,
    // so it is off as surely as a refused one. Two off features, so a count
    // that stopped at the first would show.
    it('counts every feature off for a consent reason, refused or still waiting on a decision (#67)', async () => {
      resolveForUnit.mockImplementation(async (pluginId) =>
        unitState(pluginId, [
          feature({ name: 'import', state: 'disabled', reason: 'denied' }),
          feature({ name: 'export', state: 'disabled', reason: 'pending' }),
          feature({ name: 'digest' }),
        ]),
      );

      const snapshot = await reader.snapshot(ceiling, now);

      expect(snapshot.map((entry) => [entry.degraded, entry.disabledFeatureCount])).toEqual([
        [true, 2],
        [true, 2],
      ]);
    });

    // A plugin whose stored plugin manifest can't be read must not look
    // healthy: its features can't be counted, so it is marked as the plugin
    // list marks it, and degraded (#67).
    it("marks a plugin whose stored plugin manifest can't be read, keeps the rest, and warns naming it (#67)", async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      resolveForUnit.mockImplementation(async (pluginId) => {
        if (pluginId === 'plugin-a') {
          throw new PluginFeatureStateManifestError('alpha', 'manifest no longer validates');
        }

        return unitState(pluginId, [feature({ state: 'disabled', reason: 'denied' })]);
      });

      const snapshot = await reader.snapshot(ceiling, now);

      expect(
        snapshot.map((entry) => [
          entry.plugin.slug,
          entry.degraded,
          entry.disabledFeatureCount,
          entry.manifestUnreadable,
        ]),
      ).toEqual([
        ['alpha', true, 0, true],
        ['beta', true, 1, false],
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]).toHaveLength(1);
      expect(warn.mock.calls[0][0]).toContain("plugin 'alpha'");
      warn.mockRestore();
    });

    // The snapshot is not paged, so every plugin's feature state is resolved
    // on one read, each with reads of its own. Batches keep a large install
    // from asking for all of them at once (#67).
    it('resolves feature states in batches, never more at once than the batch size (#67)', async () => {
      const { FEATURE_STATE_BATCH_SIZE } = PluginActivityReader;
      const plugins = Array.from({ length: FEATURE_STATE_BATCH_SIZE * 2 + 3 }, (_, index) => ({
        id: `plugin-${String(index).padStart(2, '0')}`,
        slug: `slug-${String(index).padStart(2, '0')}`,
      }));
      const lastId = plugins[plugins.length - 1].id;
      db.plugin.findMany.mockResolvedValue(plugins as never);
      let inFlight = 0;
      let mostInFlight = 0;
      resolveForUnit.mockImplementation(async (pluginId) => {
        inFlight += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;

        return unitState(pluginId, pluginId === lastId ? [feature({ state: 'disabled', reason: 'denied' })] : []);
      });

      const snapshot = await reader.snapshot(ceiling, now);

      expect(mostInFlight).toBe(FEATURE_STATE_BATCH_SIZE);
      expect(resolveForUnit).toHaveBeenCalledTimes(plugins.length);
      // Each standing still lands on its own plugin across batches.
      expect(snapshot.filter((entry) => entry.degraded).map((entry) => entry.plugin.id)).toEqual([lastId]);
    });

    it('fails the snapshot on any other feature-state error', async () => {
      resolveForUnit.mockRejectedValue(new Error('connection lost'));

      await expect(reader.snapshot(ceiling, now)).rejects.toThrow('connection lost');
    });

    it('sorts the snapshot by slug', async () => {
      const snapshot = await reader.snapshot(ceiling, now);

      expect(snapshot.map((entry) => entry.plugin)).toEqual([
        { id: 'plugin-a', slug: 'alpha' },
        { id: 'plugin-b', slug: 'beta' },
      ]);
    });

    it('reads no buckets when the ceiling leaves no plugin', async () => {
      db.plugin.findMany.mockResolvedValue([] as never);

      await expect(reader.snapshot(ceiling, now)).resolves.toEqual([]);
      expect(groupBy).not.toHaveBeenCalled();
      expect(resolveForUnit).not.toHaveBeenCalled();
    });
  });
});
