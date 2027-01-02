/**
 * IGDB's limits held a query back: the budget had no room for it, or IGDB
 * answered 429 and did so again on the retry. Nothing is wrong, so the driver
 * answers the call throttled, with the wait, rather than failed (#1770, #1006).
 */
export class IgdbThrottledError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`IGDB's limits leave no room for a query for another ${retryAfterMs} ms`);
    this.name = 'IgdbThrottledError';
  }
}
