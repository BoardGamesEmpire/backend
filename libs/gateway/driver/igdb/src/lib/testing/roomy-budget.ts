import type { UpstreamBudget } from '@boardgamesempire/gateway-pacing';
import { createUpstreamBudget } from '@boardgamesempire/gateway-pacing';
import { IGDB_BUDGET } from '../igdb-budget';

/**
 * IGDB's budget with room for every query a spec makes, for specs that aren't
 * about pacing. A 429 still holds queries back (#1006).
 */
export const roomyBudget = (): UpstreamBudget =>
  createUpstreamBudget({
    ...IGDB_BUDGET,
    layers: [{ name: 'roomy', per: 'upstream', routes: '*', windows: [{ max: 1000, periodMs: 1000, liveReserve: 0 }] }],
  });
