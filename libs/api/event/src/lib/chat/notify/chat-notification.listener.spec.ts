import type { Prisma } from '@bge/database';
import {
  Action,
  EventChatAccess,
  EventParticipationStatus,
  NotificationType,
  ResourceType,
  SystemRole,
} from '@bge/database';
import { NotificationsService } from '@bge/notifications-service';
import { AbilityService } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import 'reflect-metadata';
import { ChatEvents } from '../constants';
import type { ChatMessageSnapshot } from '../events/chat.events';
import { ChatMessageDeletedEvent, ChatMessageEditedEvent, ChatMessageSentEvent } from '../events/chat.events';
import { ChatNotificationListener } from './chat-notification.listener';

const SNAPSHOT: ChatMessageSnapshot = {
  id: 'message-1',
  eventId: 'event-1',
  authorId: 'author',
  sequence: 7,
  deletedAt: null,
};

/** The message as the listener reads it. */
interface StoredMessage {
  author: { id: string; profile: { displayName: string | null } | null; username: string } | null;
  deletedAt: Date | null;
  editedAt: Date | null;
  event: { title: string };
  mentionedUserIds: string[];
  notifyConsideredUserIds: string[];
  replyTo: { authorId: string | null } | null;
  sequence: number;
}

/** A user as their attendee row and chat state have them. */
interface Attendee {
  canRead?: boolean;
  chatMutedAt?: Date | null;

  /** Null for no chat state. */
  lastReadSequence?: number | null;
}

const message = (overrides: Partial<StoredMessage> = {}): StoredMessage => ({
  author: { id: 'author', profile: { displayName: 'Ada' }, username: 'ada' },
  deletedAt: null,
  editedAt: null,
  event: { title: 'Game night' },
  mentionedUserIds: [],
  notifyConsideredUserIds: [],
  replyTo: null,
  sequence: 7,
  ...overrides,
});

const PAYLOAD = {
  authorId: 'author',
  authorName: 'Ada',
  chatMessageId: 'message-1',
  chatMessageSequence: 7,
  eventId: 'event-1',
  eventTitle: 'Game night',
  mentionedAfterRead: false,
};

const mentionOf = (userId: string) => ({ userId, type: NotificationType.EventChatMention, payload: PAYLOAD });

/** The mention of someone who had read the message before it named them. */
const lateMentionOf = (userId: string) => ({
  ...mentionOf(userId),
  payload: { ...PAYLOAD, mentionedAfterRead: true },
});
const replyTo = (userId: string) => ({ userId, type: NotificationType.EventChatReply, payload: PAYLOAD });

