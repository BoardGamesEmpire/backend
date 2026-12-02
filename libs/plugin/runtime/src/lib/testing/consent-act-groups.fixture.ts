import type { MockDatabaseService } from '@bge/testing';

/** One plugin's row of the consent-act `groupBy` the lists and the feature state read (#1153). */
export interface ConsentActGroup {
  readonly decidedAt: Date;
  readonly pluginId: string;
}

/**
 * Answers the next `pluginConsentAct.groupBy` reads with these groups, shaped
 * as Prisma returns them. The mock database types `groupBy` as Prisma's
 * generic signature, which has no `mockResolvedValue`, so the one cast lives
 * here instead of in every spec. An empty list is the usual case: no consent
 * act recorded.
 */
export function mockConsentActGroups(db: MockDatabaseService, groups: readonly ConsentActGroup[] = []): void {
  const groupBy = db.pluginConsentAct.groupBy as unknown as { mockResolvedValue(rows: unknown): unknown };

  groupBy.mockResolvedValue(groups.map(({ pluginId, decidedAt }) => ({ pluginId, _max: { decidedAt } })));
}
