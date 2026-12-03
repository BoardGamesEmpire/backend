import type { HouseholdPluginUnit, UserPluginUnit } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import {
  DatabaseService,
  PluginActivityCounter,
  PluginActivityResolution,
  PluginGrantScope,
  scopeCoordinatesOfUnit,
} from '@bge/database';
import { Injectable, Logger } from '@nestjs/common';
import { isFeatureOff } from '../features/feature-off';
import { PluginFeatureStateManifestError } from '../features/feature-state.errors';
import { PluginFeatureStateService } from '../features/plugin-feature-state.service';
import type { PluginServerInventoryCeiling } from '../inventory/plugin-inventory.service';
import { assertHouseholdSurface } from '../units/living-plugin';
import { bucketStart, PLUGIN_ACTIVITY_RETENTION_MS, resolutionFor } from './plugin-activity.buckets';
import { PluginActivityNotFoundError, PluginActivityRangeError } from './plugin-activity.errors';

const MINUTE_MS = 60_000;

/** The range a read gets when it names neither end (#67). */
const DEFAULT_SPAN_MS = 24 * 60 * MINUTE_MS;

/** How far past now a range may end, so a client clock a little ahead isn't refused. */
const FUTURE_SLACK_MS = MINUTE_MS;

/**
 * How far back a range may start, and how long it may be: the Day retention,
 * the longest kept (#67). A start this recent means the bucket holding it has
 * not been swept, so a read never shows a swept period as no activity.
 */
const MAX_AGE_MS = PLUGIN_ACTIVITY_RETENTION_MS[PluginActivityResolution.Day];

const COUNTER_ORDER: readonly PluginActivityCounter[] = Object.values(PluginActivityCounter);
const SCOPE_TYPE_ORDER: readonly PluginGrantScope[] = Object.values(PluginGrantScope);

/**
 * Whose activity a read covers (#67). The server view totals the consent
 * units of each kind (server, household, user) and never names a household or
 * user; a unit view reads one household's or one user's own buckets.
 */
export type PluginActivityView =
  { readonly kind: 'server' } | { readonly kind: 'unit'; readonly unit: HouseholdPluginUnit | UserPluginUnit };

export interface PluginActivityQuery {
  /** Narrows the read to one counter. Left out, every counter is read. */
  readonly counter?: PluginActivityCounter;

  /** The range's start. Left out, 24 hours before its end. */
  readonly from?: Date;

  /** The range's end. Left out, now. */
  readonly to?: Date;
}

/** One bucket's sums. A BigInt column comes back as a number: no plugin counts past 2^53. */
export interface PluginActivityPoint {
  /**
   * The bucket's UTC-aligned start. The buckets holding the range's ends
   * count whole, so the first may start before the range does and the last
   * may run past its end.
   */
  readonly at: Date;

  readonly count: number;
  readonly durationMsSum: number;
  readonly errors: number;
}

export interface PluginActivitySeries {
  readonly counter: PluginActivityCounter;
  readonly label: string;

  /** Sorted by `at`, oldest first. Buckets with nothing counted are left out. */
  readonly points: readonly PluginActivityPoint[];

  /** The kind of consent unit the series totals, on the server view only. Never a household's or user's id. */
  readonly scopeType?: PluginGrantScope;
}

/** The plugin a read is about: its row's id and its slug (#67). */
export interface PluginActivityPlugin {
  readonly id: string;
  readonly slug: string;
}

export interface PluginActivityReport {
  /** The range as read: the query's, with its defaults filled in. */
  readonly from: Date;

  readonly plugin: PluginActivityPlugin;
  readonly resolution: PluginActivityResolution;

  /** Sorted by counter, then label, then kind of consent unit. */
  readonly series: readonly PluginActivitySeries[];

  readonly to: Date;
}

/** One counter's totals over the snapshot's day, every consent unit summed. */
export interface PluginActivityDayTotal {
  readonly count: number;
  readonly counter: PluginActivityCounter;
  readonly errors: number;
}

/** One installed plugin in the plugin activity snapshot (#67). */
export interface PluginActivitySnapshotEntry {
  /**
   * True when the plugin runs with less than its plugin manifest offers: a
   * feature is off on the Server unit, or its stored plugin manifest can't be
   * read, so nothing says what it offers.
   */
  readonly degraded: boolean;

