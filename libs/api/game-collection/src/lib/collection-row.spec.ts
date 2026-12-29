import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { readOwnerCopies } from './collection-row';

/** An owned copy row as `readOwnerCopies` selects it: only what the grouping reads is set. */
const copyRow = (id: string, entryId: string, productVersionId: string | null = null) => ({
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
  productVersionId,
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

  // The entry's owner sees the version whatever happened to it since, so it is
  // read by its id alone, and once for every copy that names it (#1573).
  it('reads the versions the copies name in one query, by id alone, and gives each copy its own', async () => {
    db.collectionCopy.findMany.mockResolvedValue([
      copyRow('c-1', 'e-1', 'v-1'),
      copyRow('c-2', 'e-1'),
      copyRow('c-3', 'e-2', 'v-1'),
    ] as never);
    db.product.findMany.mockResolvedValue([
      { id: 'v-1', title: 'Deluxe PDF', format: 'PDF', publishYear: 2024 },
    ] as never);

    const byEntry = await readOwnerCopies(db as never, ['e-1', 'e-2'], 'user-1');

    const version = { id: 'v-1', title: 'Deluxe PDF', format: 'PDF', publishYear: 2024 };
    expect(byEntry.get('e-1')?.map(({ productVersion }) => productVersion)).toEqual([version, null]);
    expect(byEntry.get('e-2')?.map(({ productVersion }) => productVersion)).toEqual([version]);
    expect(byEntry.get('e-1')?.[0]).not.toHaveProperty('productVersionId');
    expect(db.product.findMany).toHaveBeenCalledTimes(1);
    expect(db.product.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['v-1'] } } }));
  });

  it('reads nothing for no entries', async () => {
    const byEntry = await readOwnerCopies(db as never, [], 'user-1');

    expect(byEntry.size).toBe(0);
    expect(db.collectionCopy.findMany).not.toHaveBeenCalled();
  });
});
