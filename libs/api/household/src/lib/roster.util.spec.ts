import type { Prisma } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { MEMBER_SELECT } from './read-shapes';
import type { RosterRow } from './roster.util';
import { readRosters, ROSTER_ORDER, withRosters } from './roster.util';

/** The ceiling a service hands over, as a sentinel: what the helper does with it is the point. */
const WHERE = { id: 'sentinel-roster-where' } satisfies Prisma.HouseholdMemberWhereInput;

const member = (id: string, householdId: string) => ({ id, householdId }) as unknown as RosterRow;

/**
 * #1837. A household's roster is read under the `HouseholdMember` read
 * ceiling, in a top-level read of its own, never as an `include` on the
 * household read.
 */
describe('readRosters (#1837)', () => {
  let db: MockDatabaseService;

  beforeEach(() => {
    db = createMockDatabaseService();
    db.householdMember.findMany.mockResolvedValue([]);
  });

  it('reads the members under the ceiling it is given, in roster order', async () => {
    await readRosters(db as unknown as Prisma.TransactionClient, WHERE);

    expect(db.householdMember.findMany).toHaveBeenCalledWith({
      where: WHERE,
      select: MEMBER_SELECT,
      orderBy: ROSTER_ORDER,
    });
  });

  it('groups the members by household, keeping their order', async () => {
    db.householdMember.findMany.mockResolvedValue([
      member('m-1', 'h-1'),
      member('m-2', 'h-2'),
      member('m-3', 'h-1'),
    ] as never);

    const rosters = await readRosters(db as unknown as Prisma.TransactionClient, WHERE);

    expect(rosters.get('h-1')?.map(({ id }) => id)).toEqual(['m-1', 'm-3']);
    expect(rosters.get('h-2')?.map(({ id }) => id)).toEqual(['m-2']);
  });
});

describe('withRosters (#1837)', () => {
  it('gives each household its own roster, and [] where the read found none', () => {
    const rosters = new Map([['h-2', [member('m-2', 'h-2')]]]);

    const rows = withRosters([{ id: 'h-1' }, { id: 'h-2' }], rosters);

    expect(rows).toEqual([
      { id: 'h-1', members: [] },
      { id: 'h-2', members: [member('m-2', 'h-2')] },
    ]);
  });
});
