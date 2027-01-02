import type { DatabaseService } from '@bge/database';
import { JobStatus } from '@bge/database';
import { IMPORT_TRANSACTION_OPTIONS } from '../constants/import-transaction.constants';
import type { PersistedJobResult, PersistedProductJobResult } from '../interfaces/import-job.interface';
import { completeImportJob } from './import-job-row';

const GAME: PersistedJobResult = { gameId: 'game-1', gameTitle: 'Catan', platformGames: [], thumbnail: null };
const PRODUCT: PersistedProductJobResult = { productId: 'product-1', productTitle: 'Player Handbook', thumbnail: null };

/** The delegates a completion can write through. */
const delegates = () => ({
  $queryRaw: jest.fn().mockResolvedValue([]),
  gameSource: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  job: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
  productSource: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
});

describe('completeImportJob (#2069)', () => {
  const source = { gatewayId: 'bgg', externalId: 'thing:1' };

  // Its own object, not `db`: a write outside the transaction would commit even
  // when the other one fails.
  let tx: ReturnType<typeof delegates>;
  let db: ReturnType<typeof delegates> & { $transaction: jest.Mock };

  beforeEach(() => {
    tx = delegates();
    db = { ...delegates(), $transaction: jest.fn((work: (client: unknown) => Promise<unknown>) => work(tx)) };
  });

  const complete = (result: PersistedJobResult | PersistedProductJobResult) =>
    completeImportJob(db as unknown as DatabaseService, 'job-1', result, source);

  // A link stored meanwhile takes the same lock, so it can't miss the claim.
  it("locks the game before it claims all of the game's links (#927)", async () => {
    await complete(GAME);

    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.gameSource.updateMany.mock.invocationCallOrder[0]);
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  describe.each([
    {
      kind: 'game',
      result: GAME,
      claimed: { gameId: 'game-1' },
      column: { gameId: 'game-1' },
      own: 'gameSource',
      other: 'productSource',
    },
    {
      kind: 'product',
      result: PRODUCT,
      claimed: { gatewayId: 'bgg', externalId: 'thing:1' },
      column: { productId: 'product-1' },
      own: 'productSource',
      other: 'gameSource',
    },
  ] as const)('for a $kind', ({ claimed, column, other, own, result }) => {
    it('completes an unfinished job and claims the announcement in one transaction', async () => {
      await expect(complete(result)).resolves.toEqual({ addedToCatalog: true, completed: true });

      expect(tx.job.updateMany).toHaveBeenCalledWith({
        where: { id: 'job-1', status: { in: [JobStatus.Pending, JobStatus.Running] } },
        data: { status: JobStatus.Completed, completedAt: expect.any(Date), result, ...column },
      });
      expect(tx[own].updateMany).toHaveBeenCalledWith({
        where: { ...claimed, announcedAt: null },
        data: { announcedAt: expect.any(Date) },
      });
      expect(tx[other].updateMany).not.toHaveBeenCalled();

      expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), IMPORT_TRANSACTION_OPTIONS);
      for (const outside of [db.job, db.gameSource, db.productSource]) {
        expect(outside.updateMany).not.toHaveBeenCalled();
      }
    });

    it('says it was not added when an import announced it before', async () => {
      tx[own].updateMany.mockResolvedValue({ count: 0 });

      await expect(complete(result)).resolves.toEqual({ addedToCatalog: false, completed: true });
    });

    // The announcement is left for the import that does complete.
    it('claims nothing for a job that already finished', async () => {
      tx.job.updateMany.mockResolvedValue({ count: 0 });

      await expect(complete(result)).resolves.toEqual({ addedToCatalog: false, completed: false });
      expect(tx[own].updateMany).not.toHaveBeenCalled();
    });

    it('fails when the claim does, so the job is not completed either', async () => {
      tx[own].updateMany.mockRejectedValue(new Error('db down'));

      await expect(complete(result)).rejects.toThrow('db down');
    });
  });
});
