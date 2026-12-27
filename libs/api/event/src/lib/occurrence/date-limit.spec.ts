import { t } from '@bge/i18n';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { EVENT_DATE_LIMIT } from './constants';
import { assertDateRoom } from './date-limit';

describe('the date limit (#1935)', () => {
  let db: MockDatabaseService;

  beforeEach(() => {
    db = createMockDatabaseService();
  });

  it('is 100 dates', () => {
    expect(EVENT_DATE_LIMIT).toBe(100);
  });

  // Cancelled and declined dates are rows too, and count like any other.
  it('counts every date of the event, whatever its status', async () => {
    db.eventOccurrence.count.mockResolvedValue(0);

    await assertDateRoom(db as never, 'event-1');

    expect(db.eventOccurrence.count).toHaveBeenCalledWith({ where: { eventId: 'event-1' } });
  });

  it('has room for the hundredth date', async () => {
    db.eventOccurrence.count.mockResolvedValue(99);

    await expect(assertDateRoom(db as never, 'event-1')).resolves.toBeUndefined();
  });

  // An event can hold more than the limit: its dates were made before it.
  it.each([100, 101])('refuses another date beside %d', async (count) => {
    db.eventOccurrence.count.mockResolvedValue(count);

    const refusal: unknown = await assertDateRoom(db as never, 'event-1').catch((error: unknown) => error);

    expect(refusal).toMatchObject({ code: 'EVENT_DATE_LIMIT_REACHED' });
    expect((refusal as { getResponse(): unknown }).getResponse()).toMatchObject({
      message: t('errors.occurrence.date_limit_reached', { max: 100 }),
    });
  });
});
