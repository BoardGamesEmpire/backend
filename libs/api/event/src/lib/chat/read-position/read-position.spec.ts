import type { Prisma } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { latestChatSequence, raiseReadPosition } from './read-position';

describe('the read position (#1550)', () => {
  let db: MockDatabaseService;

  const client = () => db as unknown as Prisma.TransactionClient;

  beforeEach(() => {
    db = createMockDatabaseService();
    db.eventChatState.createMany.mockResolvedValue({ count: 1 });
    db.eventChatState.updateMany.mockResolvedValue({ count: 1 });
  });

  describe('latestChatSequence', () => {
    it("answers the event chat's last sequence handed out", async () => {
      db.eventChatCounter.findUnique.mockResolvedValue({ lastSequence: 9 } as never);

      await expect(latestChatSequence(client(), 'event-1')).resolves.toBe(9);
      expect(db.eventChatCounter.findUnique).toHaveBeenCalledWith({
        where: { eventId: 'event-1' },
        select: { lastSequence: true },
      });
    });

    it('answers 0 for an event no chat message was ever sent in', async () => {
      db.eventChatCounter.findUnique.mockResolvedValue(null);

      await expect(latestChatSequence(client(), 'event-1')).resolves.toBe(0);
    });
  });

  describe('raiseReadPosition', () => {
    it('writes nothing for 0, which is no chat state at all', async () => {
      await raiseReadPosition(client(), 'attendee-1', 0);

      expect(db.eventChatState.createMany).not.toHaveBeenCalled();
      expect(db.eventChatState.updateMany).not.toHaveBeenCalled();
    });

    it('creates the chat state at the number for an attendee with none', async () => {
      await raiseReadPosition(client(), 'attendee-1', 5);

      expect(db.eventChatState.createMany).toHaveBeenCalledWith({
        data: [{ attendeeId: 'attendee-1', lastReadSequence: 5 }],
        skipDuplicates: true,
      });
      expect(db.eventChatState.updateMany).not.toHaveBeenCalled();
    });

    // The guard is in the where, with no `limit`, so it is checked again after
    // a wait for another write and a lower number never wins.
    it('raises a chat state that is there, only from below the number', async () => {
      db.eventChatState.createMany.mockResolvedValue({ count: 0 });

      await raiseReadPosition(client(), 'attendee-1', 5);

      expect(db.eventChatState.updateMany).toHaveBeenCalledWith({
        where: { attendeeId: 'attendee-1', lastReadSequence: { lt: 5 } },
        data: { lastReadSequence: 5 },
      });
    });
  });
});
