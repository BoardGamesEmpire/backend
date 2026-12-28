import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { EventChatAccess, EventParticipationStatus, Prisma, SystemRole } from '@bge/database';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { ChatStandingService } from './chat-standing.service';
import { ReadPositionService } from './read-position.service';

const USER: Actor = { kind: 'user', userId: 'user-1' };

/** The attendee row both the access read and the standing read are given. */
const row = ({ chatEnabled = true, lastReadSequence = 0 } = {}) => ({
  id: 'attendee-1',
  eventId: 'event-1',
  status: EventParticipationStatus.Attending,
  role: {
    role: { name: SystemRole.EventParticipant, permissions: [{ permission: { slug: 'read:event_chat_message' } }] },
  },
  event: {
    cancelledAt: null,
    archivedAt: null,
    policy: {
      chatEnabled,
      chatReadAccess: EventChatAccess.AllAttendees,
      chatPostAccess: EventChatAccess.AllAttendees,
      chatSpectatorsMayPost: false,
    },
    chatCounter: { lastSequence: 9 },
  },
  chatState: { hostMutedAt: null, hostMutedUntil: null, lastReadSequence },
});

const foreignKeyError = () =>
  new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated', {
    code: 'P2003',
    clientVersion: 'test',
  });

const refusal = (status: number, code: string) => ({ status, response: expect.objectContaining({ code }) });

