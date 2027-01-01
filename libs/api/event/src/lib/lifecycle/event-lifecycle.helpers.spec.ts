import type { Prisma } from '@bge/database';
import { t } from '@bge/i18n';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import { BadRequestException } from '@nestjs/common';
import { Http } from '@status/codes';
import {
  assertEventNotArchived,
  assertEventNotCancelled,
  assertEventTakesPlanning,
  assertNotArchived,
} from './event-lifecycle.helpers';

const asTx = (mock: MockDatabaseService): Prisma.TransactionClient => mock as unknown as Prisma.TransactionClient;

const AT = new Date('2026-06-01T12:00:00.000Z');

const ARCHIVED_REFUSAL = { status: Http.BadRequest, code: 'EVENT_ARCHIVED' };
const CANCELLED_REFUSAL = { status: Http.BadRequest, code: 'EVENT_CANCELLED' };

describe('assertEventNotCancelled', () => {
  let tx: MockDatabaseService;

  beforeEach(() => {
    tx = createMockDatabaseService();
  });

  // FOR SHARE conflicts with the FOR NO KEY UPDATE a cancel holds, so a date
  // write and a cancel take turns, and whichever comes second sees the first.
  it("reads the event's cancel under a share lock (#795)", async () => {
    tx.$queryRaw.mockResolvedValue([{ cancelledAt: null }]);

    await assertEventNotCancelled(asTx(tx), 'event-1');

    const [[query]] = tx.$queryRaw.mock.calls;
    expect(rawQueryText(query)).toMatch(/^SELECT cancelled_at AS "cancelledAt" FROM events WHERE id = \? FOR SHARE$/);
    expect((query as unknown as Prisma.Sql).values).toEqual(['event-1']);
  });

  it('lets a write go ahead on an event not cancelled (#795)', async () => {
    tx.$queryRaw.mockResolvedValue([{ cancelledAt: null }]);

    await expect(assertEventNotCancelled(asTx(tx), 'event-1')).resolves.toBeUndefined();
  });

  it('refuses with 400 on a cancelled event: reopen it first (#795)', async () => {
    tx.$queryRaw.mockResolvedValue([{ cancelledAt: new Date() }]);

    const rejection: unknown = await assertEventNotCancelled(asTx(tx), 'event-1').catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(BadRequestException);
    expect((rejection as BadRequestException).getResponse()).toEqual(t('errors.event.cancelled'));
  });

  // Whether the event exists is the calling write's to answer, with its own 404.
  it('leaves a missing event to the write that calls it (#795)', async () => {
    tx.$queryRaw.mockResolvedValue([]);

    await expect(assertEventNotCancelled(asTx(tx), 'event-1')).resolves.toBeUndefined();
  });
});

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
