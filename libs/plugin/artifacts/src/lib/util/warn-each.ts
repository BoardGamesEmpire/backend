import type { Logger } from '@nestjs/common';

/** How many of one answer's skipped items get a line of their own. */
export const WARN_EACH_LIMIT = 10;

/**
 * Warns of each item, up to `WARN_EACH_LIMIT`, then once of how many more there
 * were. Whoever wrote the answer decides how many items it holds, and one read
 * every hour must not be able to fill the operator's disk (#1099).
 */
export const warnEach = <T>(
  logger: Pick<Logger, 'warn'>,
  items: readonly T[],
  lineOf: (item: T) => string,
  restOf: (count: number) => string,
): void => {
  for (const item of items.slice(0, WARN_EACH_LIMIT)) {
    logger.warn(lineOf(item));
  }

  if (items.length > WARN_EACH_LIMIT) {
    logger.warn(restOf(items.length - WARN_EACH_LIMIT));
  }
};