describe('ReadPositionService (#1550)', () => {
  let service: ReadPositionService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };

  const raise = (sequence: number, actor: Actor | null = USER) => service.raise(actor, 'event-1', sequence);

  /** What the chat state was created at. */
  const raisedTo = () => db.eventChatState.createMany.mock.calls[0][0]?.data;

  const expectNothingWritten = () => {
    expect(db.eventChatState.createMany).not.toHaveBeenCalled();
    expect(db.eventChatState.updateMany).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    emitter = { emit: jest.fn(), emitAsync: jest.fn() };

    const ctx = await createTestingModuleWithDb({
      providers: [
        ReadPositionService,
        ChatStandingService,
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
        { provide: EventEmitter2, useValue: emitter },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(ReadPositionService);

    db.eventAttendee.findFirst.mockResolvedValue(row() as never);
    db.eventAttendee.findMany.mockResolvedValue([row({ lastReadSequence: 5 })] as never);
    db.eventChatCounter.findUnique.mockResolvedValue({ lastSequence: 9 } as never);
    db.eventChatState.createMany.mockResolvedValue({ count: 1 });
    (db.eventChatMessage.groupBy as unknown as jest.Mock).mockResolvedValue([
      { eventId: 'event-1', _count: { _all: 4 } },
    ]);
  });

  afterEach(() => jest.clearAllMocks());

  it('raises the read position and answers the standing read back', async () => {
    await expect(raise(5)).resolves.toEqual({ lastReadSequence: 5, unreadCount: 4, chatMutedAt: null });

    expect(raisedTo()).toEqual([{ attendeeId: 'attendee-1', lastReadSequence: 5 }]);
    expect(db.eventAttendee.findMany.mock.calls[0][0]?.where).toMatchObject({
      userId: 'user-1',
      AND: [expect.anything(), { eventId: 'event-1' }],
    });
    expect((db.eventChatMessage.groupBy as unknown as jest.Mock).mock.calls[0][0].where).toMatchObject({
      AND: expect.arrayContaining([{ OR: [{ authorId: null }, { authorId: { not: 'user-1' } }] }]),
    });
  });

  // Past the latest, the next message would arrive already read.
  it("stops a number past the latest message at the latest message's", async () => {
    await raise(50);

    expect(raisedTo()).toEqual([{ attendeeId: 'attendee-1', lastReadSequence: 9 }]);
  });

  it.each<[string, Actor | null]>([
    ['no actor', null],
    ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
  ])('refuses %s with EVENT_CHAT_USER_REQUIRED before anything is read', async (_who, actor) => {
    await expect(raise(5, actor)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_USER_REQUIRED'));

    expect(db.eventAttendee.findFirst).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it('refuses a reader whose ability denies the chat, as the history does, and writes nothing', async () => {
    abilityService.currentActorCan.mockReturnValue(false);

    await expect(raise(5)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_READ_NOT_ALLOWED'));

    expectNothingWritten();
  });

  it('answers 404 when the event was hard-deleted before the write', async () => {
    db.eventChatState.createMany.mockRejectedValue(foreignKeyError());

    await expect(raise(5)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
  });

  it('lets any other failure of the write through', async () => {
    const failure = new Error('connection lost');
    db.eventChatState.createMany.mockRejectedValue(failure);

    await expect(raise(5)).rejects.toBe(failure);
  });

  // Each of these admits the first read of the access and not the read back.
  describe('a reader who loses the chat between the write and the read back', () => {
    it('answers 404 once they are no longer an attendee', async () => {
      db.eventAttendee.findFirst.mockResolvedValueOnce(row() as never).mockResolvedValue(null);
      db.eventAttendee.findMany.mockResolvedValue([]);

      await expect(raise(5)).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
    });

    it('answers 403 EVENT_CHAT_OFF once the chat is turned off', async () => {
      db.eventAttendee.findFirst
        .mockResolvedValueOnce(row() as never)
        .mockResolvedValue(row({ chatEnabled: false }) as never);
      db.eventAttendee.findMany.mockResolvedValue([row({ chatEnabled: false })] as never);

      await expect(raise(5)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_OFF'));
    });

    // The facts still admit them, so the ability is what changed.
    it('answers 403 EVENT_CHAT_READ_NOT_ALLOWED once their ability no longer reads it', async () => {
      abilityService.currentActorCan.mockReturnValueOnce(true).mockReturnValue(false);

      await expect(raise(5)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_READ_NOT_ALLOWED'));
    });
  });

  // Reading the chat marks its notifications read, of the messages the
  // position has just passed and no other (#1551).
  describe('the notifications the position passes', () => {
    /** The `where` of each marking. */
    const marked = () => db.notification.updateMany.mock.calls.map(([args]) => args?.where);

    const passed = (after: number, through: number) =>
      expect.objectContaining({
        userId: 'user-1',
        AND: [
          { payload: { path: ['eventId'], equals: 'event-1' } },
          { payload: { path: ['chatMessageSequence'], gt: after } },
          { payload: { path: ['chatMessageSequence'], lte: through } },
        ],
      });

    /** Where the read position was before the raise. */
    const standingAt = (lastReadSequence: number) =>
      db.eventChatState.findUnique.mockResolvedValue({ lastReadSequence } as never);

    beforeEach(() => {
      standingAt(3);
    });

    it('marks above where the position was, up to where it now is', async () => {
      await raise(9);

      expect(marked()).toEqual([passed(3, 9)]);
      expect(db.eventChatState.findUnique).toHaveBeenCalledWith({
        where: { attendeeId: 'attendee-1' },
        select: { lastReadSequence: true },
      });
    });

    // Past the latest, a message arriving meanwhile would be marked unseen.
    it("never marks past the latest message's number", async () => {
      await raise(999);

      expect(marked()).toEqual([passed(3, 9)]);
    });

    it.each([3, 2])('marks nothing for a raise to %i, which passes no message', async (sequence) => {
      await raise(sequence);

      expect(marked()).toEqual([]);
    });

    it('marks from the first message for a reader with no chat state', async () => {
      db.eventChatState.findUnique.mockResolvedValue(null);

      await raise(5);

      expect(marked()).toEqual([passed(0, 5)]);
    });

    // Read first, or there is no telling what was passed; marked last, so a
    // notification committed before the mark is not missed.
    it('reads the position before raising it, and marks once it is raised', async () => {
      const order: string[] = [];
      db.eventChatState.findUnique.mockImplementation((async () => {
        order.push('read position');

        return { lastReadSequence: 3 };
      }) as never);
      db.eventChatState.createMany.mockImplementation((async () => {
        order.push('raise');

        return { count: 1 };
      }) as never);
      db.notification.updateMany.mockImplementation((async () => {
        order.push('mark');

        return { count: 1 };
      }) as never);

      await raise(5);

      expect(order).toEqual(['read position', 'raise', 'mark']);
    });

    it('marks nothing when the raise fails', async () => {
      db.eventChatState.createMany.mockRejectedValue(new Error('connection lost'));

      await expect(raise(5)).rejects.toThrow('connection lost');

      expect(marked()).toEqual([]);
    });

    it('answers the standing though the marking fails, logging it by ids alone', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      db.notification.updateMany.mockRejectedValue(new Error('connection lost'));

      await expect(raise(5)).resolves.toMatchObject({ lastReadSequence: 5 });

      expect(logged.mock.calls.map(([line]) => line)).toEqual([
        'Failed to mark chat notifications read eventId=event-1 userId=user-1: connection lost',
      ]);
      logged.mockRestore();
    });
  });

  // A read position is its owner's alone, so nothing announces one.
  it('emits nothing', async () => {
    await raise(5);

    expect(emitter.emit).not.toHaveBeenCalled();
    expect(emitter.emitAsync).not.toHaveBeenCalled();
  });
});
