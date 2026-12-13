import type { Prisma } from '@bge/database';
import { OccurrenceStatus } from '@bge/database';
import { countDatesInPlay, DATES_IN_PLAY_STATUSES } from './dates-in-play.util';

describe('countDatesInPlay (#796)', () => {
  it('counts the event dates that are proposed or confirmed', async () => {
    const count = jest.fn().mockResolvedValue(2);
    const tx = { eventOccurrence: { count } } as unknown as Prisma.TransactionClient;

    await expect(countDatesInPlay(tx, 'event-1')).resolves.toBe(2);

    expect(count).toHaveBeenCalledWith({
      where: { eventId: 'event-1', status: { in: DATES_IN_PLAY_STATUSES } },
    });
    expect(DATES_IN_PLAY_STATUSES).toEqual([OccurrenceStatus.Proposed, OccurrenceStatus.Confirmed]);
  });
});