  /**
   * Features off on the Server unit for a consent reason: a permission they
   * need was refused (`denied`), or is still waiting on a decision
   * (`pending`). 0 when {@link manifestUnreadable}, where the count is
   * unknown rather than none.
   */
  readonly disabledFeatureCount: number;

  /**
   * Every counter in declared order, each at 0 when nothing was counted. Read
   * from Hour buckets: the one holding `now − 24h` counts whole, so the day
   * covers up to an hour more than 24.
   */
  readonly last24h: readonly PluginActivityDayTotal[];

  /**
   * The plugin list's marker, with the same meaning: this plugin's stored
   * plugin manifest failed re-validation, so nothing derived from it can be
   * trusted, and its features can't be counted. The identity in
   * {@link plugin} comes from the row and is still accurate.
   */
  readonly manifestUnreadable: boolean;

  readonly plugin: PluginActivityPlugin;
}

/** What the Server unit's feature state says about one plugin, for its snapshot entry. */
interface ServerFeatureStanding {
  readonly disabledFeatureCount: number;
  readonly manifestUnreadable: boolean;
}

interface PluginActivityRange {
  readonly from: Date;
  readonly to: Date;
}

/** A series under construction, keyed by what it groups. */
interface SeriesBuilder {
  readonly counter: PluginActivityCounter;
  readonly label: string;
  readonly points: PluginActivityPoint[];
  readonly scopeType: PluginGrantScope;
}

/**
 * Reads a plugin's activity buckets (#67) for the server, a household or a
 * user. A range may start at most 365 days ago, the Day retention, and the
 * finest resolution whose retention still covers that start is read (Minute
 * within 24 hours, Hour within 30 days, else Day). So, as of the read's `now`,
 * the bucket holding the start is never one the retention sweep has already
 * deleted, and a period with no rows had no recorded activity.
 *
 * The reader only answers what it is asked. Who may ask for which view is the
 * HTTP edge's to decide.
 */
@Injectable()
export class PluginActivityReader {
  /**
   * How many plugins' feature states the snapshot resolves at once (#67).
   * The snapshot is not paged and each resolution runs reads of its own, so
   * batches keep a large install from asking for all of them together.
   */
  static readonly FEATURE_STATE_BATCH_SIZE = 10;

  private readonly logger = new Logger(PluginActivityReader.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly featureState: PluginFeatureStateService,
  ) {}

  /**
   * The plugin activity snapshot (#67): every installed plugin inside the
   * caller's ceiling, with its last day of activity and whether it is
   * degraded, sorted by slug. The day is read from Hour buckets: the one
   * holding `now − 24h` counts whole, so a day covers up to an hour more than
   * 24. Totals sum every consent unit and never name a household or user.
   */
  async snapshot(
    ceiling: PluginServerInventoryCeiling,
    now: Date = new Date(),
  ): Promise<PluginActivitySnapshotEntry[]> {
    const plugins = await this.db.plugin.findMany({
      where: { AND: [ceiling(), { uninstalledAt: null }] },
      select: { id: true, slug: true },
    });

    if (plugins.length === 0) {
      return [];
    }

    const since = bucketStart(new Date(now.getTime() - DEFAULT_SPAN_MS), PluginActivityResolution.Hour);
    const [rows, standings] = await Promise.all([
      this.db.pluginActivityBucket.groupBy({
        by: ['pluginId', 'counter'],
        where: {
          pluginId: { in: plugins.map((plugin) => plugin.id) },
          resolution: PluginActivityResolution.Hour,
          bucketStart: { gte: since },
        },
        _sum: { count: true, errors: true },
      }),
      this.serverFeatureStandingsOf(plugins),
    ]);

    const totals = new Map<string, PluginActivityDayTotal>();

    for (const row of rows) {
      totals.set(keyOf(row.pluginId, row.counter), {
        counter: row.counter,
        count: sumOf(row._sum.count),
        errors: sumOf(row._sum.errors),
      });
    }

    return plugins
      .map((plugin, index): PluginActivitySnapshotEntry => {
        const { disabledFeatureCount, manifestUnreadable } = standings[index];

        return {
          plugin: { id: plugin.id, slug: plugin.slug },
          last24h: COUNTER_ORDER.map(
            (counter) => totals.get(keyOf(plugin.id, counter)) ?? { counter, count: 0, errors: 0 },
          ),
          // A plugin whose plugin manifest can't be read must not look
          // healthy: nothing says which of its features run (#67).
          degraded: manifestUnreadable || disabledFeatureCount > 0,
          disabledFeatureCount,
          manifestUnreadable,
        };
      })
      .sort((a, b) => compareCodeUnits(a.plugin.slug, b.plugin.slug));
  }

