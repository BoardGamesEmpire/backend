import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { readOwnerCopies } from './collection-row';

/** An owned copy row as `readOwnerCopies` selects it: only what the grouping reads is set. */
const copyRow = (id: string, entryId: string) => ({
  id,
  entryId,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  acquiredOn: null,
  acquiredOnPrecision: null,
  removedOn: null,
  removedOnPrecision: null,
  pricePaidAmount: null,
  pricePaidCurrency: null,
  currentValueAmount: null,
  currentValueCurrency: null,
});

/**
 * #1231. The owner's copies come back from one read, ordered, and are grouped
 * by entry. The grouping appends to each entry's list rather than copying it
 * per copy, and must keep the read's order within an entry.
 */
describe('readOwnerCopies (#1231)', () => {
  let db: MockDatabaseService;

  beforeEach(() => {
    db = createMockDatabaseService();
  });

  it("keeps each entry's copies in the order they were read, when entries interleave", async () => {
    db.collectionCopy.findMany.mockResolvedValue([
      copyRow('c-1', 'e-1'),
      copyRow('c-2', 'e-2'),
      copyRow('c-3', 'e-1'),
    ] as never);

    const byEntry = await readOwnerCopies(db as never, ['e-1', 'e-2'], 'user-1');

    expect(byEntry.get('e-1')?.map(({ id }) => id)).toEqual(['c-1', 'c-3']);
    expect(byEntry.get('e-2')?.map(({ id }) => id)).toEqual(['c-2']);
  });

  it('reads nothing for no entries', async () => {
    const byEntry = await readOwnerCopies(db as never, [], 'user-1');

    expect(byEntry.size).toBe(0);
    expect(db.collectionCopy.findMany).not.toHaveBeenCalled();
  });
});
