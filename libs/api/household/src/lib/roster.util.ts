import type { Prisma } from '@bge/database';
import { MEMBER_SELECT } from './read-shapes';

/** A member as a household read serves them, in {@link MEMBER_SELECT}'s shape. */
export type RosterRow = Prisma.HouseholdMemberGetPayload<{ select: typeof MEMBER_SELECT }>;

/**
 * A roster's order: who joined first, then by id so the order holds between
 * requests. The `include` this read replaced named none.
 */
export const ROSTER_ORDER = [
  { createdAt: 'asc' },
  { id: 'asc' },
] as const satisfies Prisma.HouseholdMemberOrderByWithRelationInput[];

/**
 * The rosters a household read serves, by household id (#1837). A household
 * with no member the actor may read has no entry.
 *
 * `where` is the `HouseholdMember` read ceiling, composed by the caller and
 * bound to the households it read. It goes in this read's top-level `where`,
 * the one place a deny-all ceiling is enforced (#559). Embedded in the
 * household read, the roster went to whoever could read the household, such
 * as an API key scoped to households with no read on its members.
 */
export async function readRosters(
  client: Pick<Prisma.TransactionClient, 'householdMember'>,
  where: Prisma.HouseholdMemberWhereInput,
): Promise<ReadonlyMap<string, RosterRow[]>> {
  const members = await client.householdMember.findMany({
    where,
    select: MEMBER_SELECT,
    orderBy: [...ROSTER_ORDER],
  });

  const rosters = new Map<string, RosterRow[]>();

  for (const member of members) {
    const roster = rosters.get(member.householdId);
    if (roster) {
      roster.push(member);
    } else {
      rosters.set(member.householdId, [member]);
    }
  }

  return rosters;
}

/** Each household with its roster from {@link readRosters}: `[]` where the actor may read no member. */
export function withRosters<T extends { id: string }>(
  rows: readonly T[],
  rosters: ReadonlyMap<string, RosterRow[]>,
): (T & { members: RosterRow[] })[] {
  return rows.map((row) => ({ ...row, members: rosters.get(row.id) ?? [] }));
}