  /**
   * Each plugin's standing on the Server unit, in the order given, resolved
   * {@link PluginActivityReader.FEATURE_STATE_BATCH_SIZE} at a time (#67).
   */
  private async serverFeatureStandingsOf(plugins: readonly PluginActivityPlugin[]): Promise<ServerFeatureStanding[]> {
    const standings: ServerFeatureStanding[] = [];

    for (let start = 0; start < plugins.length; start += PluginActivityReader.FEATURE_STATE_BATCH_SIZE) {
      const batch = plugins.slice(start, start + PluginActivityReader.FEATURE_STATE_BATCH_SIZE);

      standings.push(...(await Promise.all(batch.map((plugin) => this.serverFeatureStandingOf(plugin)))));
    }

    return standings;
  }

  /**
   * The features off on the Server unit (#67). Only the Server unit's own
   * gates count: a feature consented per household or user is listed there in
   * `perUnitSlugs`, not off here.
   *
   * A stored plugin manifest that no longer validates can't be resolved. That
   * plugin is marked unreadable, as the plugin list marks it, rather than
   * failing the whole snapshot, and a warning leaves a trace in the server
   * log.
   */
  private async serverFeatureStandingOf(plugin: PluginActivityPlugin): Promise<ServerFeatureStanding> {
    try {
      const state = await this.featureState.resolveForUnit(plugin.id, SERVER_PLUGIN_UNIT);

      return { disabledFeatureCount: (state?.features ?? []).filter(isFeatureOff).length, manifestUnreadable: false };
    } catch (error) {
      if (error instanceof PluginFeatureStateManifestError) {
        this.logger.warn(
          `Activity snapshot marks plugin '${plugin.slug}' as having an unreadable plugin manifest: ${error.message}`,
        );

        return { disabledFeatureCount: 0, manifestUnreadable: true };
      }

      throw error;
    }
  }

  /** Whether any of the plugin's buckets, at any resolution, count against the unit. Reads by the primary key's prefix. */
  private async unitHasHistory(pluginId: string, unit: HouseholdPluginUnit | UserPluginUnit): Promise<boolean> {
    const bucket = await this.db.pluginActivityBucket.findFirst({
      where: { pluginId, ...scopeCoordinatesOfUnit(unit) },
      select: { pluginId: true },
    });

    return bucket !== null;
  }

