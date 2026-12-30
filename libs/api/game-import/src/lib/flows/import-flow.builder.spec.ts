import { InitiatorType } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { BACKGROUND_JOB_PRIORITY, JobNames, QueueNames } from '../constants/queue.constants';
import type { GameImportJobPayload, ProductImportJobPayload } from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import { buildBaseFlow, buildExpansionFlow, buildProductFlow, FETCH_JOB_OPTS } from './import-flow.builder';

const meta: JobActorMeta = { actor: { kind: 'user', userId: 'user-7' }, correlationId: 'corr-1' };

const payload: GameImportJobPayload = {
  jobId: 'job-1',
  batchId: 'batch-1',
  correlationId: 'corr-1',
  gatewayId: 'bgg',
  externalId: 'ext-1',
  initiatorType: InitiatorType.User,
  userId: 'user-7',
  origin: ImportJobOrigin.Requested,
};

const expansionPayload: GameImportJobPayload = { ...payload, origin: ImportJobOrigin.ChosenExpansion };

/**
 * A background job runs after the ones a user started. BullMQ runs a job with
 * no priority before any prioritized job, so a user-started job sets none, and
 * a background one sets the same priority on both nodes (#928).
 */
describe('import flow priority (#928)', () => {
  it.each([
    ['base', () => buildBaseFlow({ ...payload, background: true }, meta)],
    ['expansion', () => buildExpansionFlow({ ...expansionPayload, background: true }, meta)],
  ])('gives a background %s flow the background priority on its import and fetch nodes', (_name, build) => {
    const flow = build();

    expect(flow.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
    expect(flow.children?.[0]?.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
  });

  it.each([
    ['base', () => buildBaseFlow(payload, meta)],
    ['base, with background false', () => buildBaseFlow({ ...payload, background: false }, meta)],
    ['expansion', () => buildExpansionFlow(expansionPayload, meta)],
  ])('sets no priority on a user-started %s flow, not even 0', (_name, build) => {
    const flow = build();

    expect(flow.opts).not.toHaveProperty('priority');
    expect(flow.children?.[0]?.opts).not.toHaveProperty('priority');
  });

  it('keeps the job ids and the fetch node’s retry options on a background flow', () => {
    const flow = buildBaseFlow({ ...payload, background: true }, meta);

    expect(flow.opts?.jobId).toBe('job-1');
    expect(flow.children?.[0]?.opts).toMatchObject({ jobId: 'job-1', attempts: 3, failParentOnFailure: true });
  });

  it('carries the background flag in both nodes’ payloads, so the fetch node and the import node agree', () => {
    const flow = buildBaseFlow({ ...payload, background: true }, meta);

    expect(flow.data).toMatchObject({ background: true });
    expect(flow.children?.[0]?.data).toMatchObject({ background: true });
  });
});

describe('buildProductFlow (#1576)', () => {
  const productPayload: ProductImportJobPayload = { ...payload, externalId: 'thing:99' };

  it('builds a product.import parent over its product.fetch child, on the import queues', () => {
    const flow = buildProductFlow(productPayload, meta);

    expect(flow).toMatchObject({ name: JobNames.ProductImport, queueName: QueueNames.GamesImport });
    expect(flow.opts?.jobId).toBe('job-1');
    expect(flow.opts).not.toHaveProperty('attempts');
    expect(flow.children).toEqual([
      expect.objectContaining({
        name: JobNames.ProductFetch,
        queueName: QueueNames.GatewayFetch,
        opts: { jobId: 'job-1', ...FETCH_JOB_OPTS },
      }),
    ]);
  });

  it('gives a background product flow the background priority on both nodes', () => {
    const flow = buildProductFlow({ ...productPayload, background: true }, meta);

    expect(flow.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
    expect(flow.children?.[0]?.opts?.priority).toBe(BACKGROUND_JOB_PRIORITY);
  });
});
