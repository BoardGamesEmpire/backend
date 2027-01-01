/**
 * How a write's 400 names the two states of its event that refuse planning
 * (`assertEventTakesPlanning`), for the API docs (#956). Written to stand
 * first in the response's description, before the write's own reasons.
 */
export const EVENT_TAKES_NO_PLANNING_DESCRIPTION =
  'The event is cancelled (code EVENT_CANCELLED) or archived (code EVENT_ARCHIVED)';

/** How a write that a cancelled event still takes names the archive that refuses it, for the API docs (#956). */
export const EVENT_ARCHIVED_DESCRIPTION = 'The event is archived (code EVENT_ARCHIVED)';
