import { Action, DatabaseService, JobStatus, JobType, ResourceType } from '@bge/database';
import { GameImportStatusService } from '@bge/game-import';
import { AbilityFactory, AbilityService, PermissionsService, ScopeComposer } from '@bge/permissions';
import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import { expectErrorEnvelope } from '../support/error-envelope';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase, requireDatabaseUrl } from '../support/test-db';
import { batchEnvelope, listBatchesEnvelope } from './import-wire';

/**
 * Which import jobs the import status routes answer with, over the real
 * routes (#515).
 *
 * For a session nothing changed: the `Job` ceiling admits every import job,
 * and the list already named the acting user. What changed is an API key. A
 * key scoped to one job used to list every batch its owner had run, with a raw
 * SQL `total` no ceiling could reach, and read any batch by id. Now the list
 * and its `total` cover only the batches the key may read a job of, each with
 * only the jobs it may read, and a batch it may read none of is 404 (#411).
 *
 * The jobs are arranged directly: an import runs through the coordinator and
 * its workers, and none of that is under test.
 */
describe('import status read scope', () => {
  const baseUrl = requireBaseUrl(process.env);
  const IMPORTS_PATH = '/api/games/import';

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const listImports = (caller: Caller) => request(baseUrl).get(IMPORTS_PATH).set(caller.headers);

  const readBatch = (caller: Caller, batchId: string) =>
    request(baseUrl).get(`${IMPORTS_PATH}/${batchId}`).set(caller.headers);

  /** An import batch with no jobs yet, started at `createdAt`. */
  const batch = async (userId: string, createdAt: Date): Promise<string> => {
    const { id } = await db.client.importBatch.create({
      data: { correlationId: randomUUID(), userId, createdAt },
      select: { id: true },
    });

    return id;
  };

  const job = (userId: string, batchId: string, createdAt: Date, parentJobId: string | null = null) =>
    db.client.job.create({
      data: {
        type: JobType.GameImport,
        status: JobStatus.Completed,
        userId,
        batchId,
        parentJobId,
        createdAt,
        payload: { externalId: randomUUID() },
      },
      select: { id: true },
    });

  /**
   * Two batches. The first started earlier but has an expansion created after
   * the second started, which is how a batch looks once its base job has run
   * and spawned its expansions.
   */
  const arrangeBatches = async (userId: string) => {
    const startedAt = Date.now() - 60 * 60 * 1_000;
    const first = await batch(userId, new Date(startedAt));
    const second = await batch(userId, new Date(startedAt + 60_000));

    const firstBase = await job(userId, first, new Date(startedAt));
    const secondBase = await job(userId, second, new Date(startedAt + 60_000));
    const expansion = await job(userId, first, new Date(startedAt + 120_000), firstBase.id);

    return { first, second, firstBase: firstBase.id, secondBase: secondBase.id, expansion: expansion.id };
  };

  it("lists its owner every batch, by when each started, with all of its jobs, and no one else's", async () => {
    const [owner, stranger] = await Promise.all([actors.user(), actors.user()]);
    const batches = await arrangeBatches(owner.user.id);
    const strangers = await arrangeBatches(stranger.user.id);

    // The control: a session's ceiling admits every import job, so the owner
    // reads a stranger's batch by id. Only the list's own scope names the
    // acting user, and it alone keeps the stranger's batches off the page.
    batchEnvelope(
      await readBatch(owner, strangers.second).expect(200),
      "GET /api/games/import/:batchId for a stranger's batch",
    );

    const page = listBatchesEnvelope(await listImports(owner).expect(200), 'GET /api/games/import as its owner');

    // By start: the second batch first, although the first holds the newest job.
    expect(page.batches.map((each) => each.batchId)).toEqual([batches.second, batches.first]);
    expect(page.total).toBe(2);
    expect(page.batches[1].jobs.map((each) => each.jobId).sort()).toEqual(
      [batches.firstBase, batches.expansion].sort(),
    );
  });

  // A batch used to list by its one job with no parent, so one of three
  // requested games would have listed three times (#122).
  it('lists a batch of three requested games once, with all three jobs', async () => {
    const owner = await actors.user();
    const startedAt = new Date();
    const batchId = await batch(owner.user.id, startedAt);
    const jobs = await Promise.all([1, 2, 3].map(() => job(owner.user.id, batchId, startedAt)));

    const page = listBatchesEnvelope(await listImports(owner).expect(200), 'GET /api/games/import for three games');

    expect(page.batches.map((each) => each.batchId)).toEqual([batchId]);
    expect(page.batches[0].jobs.map((each) => each.jobId).sort()).toEqual(jobs.map((each) => each.id).sort());
    expect(page.total).toBe(1);
  });

  // Deleting a job deletes the games it added, so here the batch has no jobs
  // left. It is not listed as an import of nothing.
  it('drops a batch whose jobs are all deleted', async () => {
    const owner = await actors.user();
    const batches = await arrangeBatches(owner.user.id);
    await job(owner.user.id, batches.first, new Date(), batches.firstBase);

    await db.client.job.delete({ where: { id: batches.firstBase } });

    const page = listBatchesEnvelope(
      await listImports(owner).expect(200),
      'GET /api/games/import after a base job is deleted',
    );

    expect(page.batches.map((each) => each.batchId)).toEqual([batches.second]);
    expect(page.total).toBe(1);
  });

  // The key reads the batch by id, so the list shows it too (#411).
  it('lists a key scoped to one expansion its batch, with only that job, and counts one', async () => {
    const owner = await actors.user();
    const batches = await arrangeBatches(owner.user.id);
    const key = await mintApiKey(baseUrl, db.client, owner, {
      slugs: ['read:job'],
      resourceType: ResourceType.Job,
      resourceId: batches.expansion,
    });

    const page = listBatchesEnvelope(
      await listImports(key).expect(200),
      'GET /api/games/import with a key scoped to an expansion',
    );

    expect(page.batches.map((each) => each.batchId)).toEqual([batches.first]);
    expect(page.batches[0].jobs.map((each) => each.jobId)).toEqual([batches.expansion]);
    expect(page.total).toBe(1);
  });

  /**
   * A ceiling that admits nothing is CASL's empty `OR`, and Prisma drops one
   * nested in `AND`, which would list every batch. Only the CASL extension on
   * the app's own client puts it back. The route's guard refuses such an actor
   * before the read, so this runs the service itself on that client.
   */
  it('lists nothing for an actor whose ceiling admits no job (#411)', async () => {
    const owner = await actors.user();
    await arrangeBatches(owner.user.id);
    const api = new DatabaseService({ getOrThrow: () => requireDatabaseUrl(), get: () => undefined } as never);

    const listUnder = (conditions: object[]) => {
      const ability = { getActingUserId: () => owner.user.id, getCurrentResourceConditions: () => conditions } as never;
      const service = new GameImportStatusService(api, ability, new ScopeComposer(ability));

      return service.listBatchesForUser({ pageSize: 20, skip: 0 } as never);
    };

    try {
      // The control: with nothing narrowing it, the same read lists both.
      expect((await listUnder([{}])).total).toBe(2);
      expect(await listUnder([{ OR: [] }])).toEqual({ rows: [], total: 0 });
    } finally {
      await api.onApplicationShutdown();
    }
  });

  it('lists a key scoped to one base job only that batch, with only that job, and counts one', async () => {
    const owner = await actors.user();
    const batches = await arrangeBatches(owner.user.id);
    const key = await mintApiKey(baseUrl, db.client, owner, {
      slugs: ['read:job'],
      resourceType: ResourceType.Job,
      resourceId: batches.firstBase,
    });

    const page = listBatchesEnvelope(await listImports(key).expect(200), 'GET /api/games/import with a scoped key');

    expect(page.batches.map((each) => each.batchId)).toEqual([batches.first]);
    expect(page.batches[0].jobs.map((each) => each.jobId)).toEqual([batches.firstBase]);
    expect(page.total).toBe(1);
  });

  it('answers a scoped key 404 for a batch it may read none of', async () => {
    const owner = await actors.user();
    const batches = await arrangeBatches(owner.user.id);
    const key = await mintApiKey(baseUrl, db.client, owner, {
      slugs: ['read:job'],
      resourceType: ResourceType.Job,
      resourceId: batches.firstBase,
    });

    // The control: the batch exists, and its owner's session reads it.
    batchEnvelope(await readBatch(owner, batches.second).expect(200), 'GET /api/games/import/:batchId as its owner');

    const scoped = batchEnvelope(
      await readBatch(key, batches.first).expect(200),
      'GET /api/games/import/:batchId with a scoped key',
    );
    expect(scoped.jobs.map((each) => each.jobId)).toEqual([batches.firstBase]);

    await readBatch(key, batches.second).expect(404);
  });

  // No route lists a product import job until the status service reads them, so
  // the seeded rule is asked directly: the clause a query runs under, for a user
  // holding `User` and nothing else (#1576).
  it('lets every user read a product import job, and no job of another type (#1576)', async () => {
    const [reader, owner] = await Promise.all([actors.user(), actors.user()]);
    const batchId = await batch(owner.user.id, new Date());
    const jobOfType = async (type: JobType) =>
      (await db.client.job.create({ data: { type, userId: owner.user.id, batchId }, select: { id: true } })).id;

    const gameImport = await jobOfType(JobType.GameImport);
    const productImport = await jobOfType(JobType.ProductImport);
    await jobOfType(JobType.GatewaySeed);

    // The graph read the server makes, uncached. No request is running, so
    // what the service reads from one is never reached.
    const abilities = new AbilityService(
      {} as never,
      {} as never,
      new PermissionsService(db.client as unknown as DatabaseService, {} as never, {} as never),
      new AbilityFactory(),
    );
    const ability = (await abilities.loadFreshUserAbilities([reader.user.id])).get(reader.user.id);
    if (!ability) {
      throw new Error(`No ability for user ${reader.user.id}`);
    }

    // The clause is the whole `where`: nested in an `AND`, this client would
    // drop a deny-all and every job would match.
    const [clause] = abilities.getResourceConditionsForAbilities([ability], ResourceType.Job, Action.read);
    const found = await db.client.job.findMany({ where: clause, select: { id: true } });

    expect(found.map(({ id }) => id).sort()).toEqual([gameImport, productImport].sort());
  });

  // The pipe's own text says "uuid is expected", which names a format; the
  // refusal carries a code and plain copy instead (#1606).
  it("answers a malformed batch id with a coded 400 and none of the pipe's text", async () => {
    const user = await actors.user();

    const response = await readBatch(user, 'not-a-uuid');

    expectErrorEnvelope(response, { status: 400, code: 'IMPORT_BATCH_ID_INVALID' });
    expect(response.body.message).toBe("This isn't an import's id. Check the address, or update the app");
    expect(response.text).not.toContain('uuid is expected');
  });
});
