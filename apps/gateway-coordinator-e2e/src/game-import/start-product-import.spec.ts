import { randomUUID } from 'node:crypto';
import { useCoordinator } from '../support/coordinator';
import { clearPluginRows, usePluginsRoot } from '../support/plugin-on-disk';
import { useTestDatabase } from '../support/test-db';

/**
 * Starting a product import through the built coordinator, over a real Postgres
 * and Redis (#1576). No worker runs here, so the jobs it queues stay as it wrote
 * them. A game import's batch machinery is the same, so
 * `start-game-import.spec.ts` covers what it does on a repeat.
 */
describe('starting a product import through the coordinator', () => {
  const db = useTestDatabase();
  const pluginsRoot = usePluginsRoot();

  beforeAll(async () => {
    await clearPluginRows(db());
  });

  const coordinator = useCoordinator({ pluginsRoot });

  const newUser = async (): Promise<string> => {
    const name = `importer-${randomUUID()}`;
    const { id } = await db().user.create({
      data: { email: `${name}@example.test`, username: name },
      select: { id: true },
    });

    return id;
  };

  const twoProducts = [
    { gatewayId: 'gateway-1', externalId: 'thing:13' },
    { gatewayId: 'gateway-2', externalId: 'thing:13' },
  ];

  it('starts one batch with a product job for each product (#1576)', async () => {
    const userId = await newUser();
    const correlationId = randomUUID();

    const reply = await coordinator().service.startProductImport({ correlationId, products: twoProducts, userId });

    expect(reply.refusalReason).toBeUndefined();
    expect(reply.jobs.map(({ externalId, gatewayId }) => ({ externalId, gatewayId }))).toEqual(twoProducts);
    const batch = await db().importBatch.findUniqueOrThrow({
      where: { id: reply.batchId },
      include: { jobs: { select: { id: true, type: true, status: true } } },
    });
    expect(batch).toMatchObject({ clientRequestId: correlationId, correlationId, userId });
    expect(batch.queuedAt).not.toBeNull();
    expect(batch.jobs.map((job) => job.id).sort()).toEqual(reply.jobs.map((job) => job.jobId).sort());
    expect(batch.jobs.map((job) => [job.type, job.status])).toEqual([
      ['ProductImport', 'Pending'],
      ['ProductImport', 'Pending'],
    ]);
  });

  it('answers a request sent again with the first batch, and refuses other products (#900)', async () => {
    const userId = await newUser();
    const request = { correlationId: randomUUID(), products: twoProducts, userId };
    const first = await coordinator().service.startProductImport(request);

    await expect(coordinator().service.startProductImport(request)).resolves.toEqual(first);
    await expect(
      coordinator().service.startProductImport({ ...request, products: [twoProducts[0]] }),
    ).resolves.toMatchObject({ batchId: '', jobs: [], refusalReason: 'CORRELATION_ID_REUSED' });
    expect(await db().importBatch.count({ where: { userId } })).toBe(1);
  });

  it('refuses a correlation id a game import used (#1576)', async () => {
    const userId = await newUser();
    const correlationId = randomUUID();
    await coordinator().service.startGameImport({
      correlationId,
      games: [{ gatewayId: 'gateway-1', externalId: 'thing:13' }],
      userId,
    });

    await expect(
      coordinator().service.startProductImport({ correlationId, products: [twoProducts[0]], userId }),
    ).resolves.toMatchObject({ jobs: [], refusalReason: 'CORRELATION_ID_REUSED' });
  });
});
