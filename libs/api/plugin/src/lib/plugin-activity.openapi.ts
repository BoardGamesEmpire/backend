import { PluginActivityResolution } from '@bge/database';
import type { PluginActivityRangeRefusal } from '@bge/plugin';
import { PLUGIN_ACTIVITY_RETENTION_MS } from '@bge/plugin';
import type { ApiResponseOptions } from '@nestjs/swagger';
import { Http } from '@status/codes';

/**
 * The OpenAPI text the three one-plugin activity reads share (#67): the
 * server's, the household's and the user's own. One copy, so the routes
 * can't come to describe one range rule three ways, and every number is
 * worked out from the retention the reader reads by.
 */

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** How far back a range may start, in days: the Day retention, the longest kept. */
export const PLUGIN_ACTIVITY_MAX_AGE_DAYS = PLUGIN_ACTIVITY_RETENTION_MS[PluginActivityResolution.Day] / DAY_MS;

/** How recent a range's start must be to read Minute buckets, in hours: the Minute retention. */
export const MINUTE_WINDOW_HOURS = PLUGIN_ACTIVITY_RETENTION_MS[PluginActivityResolution.Minute] / HOUR_MS;

/** How recent a range's start must be to read Hour buckets, in days: the Hour retention. */
export const HOUR_WINDOW_DAYS = PLUGIN_ACTIVITY_RETENTION_MS[PluginActivityResolution.Hour] / DAY_MS;

/**
 * Every reason a range is refused for (#67). A record rather than a list, so
 * a reason the reader gains fails to compile here until the docs name it.
 */
const RANGE_REFUSALS: Readonly<Record<PluginActivityRangeRefusal, true>> = {
  from_after_to: true,
  from_too_old: true,
  span_too_long: true,
  to_in_future: true,
};

/** The range, its defaults and its bucket size, as each activity read's description ends. */
export const PLUGIN_ACTIVITY_RANGE_DESCRIPTION =
  '`from` and `to` are ISO 8601 dates, or dates and times with their time zone, and default to the last 24 ' +
  `hours. The range may start at most ${PLUGIN_ACTIVITY_MAX_AGE_DAYS} days ago. The bucket size follows the ` +
  `oldest point asked for: minutes within ${MINUTE_WINDOW_HOURS} hours, hours within ${HOUR_WINDOW_DAYS} days, ` +
  'else days. The buckets holding each end count whole, so the first point may start before `from` and the ' +
  'last may run past `to`. An uninstalled plugin keeps its history and is still read.';

/** The 400 each activity read answers for a range it refuses. */
export const PLUGIN_ACTIVITY_RANGE_REFUSED_RESPONSE: ApiResponseOptions = {
  status: Http.BadRequest,
  description:
    `PLUGIN_ACTIVITY_RANGE: the range is refused, \`reason\` says why (${Object.keys(RANGE_REFUSALS).join(', ')}). ` +
    'Also a query that fails validation.',
};