  async readBySlug(
    slug: string,
    view: PluginActivityView,
    query: PluginActivityQuery,
    now: Date = new Date(),
  ): Promise<PluginActivityReport> {
    const { from, to } = rangeOf(query, now);

    // An uninstalled plugin is served: uninstall keeps the plugin's row and
    // its buckets, and that history is what is left to look into (#67).
    const plugin = await this.db.plugin.findUnique({
      where: { slug },
      select: { id: true, slug: true, scope: true, uninstalledAt: true },
    });

    if (plugin === null) {
      throw new PluginActivityNotFoundError(slug);
    }

    // Served to a household or a user only where it holds some of their own
    // history. Nothing else they can read names an uninstalled plugin, so
    // answering every slug a plugin ever had would tell any member which
    // plugins the server once ran. With none of their history it is answered
    // as a slug never installed, before the scope check, whose answer would
    // tell the two apart as well (#67).
    if (view.kind === 'unit' && plugin.uninstalledAt !== null && !(await this.unitHasHistory(plugin.id, view.unit))) {
      throw new PluginActivityNotFoundError(slug);
    }

    // A Server-scoped plugin has no household surface, so a household has no
    // activity of its own to read there. Refused as the unit surface refuses
    // it, not answered with an empty report (#67).
    if (view.kind === 'unit' && view.unit.scopeType === 'Household') {
      assertHouseholdSurface(slug, plugin.scope);
    }

    const resolution = resolutionFor(from, now);
    const where: Prisma.PluginActivityBucketWhereInput = {
      pluginId: plugin.id,
      resolution,
      // The buckets holding each end count whole: the one holding `from`
      // starts before it, and the one holding `to` may run past it (#67).
      bucketStart: { gte: bucketStart(from, resolution), lt: to },
      ...(query.counter === undefined ? {} : { counter: query.counter }),
      // A unit view reads only the buckets keyed to that consent unit (#67).
      ...(view.kind === 'unit' ? scopeCoordinatesOfUnit(view.unit) : {}),
    };

    // Grouped without the consent unit's id, so the server view sums every
    // household and every user into one series per kind. A unit view is
    // filtered to one consent unit, so its grouping by kind changes nothing
    // (#67).
    const rows = await this.db.pluginActivityBucket.groupBy({
      by: ['scopeType', 'counter', 'label', 'bucketStart'],
      where,
      _sum: { count: true, errors: true, durationMsSum: true },
    });

    const builders = new Map<string, SeriesBuilder>();

    for (const row of rows) {
      const key = keyOf(row.counter, row.label, row.scopeType);
      let builder = builders.get(key);

      if (builder === undefined) {
        builder = { counter: row.counter, label: row.label, scopeType: row.scopeType, points: [] };
        builders.set(key, builder);
      }

      builder.points.push({
        at: row.bucketStart,
        count: sumOf(row._sum.count),
        errors: sumOf(row._sum.errors),
        durationMsSum: sumOf(row._sum.durationMsSum),
      });
    }

    const series = [...builders.values()].sort(compareSeries).map((builder): PluginActivitySeries => {
      const points = builder.points.sort((a, b) => a.at.getTime() - b.at.getTime());

      return view.kind === 'server'
        ? { counter: builder.counter, label: builder.label, scopeType: builder.scopeType, points }
        : { counter: builder.counter, label: builder.label, points };
    });

    return { plugin: { id: plugin.id, slug: plugin.slug }, from, to, resolution, series };
  }
}

/**
 * The query's range with its defaults filled in, refused when it can't be
 * read (#67): its start must come before its end, it may end at most a minute
 * from now, it may start at most 365 days ago, and it may span at most 365
 * days.
 */
function rangeOf(query: PluginActivityQuery, now: Date): PluginActivityRange {
  const to = query.to ?? now;
  const from = query.from ?? new Date(to.getTime() - DEFAULT_SPAN_MS);

  if (from.getTime() >= to.getTime()) {
    throw new PluginActivityRangeError('from_after_to');
  }

  if (to.getTime() > now.getTime() + FUTURE_SLACK_MS) {
    throw new PluginActivityRangeError('to_in_future');
  }

  if (from.getTime() < now.getTime() - MAX_AGE_MS) {
    throw new PluginActivityRangeError('from_too_old');
  }

  if (to.getTime() - from.getTime() > MAX_AGE_MS) {
    throw new PluginActivityRangeError('span_too_long');
  }

  return { from, to };
}

/**
 * One map key from several parts (#67). The parts are joined on NUL, which no
 * id, slug, label or enum value holds, so two different tuples never share a
 * key.
 */
function keyOf(...parts: readonly string[]): string {
  return parts.join('\u0000');
}

/**
 * A summed BigInt column as a number (#67). Prisma answers `null` for a group
 * with nothing to sum, which counts as 0. No plugin counts past 2^53.
 */
function sumOf(sum: bigint | null): number {
  return Number(sum ?? 0n);
}

/** Counters and kinds of consent unit in their declared order, labels by code unit, so the order never depends on a locale. */
function compareSeries(a: SeriesBuilder, b: SeriesBuilder): number {
  const byCounter = COUNTER_ORDER.indexOf(a.counter) - COUNTER_ORDER.indexOf(b.counter);

  if (byCounter !== 0) {
    return byCounter;
  }

  if (a.label !== b.label) {
    return compareCodeUnits(a.label, b.label);
  }

  return SCOPE_TYPE_ORDER.indexOf(a.scopeType) - SCOPE_TYPE_ORDER.indexOf(b.scopeType);
}

/** Orders strings by UTF-16 code unit, so the order never depends on a locale. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) {
    return 0;
  }

  return a < b ? -1 : 1;
}
