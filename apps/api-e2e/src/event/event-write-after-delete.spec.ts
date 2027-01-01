import type { Actors } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { auditRowsDuring } from './event-audit';
import { EVENTS_PATH } from './event-request';
import type { ArrangedWrites } from './event-write-cases';
import { createEventWriteCases } from './event-write-cases';

/**
 * Every write beneath an event refuses a deleted event, and one whose
 * household is deleted, with the 404 its read gives, and writes nothing
 * (#1065).
 *
 * Twelve of these routes never checked the event, and eight checked it before
 * the write without a lock; the barrier tests in `event-delete-race.spec.ts`
 * cover the race that left open. Each case arranges an event where the write
 * goes through: the controls send each write to the same arrangement left
 * live, and it answers 2xx. So a write that answers 404 after the delete was
 * refused for the delete and nothing else.
 *
 * Nothing beneath the event changes: each row is read before and after, and
 * compared whole, and the host's audit rows are counted
 * (`auditRowsDuring`).
 */
describe('writes beneath a deleted event (#1065)', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const { arrange, rowsBeneath, writes } = createEventWriteCases({ actors: () => actors, baseUrl, db: () => db });

  type Delete = 'the event' | 'its household';

  /** The event arranged to be deleted, in a household when its household is what goes. */
  const arrangeFor = (deleted: Delete) => arrange({ inHousehold: deleted === 'its household' });

  const deleteIt = async (deleted: Delete, { host, eventId, householdId }: ArrangedWrites) => {
    if (deleted === 'the event') {
      await request(baseUrl).delete(`${EVENTS_PATH}/${eventId}`).set(host.headers).expect(200);

      return;
    }

    await request(baseUrl).delete(`/api/households/${householdId}`).set(host.headers).expect(200);
  };

  const cases = (['the event', 'its household'] as const).flatMap((deleted) =>
    writes.map((write) => ({ ...write, deleted })),
  );

  // The control for each case below: the same arrangement, left live, takes
  // the write.
  it.each(cases)('$route goes through while $deleted is live (control)', async ({ deleted, send }) => {
    const arranged = await arrangeFor(deleted);

    const response = await send(arranged);

    expect([200, 201]).toContain(response.status);
  });

  it.each(cases)('$route answers 404 after deleting $deleted, and writes nothing', async ({ deleted, send }) => {
    const arranged = await arrangeFor(deleted);
    await deleteIt(deleted, arranged);
    const before = await rowsBeneath(arranged.eventId);

    const { auditRows } = await auditRowsDuring(baseUrl, db.client, arranged.host, () => send(arranged).expect(404));

    expect(await rowsBeneath(arranged.eventId)).toEqual(before);
    expect(auditRows).toBe(0);
  });
});
