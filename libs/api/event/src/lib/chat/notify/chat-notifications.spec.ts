import { NotificationType } from '@bge/database';
import { createMockDatabaseService } from '@bge/testing';
import { deleteUnreadChatNotifications, markChatNotificationsRead } from './chat-notifications';

const TYPES = { in: [NotificationType.EventChatMention, NotificationType.EventChatReply] };

/** The database mock, given as the one delegate these write through. */
const mockDb = () => {
  const db = createMockDatabaseService();

  return { db, client: db as never };
};

describe('markChatNotificationsRead (#1551)', () => {
  it("marks the user's unread chat notifications of the messages passed, by their numbers", async () => {
    const { db, client } = mockDb();

    await markChatNotificationsRead(client, { after: 3, eventId: 'event-1', through: 9, userId: 'mel' });

    expect(db.notification.updateMany.mock.calls).toEqual([
      [
        {
          where: {
            userId: 'mel',
            read: false,
            type: TYPES,
            AND: [
              { payload: { path: ['eventId'], equals: 'event-1' } },
              { payload: { path: ['chatMessageSequence'], gt: 3 } },
              { payload: { path: ['chatMessageSequence'], lte: 9 } },
            ],
          },
          data: { read: true, readAt: expect.any(Date) },
        },
      ],
    ]);
  });

  it.each([
    [9, 9],
    [9, 3],
    [0, 0],
  ])('asks nothing where no message is passed: after %i through %i', async (after, through) => {
    const { db, client } = mockDb();

    await markChatNotificationsRead(client, { after, eventId: 'event-1', through, userId: 'mel' });

    expect(db.notification.updateMany).not.toHaveBeenCalled();
  });
});

describe('deleteUnreadChatNotifications (#1551)', () => {
  it("deletes the given users' unread chat notifications of the message", async () => {
    const { db, client } = mockDb();

    await deleteUnreadChatNotifications(client, 'message-1', ['mel', 'pat']);

    expect(db.notification.deleteMany.mock.calls).toEqual([
      [
        {
          where: {
            userId: { in: ['mel', 'pat'] },
            read: false,
            type: TYPES,
            payload: { path: ['chatMessageId'], equals: 'message-1' },
          },
        },
      ],
    ]);
  });

  it('asks nothing for nobody', async () => {
    const { db, client } = mockDb();

    await deleteUnreadChatNotifications(client, 'message-1', []);

    expect(db.notification.deleteMany).not.toHaveBeenCalled();
  });
});
