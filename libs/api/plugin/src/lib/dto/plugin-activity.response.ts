import { PluginActivityCounter, PluginActivityResolution, PluginGrantScope } from '@bge/database';
import type {
  PluginActivityDayTotal,
  PluginActivityPlugin,
  PluginActivityPoint,
  PluginActivityReport,
  PluginActivitySeries,
  PluginActivitySnapshotEntry,
} from '@bge/plugin';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { HOUR_WINDOW_DAYS, MINUTE_WINDOW_HOURS } from '../plugin-activity.openapi';

/**
 * OpenAPI models for the plugin activity reads (#67). Each class that models
 * a reader shape `implements` it, so a field the reader gains fails to compile
 * here until the documented shape has it too. The two envelopes have no
 * `implements`: wrapping is the controller's business.
 *
 * Dates go out as ISO 8601 strings, and every count as a JSON number.
 */

class PluginActivityPluginDto implements PluginActivityPlugin {
  @ApiProperty()
  id!: string;

  @ApiProperty({ description: "The plugin's slug, from its plugin manifest" })
  slug!: string;
}

class PluginActivityPointDto implements PluginActivityPoint {
  @ApiProperty({
    type: Date,
    description:
      "The bucket's UTC-aligned start. The buckets holding the range's ends count whole, so the first may " +
      'start before the range does and the last may run past its end.',
  })
  at!: Date;

  @ApiProperty({ description: 'How many times the counter counted in the bucket' })
  count!: number;

  @ApiProperty({ description: 'Of those, how many failed' })
  errors!: number;

  @ApiProperty({ description: 'The summed duration of the counted calls, in milliseconds' })
  durationMsSum!: number;
}

class PluginActivitySeriesDto implements PluginActivitySeries {
  @ApiProperty({ enum: PluginActivityCounter, enumName: 'PluginActivityCounter' })
  counter!: PluginActivityCounter;

  @ApiProperty({
    description:
      'What the counter counted: a declared host, an event name, a driver operation, or a refusal reason. ' +
      'Never a household or user id.',
  })
  label!: string;

  @ApiProperty({
    type: [PluginActivityPointDto],
    description: 'Oldest first. A bucket with nothing counted is left out.',
  })
  points!: PluginActivityPointDto[];

  @ApiPropertyOptional({
    enum: PluginGrantScope,
    enumName: 'PluginGrantScope',
    description:
      'The kind of consent unit the series totals, on the server view only: every household is summed into ' +
      'one Household series and every user into one User series.',
  })
  scopeType?: PluginGrantScope;
}

/** One plugin's activity over a range. */
export class PluginActivityResponseDto implements PluginActivityReport {
  @ApiProperty({ type: PluginActivityPluginDto })
  plugin!: PluginActivityPluginDto;

  @ApiProperty({ type: Date, description: "The range's start as read, with its default filled in" })
  from!: Date;

  @ApiProperty({ type: Date, description: "The range's end as read, with its default filled in" })
  to!: Date;

  @ApiProperty({
    enum: PluginActivityResolution,
    enumName: 'PluginActivityResolution',
    description:
      `The bucket size read: Minute when the range starts within ${MINUTE_WINDOW_HOURS} hours, Hour within ` +
      `${HOUR_WINDOW_DAYS} days, else Day. It's the finest size still kept for the oldest point asked for.`,
  })
  resolution!: PluginActivityResolution;

  @ApiProperty({
    type: [PluginActivitySeriesDto],
    description: 'Sorted by counter, then label, then kind of consent unit',
  })
  series!: PluginActivitySeriesDto[];
}

/**
 * The envelope of each one-plugin activity read: `GET /plugins/:slug/activity`,
 * and the household's and the user's own under `/households/:householdId/plugins`
 * and `/users/me/plugins`.
 */
export class PluginActivityReadResponseDto {
  @ApiProperty({ type: PluginActivityResponseDto })
  activity!: PluginActivityResponseDto;
}

class PluginActivityDayTotalDto implements PluginActivityDayTotal {
  @ApiProperty({ enum: PluginActivityCounter, enumName: 'PluginActivityCounter' })
  counter!: PluginActivityCounter;

  @ApiProperty()
  count!: number;

  @ApiProperty()
  errors!: number;
}

/** One installed plugin in the plugin activity snapshot. */
export class PluginActivitySnapshotResponseDto implements PluginActivitySnapshotEntry {
  @ApiProperty({ type: PluginActivityPluginDto })
  plugin!: PluginActivityPluginDto;

  @ApiProperty({
    type: [PluginActivityDayTotalDto],
    description:
      'Every counter, each at 0 when nothing was counted, summed over every consent unit. Read from hourly ' +
      'buckets, so the day covers up to 25 hours.',
  })
  last24h!: PluginActivityDayTotalDto[];

  @ApiProperty({
    description:
      'True when the plugin runs with less than its plugin manifest offers: at least one feature is off on the ' +
      "Server unit, or its stored plugin manifest can't be read (manifestUnreadable true)",
  })
  degraded!: boolean;

  @ApiProperty({
    description:
      'Features off on the Server unit because a permission they need was refused, or is still waiting on a ' +
      "decision. 0 when the stored plugin manifest can't be read (manifestUnreadable true): the count is " +
      'unknown then, not none.',
  })
  disabledFeatureCount!: number;

  @ApiProperty({
    description:
      "This plugin's stored plugin manifest failed re-validation, as the plugin list marks it, so nothing " +
      "derived from it can be trusted and its features can't be counted. The plugin's id and slug come from " +
      'its row and are still accurate.',
  })
  manifestUnreadable!: boolean;
}

/** `GET /plugin-activity`'s envelope. */
export class PluginActivitySnapshotListResponseDto {
  @ApiProperty({ type: [PluginActivitySnapshotResponseDto], description: 'Sorted by slug' })
  plugins!: PluginActivitySnapshotResponseDto[];
}
