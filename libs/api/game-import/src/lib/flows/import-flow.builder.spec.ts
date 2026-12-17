import { InitiatorType } from '@bge/database';
import type { JobActorMeta } from '@bge/queue-actor-context';
import { BACKGROUND_JOB_PRIORITY } from '../constants/queue.constants';
import type { ExpansionImportJobPayload, GameImportJobPayload } from '../interfaces/import-job.interface';
import { ImportJobOrigin } from '../interfaces/import-job.interface';
import { buildBaseFlow, buildExpansionFlow } from './import-flow.builder';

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

const expansionPayload: ExpansionImportJobPayload = {
  ...payload,
  origin: ImportJobOrigin.ChosenExpansion,
  requestedExternalId: 'ext-base',
};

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
