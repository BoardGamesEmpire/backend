import { randomUUID } from 'node:crypto';
import { useCoordinator } from '../support/coordinator';
import { clearPluginRows, usePluginsRoot } from '../support/plugin-on-disk';
import { useTestDatabase } from '../support/test-db';

/**
 * Starting an import through the built coordinator, over a real Postgres and
 * Redis (#122, #900). No worker runs here, so the jobs it queues stay as it
 * wrote them. The unit spec covers each repeat it tells apart; this shows the
 * unique key does its part when two sends arrive together.
 */
describe('starting an import through the coordinator', () => {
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

  const twoGames = [
    { gatewayId: 'gateway-1', externalId: '13', expansionExternalIds: ['926'] },
    { gatewayId: 'gateway-2', externalId: '13' },
  ];

  it('starts one batch with a job for each game, at two DataGateways (#122)', async () => {
    const userId = await newUser();
    const correlationId = randomUUID();

    const reply = await coordinator().service.startGameImport({ correlationId, games: twoGames, userId });

    expect(reply.refusalReason).toBeUndefined();
    expect(reply.jobs.map(({ externalId, gatewayId }) => ({ externalId, gatewayId }))).toEqual([
      { externalId: '13', gatewayId: 'gateway-1' },
      { externalId: '13', gatewayId: 'gateway-2' },
    ]);
    const batch = await db().importBatch.findUniqueOrThrow({
      where: { id: reply.batchId },
      include: { jobs: { select: { id: true, parentJobId: true, status: true } } },
    });
    expect(batch).toMatchObject({ clientRequestId: correlationId, correlationId, userId });
    expect(batch.jobs.map((job) => job.id).sort()).toEqual(reply.jobs.map((job) => job.jobId).sort());
    expect(batch.jobs.every((job) => job.parentJobId === null && job.status === 'Pending')).toBe(true);
  });

  it('starts one batch for the same request sent several times at once, and answers each send with it (#900)', async () => {
    const userId = await newUser();
    const request = { correlationId: randomUUID(), games: twoGames, userId };

    const replies = await Promise.all(Array.from({ length: 5 }, () => coordinator().service.startGameImport(request)));

    for (const reply of replies) {
      expect(reply).toEqual(replies[0]);
    }

    expect(await db().importBatch.count({ where: { userId } })).toBe(1);
    expect(await db().job.count({ where: { userId } })).toBe(2);
  });

  // What a coordinator that stopped between the two leaves behind.
  it('queues a batch that was written and never queued, when the request is sent again (#900)', async () => {
    const request = { correlationId: randomUUID(), games: twoGames, userId: await newUser() };
    const first = await coordinator().service.startGameImport(request);
    const { queuedAt } = await db().importBatch.findUniqueOrThrow({ where: { id: first.batchId } });
    expect(queuedAt).not.toBeNull();
    await db().importBatch.update({ where: { id: first.batchId }, data: { queuedAt: null } });

    const second = await coordinator().service.startGameImport(request);

    expect(second).toEqual(first);
    const batch = await db().importBatch.findUniqueOrThrow({ where: { id: first.batchId } });
    expect(batch.queuedAt).not.toBeNull();
  });

  it('refuses the same correlation id for other games, and starts nothing (#900)', async () => {
    const userId = await newUser();
    const correlationId = randomUUID();
    await coordinator().service.startGameImport({ correlationId, games: twoGames, userId });

    const reply = await coordinator().service.startGameImport({ correlationId, games: [twoGames[0]], userId });

    expect(reply).toMatchObject({ batchId: '', jobs: [], refusalReason: 'CORRELATION_ID_REUSED' });
    expect(await db().importBatch.count({ where: { userId } })).toBe(1);
  });

  // What a caller built against another version of the request reads as here.
  it('fails for a request that names no game, and leaves its correlation id free (#122)', async () => {
    const userId = await newUser();
    const correlationId = randomUUID();

    await expect(coordinator().service.startGameImport({ correlationId, games: [], userId })).rejects.toThrow();
    expect(await db().importBatch.count({ where: { userId } })).toBe(0);

    const reply = await coordinator().service.startGameImport({ correlationId, games: twoGames, userId });
    expect(reply.refusalReason).toBeUndefined();
    expect(reply.jobs).toHaveLength(2);
  });

  it("starts another user's import under the same correlation id", async () => {
    const correlationId = randomUUID();
    const [first, second] = await Promise.all([newUser(), newUser()]);

    const one = await coordinator().service.startGameImport({ correlationId, games: twoGames, userId: first });
    const other = await coordinator().service.startGameImport({ correlationId, games: twoGames, userId: second });

    expect(other.refusalReason).toBeUndefined();
    expect(other.batchId).not.toBe(one.batchId);
  });
});
