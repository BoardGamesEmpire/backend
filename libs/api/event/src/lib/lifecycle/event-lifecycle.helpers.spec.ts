import type { Prisma } from '@bge/database';
import { t } from '@bge/i18n';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { Http } from '@status/codes';
import { assertEventNotArchived, assertEventTakesPlanning, assertNotArchived } from './event-lifecycle.helpers';

const asTx = (mock: MockDatabaseService): Prisma.TransactionClient => mock as unknown as Prisma.TransactionClient;

const AT = new Date('2026-06-01T12:00:00.000Z');

const ARCHIVED_REFUSAL = { status: Http.BadRequest, code: 'EVENT_ARCHIVED' };
const CANCELLED_REFUSAL = { status: Http.BadRequest, code: 'EVENT_CANCELLED' };

describe('assertEventTakesPlanning', () => {
  let tx: MockDatabaseService;

  beforeEach(() => {
    tx = createMockDatabaseService();
  });

  it('lets a write go ahead on an event neither cancelled nor archived (#956)', async () => {
    tx.event.findUnique.mockResolvedValue({ archivedAt: null, cancelledAt: null } as never);

    await expect(assertEventTakesPlanning(asTx(tx), 'event-1')).resolves.toBeUndefined();
    expect(tx.event.findUnique).toHaveBeenCalledWith({
      where: { id: 'event-1' },
      select: { archivedAt: true, cancelledAt: true },
    });
  });

  // An event that is both has to be unarchived before it can be reopened, so
  // the archive is the answer that helps.
  it.each([
    ['cancelled', { archivedAt: null, cancelledAt: AT }, CANCELLED_REFUSAL, 'errors.event.cancelled'],
    ['archived', { archivedAt: AT, cancelledAt: null }, ARCHIVED_REFUSAL, 'errors.event.archived'],
    ['cancelled and archived', { archivedAt: AT, cancelledAt: AT }, ARCHIVED_REFUSAL, 'errors.event.archived'],
  ] as const)('refuses with 400 and a code on an event that is %s (#956)', async (_, row, refusal, message) => {
    tx.event.findUnique.mockResolvedValue(row as never);

    await expect(assertEventTakesPlanning(asTx(tx), 'event-1')).rejects.toMatchObject({
      ...refusal,
      response: { message: t(message) },
    });
  });

  // Whether the event exists is the calling write's to answer, with its own 404.
  it('leaves a missing event to the write that calls it (#956)', async () => {
    tx.event.findUnique.mockResolvedValue(null);

    await expect(assertEventTakesPlanning(asTx(tx), 'event-1')).resolves.toBeUndefined();
  });
});

describe('assertNotArchived', () => {
  it('refuses an archived event with 400 EVENT_ARCHIVED (#956)', () => {
    expect(() => assertNotArchived({ archivedAt: AT })).toThrow(expect.objectContaining(ARCHIVED_REFUSAL));
  });

  it('lets an event that is not archived through (#956)', () => {
    expect(() => assertNotArchived({ archivedAt: null })).not.toThrow();
  });
});

describe('assertEventNotArchived', () => {
  it.each([
    ['lets an event that is not archived through', { archivedAt: null }],
    ['leaves a missing event to the write that calls it', null],
  ])('%s (#1747)', async (_, row) => {
    const tx = createMockDatabaseService();
    tx.event.findUnique.mockResolvedValue(row as never);

    await expect(assertEventNotArchived(asTx(tx), 'event-1')).resolves.toBeUndefined();
  });

  it('refuses an archived event with 400 EVENT_ARCHIVED (#1747)', async () => {
    const tx = createMockDatabaseService();
    tx.event.findUnique.mockResolvedValue({ archivedAt: AT } as never);

    await expect(assertEventNotArchived(asTx(tx), 'event-1')).rejects.toMatchObject(ARCHIVED_REFUSAL);
  });
});