describe('ChatNotificationListener (#1551)', () => {
  let listener: ChatNotificationListener;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let notifications: jest.Mocked<Pick<NotificationsService, 'createMany'>>;
  let stored: StoredMessage | null;
  let attendees: Record<string, Attendee>;
  let deletedAccounts: Set<string>;

  /** Whose own ability hides the message from them. */
  let denied: Set<string>;
  let calls: string[];

  const sent = () => listener.handleSent(new ChatMessageSentEvent(SNAPSHOT, new Date()));
  const edited = () => listener.handleEdited(new ChatMessageEditedEvent(SNAPSHOT, SNAPSHOT, new Date()));
  const deleted = () =>
    listener.handleDeleted(new ChatMessageDeletedEvent(SNAPSHOT, { ...SNAPSHOT, deletedAt: new Date() }, new Date()));

  /** Whose notifications of this message were marked read, and by what `where`. */
  const marked = () => db.notification.updateMany.mock.calls.map(([args]) => args?.where);

  /** The `where` that marks this one message's notification, and no other's. */
  const thisMessageOf = (userId: string) =>
    expect.objectContaining({
      userId,
      AND: [
        { payload: { path: ['eventId'], equals: 'event-1' } },
        { payload: { path: ['chatMessageSequence'], lte: 7 } },
        { payload: { path: ['mentionedAfterRead'], equals: false } },
      ],
    });

  /** Every notification written, in every batch. */
  const told = () => notifications.createMany.mock.calls.flatMap(([inputs]) => inputs);

  /** Whom the message records as considered, once the handlers have run. */
  const considered = () => [...(stored?.notifyConsideredUserIds ?? [])].sort();

  const expectNothingWritten = () => {
    expect(notifications.createMany).not.toHaveBeenCalled();
    expect(db.eventChatMessage.update).not.toHaveBeenCalled();
  };

  /** Who the readers' read was asked about. */
  const lookedAt = () =>
    db.eventAttendee.findMany.mock.calls.flatMap(([args]) => {
      const userId = args?.where?.userId as { in: string[] };

      return args?.select && 'status' in args.select ? [...userId.in].sort() : [];
    });

  beforeEach(async () => {
    stored = message();
    attendees = {};
    deletedAccounts = new Set();
    denied = new Set();
    calls = [];
    notifications = { createMany: jest.fn().mockResolvedValue(undefined) };

    abilityService = createMockAbilityService({
      userAbilityWithin: jest.fn(async (_tx: unknown, userId: string) => () => !denied.has(userId)) as never,
    });

    const ctx = await createTestingModuleWithDb({
      providers: [
        ChatNotificationListener,
        { provide: AbilityService, useValue: abilityService },
        { provide: NotificationsService, useValue: notifications },
      ],
    });

    db = ctx.db;
    listener = ctx.module.get(ChatNotificationListener);

    // The transaction is the mock itself, so what it is asked is seen.
    db.$transaction.mockImplementation((async (work: (tx: MockDatabaseService) => unknown) => {
      const result = await work(db);
      calls.push('commit');

      return result;
    }) as never);
    // Two locks come here: the message's row, and the accounts of those who
    // may be told, which answers the ones there still are.
    db.$queryRaw.mockImplementation((async ({ sql, values }: Prisma.Sql) => {
      if (sql.includes('FROM users')) {
        return (values as string[]).filter((id) => !deletedAccounts.has(id)).map((id) => ({ id }));
      }

      calls.push('lock');

      return [{ id: 'message-1' }];
    }) as never);
    db.eventChatMessage.findUnique.mockImplementation((async () => {
      calls.push('read');

      return stored && structuredClone(stored);
    }) as never);
    db.eventChatMessage.update.mockImplementation((async ({ data }: Prisma.EventChatMessageUpdateArgs) => {
      if (stored) {
        stored.notifyConsideredUserIds = data.notifyConsideredUserIds as string[];
      }

      return { id: 'message-1' };
    }) as never);
    // Three reads come here: the chat's readers, which select the facts access
    // is decided from, their chat states, and who has reached the message since.
    db.eventAttendee.findMany.mockImplementation((async ({ select, where }: Prisma.EventAttendeeFindManyArgs) => {
      const asked = (where?.userId as { in: string[] }).in.filter((userId) => userId in attendees);

      if (where?.chatState) {
        calls.push('read positions again');
        const { gte } = (where.chatState as { lastReadSequence: { gte: number } }).lastReadSequence;

        return asked.filter((userId) => (attendees[userId].lastReadSequence ?? 0) >= gte).map((userId) => ({ userId }));
      }

      return asked.map((userId) => {
        const { canRead = true, chatMutedAt = null, lastReadSequence = null } = attendees[userId];
        const chatState =
          lastReadSequence === null && chatMutedAt === null
            ? null
            : { chatMutedAt, hostMutedAt: null, hostMutedUntil: null, lastReadSequence: lastReadSequence ?? 0 };

        if (!select || !('status' in select)) {
          return { userId, chatState };
        }

        return {
          id: `attendee-of-${userId}`,
          userId,
          status: EventParticipationStatus.Attending,
          role: {
            role: {
              name: SystemRole.EventParticipant,
              permissions: canRead ? [{ permission: { slug: 'read:event_chat_message' } }] : [],
            },
          },
          event: {
            cancelledAt: null,
            archivedAt: null,
            policy: {
              chatEnabled: true,
              chatReadAccess: EventChatAccess.AllAttendees,
              chatPostAccess: EventChatAccess.AllAttendees,
              chatSpectatorsMayPost: false,
            },
          },
          chatState,
          user: { isAnonymous: false },
        };
      });
    }) as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    [ChatEvents.MessageSent, 'handleSent'],
    [ChatEvents.MessageEdited, 'handleEdited'],
    [ChatEvents.MessageDeleted, 'handleDeleted'],
  ] as const)('handles %s off the request that caused it', (name, method) => {
    const metadata = Reflect.getMetadata('EVENT_LISTENER_METADATA', ChatNotificationListener.prototype[method]);

    expect(metadata).toEqual([{ event: name, options: { async: true } }]);
  });

  // The lock is what makes a second handler wait and then find the record.
  it("locks the message's row before it reads it, without holding a reply up", async () => {
    stored = message({ mentionedUserIds: ['mel'] });
    attendees = { mel: {} };

    await sent();

    expect(calls.slice(0, 3)).toEqual(['lock', 'read', 'commit']);
    const [query] = db.$queryRaw.mock.calls[0] as unknown as [Prisma.Sql];
    expect(query.sql).toContain('FROM event_chat_messages WHERE id = ? FOR NO KEY UPDATE');
    expect(query.values).toEqual(['message-1']);
  });

  // An account deleted between the read of who can read and the insert would
  // fail the notification's foreign key, and roll back everyone's.
  describe('the accounts of those who may be told', () => {
    it('are locked before anything is written, and only those still there are told', async () => {
      stored = message({ mentionedUserIds: ['mel', 'sam'] });
      attendees = { mel: {}, sam: {} };
      deletedAccounts = new Set(['mel']);
      let askedBeforeTheInsert = 0;
      notifications.createMany.mockImplementation(async () => {
        askedBeforeTheInsert = db.$queryRaw.mock.calls.length;
      });

      await sent();

      const [query] = db.$queryRaw.mock.calls[1] as unknown as [Prisma.Sql];
      expect(query.sql).toBe('SELECT id FROM users WHERE id IN (?,?) FOR KEY SHARE');
      expect(query.values).toEqual(['mel', 'sam']);
      expect(askedBeforeTheInsert).toBe(2);
      expect(told()).toEqual([mentionOf('sam')]);
      expect(considered()).toEqual(['mel', 'sam']);
    });

    // `IN ()` is no SQL.
    it('are not asked for where no candidate can read the chat', async () => {
      stored = message({ mentionedUserIds: ['mel'] });

      await sent();

      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  describe('a sent message', () => {
    it('tells a mentioned reader, in the transaction that records them', async () => {
      stored = message({ mentionedUserIds: ['mel'] });
      attendees = { mel: {} };

      await sent();

      expect(notifications.createMany).toHaveBeenCalledWith([mentionOf('mel')], db);
      expect(considered()).toEqual(['mel']);
    });

    it('tells the author of the message replied to', async () => {
      stored = message({ replyTo: { authorId: 'pat' } });
      attendees = { pat: {} };

      await sent();

      expect(told()).toEqual([replyTo('pat')]);
      expect(considered()).toEqual(['pat']);
    });

    it('tells someone both replied to and mentioned of the reply alone', async () => {
      stored = message({ mentionedUserIds: ['pat', 'mel'], replyTo: { authorId: 'pat' } });
      attendees = { mel: {}, pat: {} };

      await sent();

      expect(told()).toHaveLength(2);
      expect(told()).toEqual(expect.arrayContaining([replyTo('pat'), mentionOf('mel')]));
      expect(considered()).toEqual(['mel', 'pat']);
    });

    it('tells the author nothing for mentioning or replying to themself', async () => {
      stored = message({ mentionedUserIds: ['author'], replyTo: { authorId: 'author' } });
      attendees = { author: {} };

      await sent();

      expectNothingWritten();
    });

    it('names the author by their username where they have no display name', async () => {
      stored = message({
        author: { id: 'author', profile: null, username: 'ada' },
        mentionedUserIds: ['mel'],
      });
      attendees = { mel: {} };

      await sent();

      expect(told()).toEqual([{ ...mentionOf('mel'), payload: { ...PAYLOAD, authorName: 'ada' } }]);
    });

    // Considered, told or not: what held them back may not hold at an edit.
    it.each<[string, Attendee | null]>([
      ['is no attendee', null],
      ["can't read the chat", { canRead: false }],
      ['has muted the chat', { chatMutedAt: new Date('2026-12-24T10:00:00.000Z') }],
      ['has read the message', { lastReadSequence: 7 }],
      ['has read past the message', { lastReadSequence: 9 }],
    ])('tells nothing to someone who %s, and records them', async (_why, attendee) => {
      stored = message({ mentionedUserIds: ['mel'], replyTo: { authorId: 'pat' } });
      attendees = attendee === null ? {} : { mel: attendee, pat: attendee };

      await sent();

      expect(notifications.createMany).toHaveBeenCalledWith([], db);
      expect(considered()).toEqual(['mel', 'pat']);
    });

    it("tells someone whose read position hasn't reached the message", async () => {
      stored = message({ mentionedUserIds: ['mel'] });
      attendees = { mel: { lastReadSequence: 6 } };

      await sent();

      expect(told()).toEqual([mentionOf('mel')]);
    });

    // The history leaves such a message out for them, so the notification would
    // open nothing, and name an author they are not shown.
    it('tells nothing to someone whose own ability hides the message, and records them', async () => {
      stored = message({ mentionedUserIds: ['mel', 'sam'], replyTo: { authorId: 'pat' } });
      attendees = { mel: {}, pat: {}, sam: {} };
      denied = new Set(['mel', 'pat']);

      await sent();

      expect(told()).toEqual([mentionOf('sam')]);
      expect(considered()).toEqual(['mel', 'pat', 'sam']);
    });

    it('asks that of this message, in the transaction, and only of who would be told', async () => {
      stored = message({ mentionedUserIds: ['mel', 'sam'] });
      attendees = { mel: {}, sam: { chatMutedAt: new Date('2026-12-24T10:00:00.000Z') } };
      const can = jest.fn().mockReturnValue(true);
      abilityService.userAbilityWithin.mockResolvedValue(can);

      await sent();

      expect(abilityService.userAbilityWithin.mock.calls).toEqual([[db, 'mel']]);
      expect(can.mock.calls).toEqual([
        [Action.read, ResourceType.EventChatMessage, { id: 'message-1', eventId: 'event-1' }],
      ]);
    });

    it('looks only at who has not been considered, and keeps who has', async () => {
      stored = message({ mentionedUserIds: ['mel', 'sam'], notifyConsideredUserIds: ['mel'] });
      attendees = { mel: {}, sam: {} };

      await sent();

      expect(lookedAt()).toEqual(['sam']);
      expect(told()).toEqual([mentionOf('sam')]);
      expect(considered()).toEqual(['mel', 'sam']);
    });

    it("adds nobody for a reply whose message's author's account is gone", async () => {
      stored = message({ replyTo: { authorId: null } });

      await sent();

      expectNothingWritten();
    });

    it.each<[string, StoredMessage | null]>([
      ['the message is gone', null],
      ['the message is deleted', message({ deletedAt: new Date(), mentionedUserIds: ['mel'] })],
      ["its author's account is gone", message({ author: null, mentionedUserIds: ['mel'] })],
      ['everyone is considered already', message({ mentionedUserIds: ['mel'], notifyConsideredUserIds: ['mel'] })],
    ])('writes nothing when %s', async (_when, row) => {
      stored = row;
      attendees = { mel: {} };

      await sent();

      expectNothingWritten();
    });

    it('puts the event, message and author in the payload, and none of the text', async () => {
      stored = message({ mentionedUserIds: ['mel'] });
      attendees = { mel: {} };

      await sent();

      expect(told()[0].payload).toStrictEqual(PAYLOAD);
      expect(db.eventChatMessage.findUnique.mock.calls[0][0]?.select).not.toHaveProperty('body');
    });
  });

  describe('an edited message', () => {
    // An edit of an old reply tells its parent's author nothing.
    it('tells the parent author nothing once the sent event considered them', async () => {
      stored = message({ replyTo: { authorId: 'pat' } });
      attendees = { pat: {}, sam: {} };
      await sent();
      notifications.createMany.mockClear();
      stored.mentionedUserIds = ['pat', 'sam'];

      await edited();

      expect(told()).toEqual([mentionOf('sam')]);
    });

    it('keeps a reply a reply when the edit is handled before the send, which then tells nobody', async () => {
      stored = message({ mentionedUserIds: ['pat'], replyTo: { authorId: 'pat' } });
      attendees = { pat: {} };

      await edited();
      await sent();

      expect(told()).toEqual([replyTo('pat')]);
    });

    it('tells no reply to someone who has read past it', async () => {
      stored = message({ mentionedUserIds: ['pat'], replyTo: { authorId: 'pat' } });
      attendees = { pat: { lastReadSequence: 9 } };

      await edited();
      await sent();

      expect(told()).toEqual([]);
      expect(considered()).toEqual(['pat']);
    });

    // They read the message before it named them.
    it('tells a mention to someone who has read past the message', async () => {
      stored = message({ mentionedUserIds: ['mel'] });
      attendees = { mel: { lastReadSequence: 9 } };

      await edited();

      expect(told()).toEqual([lateMentionOf('mel')]);
    });

    // The send's handler reads the message as the edit left it, so it can't
    // tell whether the mention was there to be read (#1551).
    describe('whose edit is written before its send is handled', () => {
      const editedAt = new Date('2026-12-24T10:00:00.000Z');

      it('tells a mention once to someone who has read past it, by the edit', async () => {
        stored = message({ editedAt, mentionedUserIds: ['mel'] });
        attendees = { mel: { lastReadSequence: 9 } };

        await sent();

        expect(told()).toEqual([]);
        expect(considered()).toEqual([]);

        await edited();

        expect(told()).toEqual([lateMentionOf('mel')]);
        expect(considered()).toEqual(['mel']);
      });

      it('tells it once when the edit is handled first', async () => {
        stored = message({ editedAt, mentionedUserIds: ['mel'] });
        attendees = { mel: { lastReadSequence: 9 } };

        await edited();
        await sent();

        expect(told()).toEqual([lateMentionOf('mel')]);
      });

      it('leaves only those to the edit: the send tells or records everyone else', async () => {
        stored = message({ editedAt, mentionedUserIds: ['mel', 'mo', 'pat', 'sam'], replyTo: { authorId: 'pat' } });
        attendees = {
          mel: { lastReadSequence: 9 },
          mo: { chatMutedAt: editedAt, lastReadSequence: 9 },
          pat: { lastReadSequence: 9 },
          sam: {},
        };

        await sent();

        expect(told()).toEqual([mentionOf('sam')]);
        expect(considered()).toEqual(['mo', 'pat', 'sam']);
      });
    });

    // What a send records of someone who had read it holds at a later edit.
    it('tells nothing of a mention that was read as it was sent', async () => {
      stored = message({ mentionedUserIds: ['mel'] });
      attendees = { mel: { lastReadSequence: 9 } };
      await sent();
      stored.editedAt = new Date('2026-12-24T10:00:00.000Z');

      await edited();

      expect(told()).toEqual([]);
    });

    it('tells nothing to someone who has muted the chat', async () => {
      stored = message({ mentionedUserIds: ['mel'] });
      attendees = { mel: { chatMutedAt: new Date('2026-12-24T10:00:00.000Z') } };

      await edited();

      expect(told()).toEqual([]);
      expect(considered()).toEqual(['mel']);
    });

    it('tells a mention taken out and put back only once', async () => {
      stored = message({ mentionedUserIds: ['mel'] });
      attendees = { mel: {} };
      await sent();
      stored.mentionedUserIds = [];
      await edited();
      stored.mentionedUserIds = ['mel'];

      await edited();

      expect(told()).toEqual([mentionOf('mel')]);
    });
  });

  /*
   * A raise writes the position, then marks. So this commits its rows, then
   * reads the positions again: whichever of the two runs second sees what the
   * other wrote.
   */
  describe('a read position that reaches the message as its notifications are written', () => {
    /** Each of these users reads up to the message while its notifications are written. */
    const readAsTheyAreWritten = (...userIds: string[]) =>
      notifications.createMany.mockImplementation(async () => {
        for (const userId of userIds) {
          attendees[userId] = { lastReadSequence: 9 };
        }
      });

    it('is looked for once the notifications have committed', async () => {
      stored = message({ mentionedUserIds: ['mel'] });
      attendees = { mel: {} };

      await sent();

      expect(calls).toEqual(['lock', 'read', 'commit', 'read positions again']);
      expect(db.notification.updateMany).not.toHaveBeenCalled();
    });

    it("marks that message's notification read, for a mention or a reply that was just sent", async () => {
      stored = message({ mentionedUserIds: ['mel', 'sam'], replyTo: { authorId: 'pat' } });
      attendees = { mel: {}, pat: {}, sam: {} };
      readAsTheyAreWritten('mel', 'pat');

      await sent();

      expect(marked()).toHaveLength(2);
      expect(marked()).toEqual(expect.arrayContaining([thisMessageOf('mel'), thisMessageOf('pat')]));
    });

    // They had not reached the message when they were looked at, so what they
    // have read since is new, however they were told.
    it("marks an edit's mention and its reply alike", async () => {
      stored = message({ mentionedUserIds: ['mel'], replyTo: { authorId: 'pat' } });
      attendees = { mel: {}, pat: { lastReadSequence: 6 } };
      readAsTheyAreWritten('mel', 'pat');

      await edited();

      expect(marked()).toHaveLength(2);
      expect(marked()).toEqual(expect.arrayContaining([thisMessageOf('mel'), thisMessageOf('pat')]));
    });

    // Only a mention edited in can tell someone already there, and they read
    // the message before it named them.
    it.each([7, 9])("leaves an edit's mention unread for someone who had read up to %i", async (lastReadSequence) => {
      stored = message({ mentionedUserIds: ['mel', 'sam'] });
      attendees = { mel: { lastReadSequence }, sam: {} };
      readAsTheyAreWritten('sam');

      await edited();

      expect(told()).toEqual([lateMentionOf('mel'), mentionOf('sam')]);
      expect(marked()).toEqual([thisMessageOf('sam')]);
    });

    it('asks nothing again where nobody was told', async () => {
      stored = message({ mentionedUserIds: ['mel'] });

      await sent();

      expect(calls).toEqual(['lock', 'read', 'commit']);
    });

    it('logs a failure to mark by its ids alone, with the notifications written', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      stored = message({ mentionedUserIds: ['mel'] });
      attendees = { mel: {} };
      readAsTheyAreWritten('mel');
      db.notification.updateMany.mockRejectedValue(new Error('connection lost'));

      await expect(sent()).resolves.toBeUndefined();

      expect(told()).toEqual([mentionOf('mel')]);
      expect(logged.mock.calls.map(([line]) => line)).toEqual([
        'Failed to mark chat notifications read eventId=event-1 messageId=message-1: connection lost',
      ]);
    });
  });

  describe('a deleted message', () => {
    beforeEach(() => {
      stored = message({ deletedAt: new Date(), notifyConsideredUserIds: ['mel', 'pat'] });
    });

    it('takes back the unread notifications of everyone considered, then empties the record', async () => {
      db.notification.deleteMany.mockImplementation((async () => {
        calls.push('delete notifications');

        return { count: 2 };
      }) as never);

      await deleted();

      expect(db.notification.deleteMany.mock.calls).toEqual([
        [
          {
            where: expect.objectContaining({
              userId: { in: ['mel', 'pat'] },
              read: false,
              payload: { path: ['chatMessageId'], equals: 'message-1' },
            }),
          },
        ],
      ]);
      expect(calls).toEqual(['read', 'delete notifications']);
      expect(db.eventChatMessage.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'message-1' }, data: { notifyConsideredUserIds: [] } }),
      );
      expect(considered()).toEqual([]);
    });

    it.each<[string, StoredMessage | null]>([
      ['nobody was considered', message({ deletedAt: new Date() })],
      ['the message is gone', null],
    ])('writes nothing when %s', async (_when, row) => {
      stored = row;

      await deleted();

      expect(db.notification.deleteMany).not.toHaveBeenCalled();
      expect(db.eventChatMessage.update).not.toHaveBeenCalled();
    });

    it('logs a failure by its ids alone, and keeps the record', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      db.notification.deleteMany.mockRejectedValue(new Error('connection lost'));

      await expect(deleted()).resolves.toBeUndefined();

      expect(considered()).toEqual(['mel', 'pat']);
      expect(logged.mock.calls.map(([line]) => line)).toEqual([
        'Failed to delete the notifications of a chat message eventId=event-1 messageId=message-1: connection lost',
      ]);
    });
  });

  // Nothing is told and nothing recorded, so the next edit tries again.
  it.each([
    ['sent', () => sent()],
    ['edited', () => edited()],
  ])('logs a failure of a %s message by its ids alone, and resolves', async (_which, handle) => {
    const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    db.$transaction.mockRejectedValue(new Error('connection lost'));

    await expect(handle()).resolves.toBeUndefined();

    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls[0][0]).toBe(
      'Failed to notify of a chat message eventId=event-1 messageId=message-1: connection lost',
    );
  });
});
