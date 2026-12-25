import { ResourceType } from '@bge/database';
import type { Actors } from '@bge/testing-e2e';
import { createActors, pollUntil } from '@bge/testing-e2e';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { createEnvelope } from './household-wire';

/**
 * A caller's `X-Correlation-Id` must not keep a change out of the audit log
 * (#1942). The audit entry's correlation id sits in an indexed column, and
 * PostgreSQL refuses an index entry over about 2.7 KB, so a long random header
 * used to fail the insert while the change itself stood.
 *
 * A household create stands in for any audited change. The listener writes the
 * entry after the request has answered, so the entry is polled for.
 */
describe('audit entry of a change sent with an oversized X-Correlation-Id (#1942)', () => {
  const baseUrl = requireBaseUrl(process.env);

  /** How long the audit listener may take to write an entry after the request has answered. */
  const AUDIT_ENTRY_LANDS_MS = 5_000;

  /** The form of a correlation id the server makes. */
  const GENERATED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  it('records the change with a correlation id the server made', async () => {
    const founder = await actors.user();
    // Random bytes in base64: 4 KB that compresses to well over the index limit.
    const oversized = randomBytes(3072).toString('base64');

    const { household } = createEnvelope(
      await request(baseUrl)
        .post('/api/households')
        .set({ ...founder.headers, 'x-correlation-id': oversized })
        .send({ name: 'Audited despite its header', clientRequestId: `e2e-key-${randomUUID()}` })
        .expect(201),
      'POST /api/households',
    );

    const entry = await pollUntil(
      async () =>
        (await db.client.auditLog.findFirst({
          where: { subject: ResourceType.Household, subjectId: household.id, event: 'household.created' },
        })) ?? undefined,
      { description: `the household.created audit entry for ${household.id}`, timeoutMs: AUDIT_ENTRY_LANDS_MS },
    );

    expect(entry.correlationId).toMatch(GENERATED_UUID);
  });
});
