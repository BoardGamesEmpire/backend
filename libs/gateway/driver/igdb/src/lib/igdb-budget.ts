import type { BudgetConfig } from '@boardgamesempire/gateway-pacing';

/**
 * The limits IGDB publishes, 4 requests a second and 8 open at once, with
 * part of each kept for live calls (#1006).
 *
 * The window has a margin of 100 ms, since queries can arrive closer together
 * than they were sent. A live call waits 5 seconds at most, its retry
 * included, which leaves a search time to answer inside the 15 seconds the API
 * gives it.
 *
 * @see https://api-docs.igdb.com/#rate-limits
 */
export const IGDB_BUDGET: BudgetConfig = {
  layers: [
    {
      name: 'igdb',
      per: 'upstream',
      routes: '*',
      windows: [{ max: 4, periodMs: 1000, marginMs: 100, liveReserve: 1 }],
      inFlight: { max: 8, liveReserve: 2 },
    },
  ],
  maxLiveWaitMs: 5000,
};
