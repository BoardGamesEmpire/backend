import type { QuotaPeriod } from '@bge/database';

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long each quota period is, counted back from now (#1934). */
export const QUOTA_PERIOD_MS: Readonly<Record<QuotaPeriod, number>> = {
  Day: DAY_MS,
  Week: 7 * DAY_MS,
  ThirtyDays: 30 * DAY_MS,
};
