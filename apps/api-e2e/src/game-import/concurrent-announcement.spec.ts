import type { DatabaseService } from '@bge/database';
import { AuthType, InitiatorType, JobStatus, JobType, ProductKind } from '@bge/database';
import { completeImportJob } from '@bge/game-import';
import { randomUUID } from 'node:crypto';
import { expectBackendsQueuedBehind, withBarrier } from '../support/lock-barrier';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';

/**
 * Two imports of one game, or one product, that complete at the same moment,
 * against Postgres (#2069).
 *
 * One worker takes its import jobs in turn, so a queue never makes two meet. A
 * server running several workers does. Here both are held at the DataGateway
 * link's row, each with its job already marked Completed, and let go together.
 */
describe('two imports that complete at once (#2069)', () => {
  const EXTERNAL_ID = 'thing:1';

  let db: TestDatabase;
  let gatewayId: string;

  beforeAll(() => {
    db = createTestDatabase();
  });

  beforeEach(async () => {
    ({ id: gatewayId } = await db.client.dataGateway.create({
      data: {
        name: `gateway-${randomUUID()}`,
        enabled: false,
        connectionUrl: 'localhost',
        connectionPort: 50099,
        authType: AuthType.None,
      },
      select: { id: true },
    }));
  });

  afterAll(async () => {
    await db.close();
  });

  /** A job of its own import batch, already running. */
  const runningJob = async (type: JobType) => {
    const { id: batchId } = await db.client.importBatch.create({
      data: { correlationId: randomUUID() },
      select: { id: true },
    });

    const { id } = await db.client.job.create({
      data: { type, status: JobStatus.Running, initiatorType: InitiatorType.System, batchId, payload: {} },
      select: { id: true },
    });

    return id;
  };

  const source = () => ({ create: { gatewayId, externalId: EXTERNAL_ID } });

  const arrangeGame = async () => {
    const { id } = await db.client.game.create({
      data: { title: 'Catan', gameSources: source() },
      select: { id: true },
    });

    return { gameId: id, gameTitle: 'Catan', platformGames: [], thumbnail: null };
  };

  const arrangeProduct = async () => {
    const { id } = await db.client.product.create({
      data: { title: 'Player Handbook', kind: ProductKind.Book, sources: source() },
      select: { id: true },
    });

    return { productId: id, productTitle: 'Player Handbook', thumbnail: null };
  };

  it.each([
    { kind: 'game', arrange: arrangeGame, table: 'game_sources', type: JobType.GameImport },
    { kind: 'product', arrange: arrangeProduct, table: 'product_sources', type: JobType.ProductImport },
  ])('lets one of them announce the $kind, and completes both', async ({ arrange, table, type }) => {
    const result = await arrange();
    const jobIds = [await runningJob(type), await runningJob(type)];

    const outcomes = await withBarrier(async (barrier) => {
      const { holder } = barrier;
      await holder.begin();
      await holder.query(`SELECT id FROM ${table} WHERE gateway_id = $1 FOR UPDATE`, [gatewayId]);

      const completions = Promise.all(
        jobIds.map((jobId) =>
          completeImportJob(db.client as unknown as DatabaseService, jobId, result, {
            gatewayId,
            externalId: EXTERNAL_ID,
          }),
        ),
      );
      await expectBackendsQueuedBehind(barrier, {
        heldBy: holder.pid,
        count: 2,
        description: 'both imports’ claims of the announcement',
      });
      await holder.commit();

      return completions;
    });

    expect(outcomes.map(({ completed }) => completed)).toEqual([true, true]);
    expect(outcomes.map(({ addedToCatalog }) => addedToCatalog).sort()).toEqual([false, true]);
    expect(await db.client.job.count({ where: { id: { in: jobIds }, status: JobStatus.Completed } })).toBe(2);
  });
});
