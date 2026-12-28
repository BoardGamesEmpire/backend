import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import { Action, EventChatAccess, EventParticipationStatus, Prisma, ResourceType, SystemRole } from '@bge/database';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Http } from '@status/codes';
import { ChatStandingService } from '../read-position/chat-standing.service';
import { OwnChatMuteService } from './own-chat-mute.service';

const USER: Actor = { kind: 'user', userId: 'user-1' };

const MUTED_AT = new Date('2026-12-24T10:00:00.000Z');

/** The attendee row both the access read and the standing read are given. */
const row = ({ chatEnabled = true, chatMutedAt = null as Date | null } = {}) => ({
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
  chatState: { chatMutedAt, hostMutedAt: null, hostMutedUntil: null, lastReadSequence: 5 },
});

const foreignKeyError = () =>
  new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated', {
    code: 'P2003',
    clientVersion: 'test',
  });

const refusal = (status: number, code: string) => ({ status, response: expect.objectContaining({ code }) });

describe('OwnChatMuteService (#1551)', () => {
  let service: OwnChatMuteService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let emitter: { emit: jest.Mock; emitAsync: jest.Mock };

  const mute = (actor: Actor | null = USER) => service.mute(actor, 'event-1');
  const unmute = (actor: Actor | null = USER) => service.unmute(actor, 'event-1');

  const expectNothingWritten = () => {
    expect(db.eventChatState.createMany).not.toHaveBeenCalled();
    expect(db.eventChatState.updateMany).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    jest.useFakeTimers({ now: MUTED_AT });
    abilityService = createMockAbilityService();
    emitter = { emit: jest.fn(), emitAsync: jest.fn() };

    const ctx = await createTestingModuleWithDb({
      providers: [
        OwnChatMuteService,
        ChatStandingService,
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
        { provide: EventEmitter2, useValue: emitter },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(OwnChatMuteService);

    db.eventAttendee.findFirst.mockResolvedValue(row() as never);
    db.eventAttendee.findMany.mockResolvedValue([row({ chatMutedAt: MUTED_AT })] as never);
    db.eventChatState.createMany.mockResolvedValue({ count: 1 });
    db.eventChatState.updateMany.mockResolvedValue({ count: 1 });
    (db.eventChatMessage.groupBy as unknown as jest.Mock).mockResolvedValue([
      { eventId: 'event-1', _count: { _all: 4 } },
    ]);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  describe('mute', () => {
    it('makes the chat state with the chat mute, and answers the standing read back', async () => {
      await expect(mute()).resolves.toEqual({ lastReadSequence: 5, unreadCount: 4, chatMutedAt: MUTED_AT });

      expect(db.eventChatState.createMany).toHaveBeenCalledWith({
        data: [{ attendeeId: 'attendee-1', chatMutedAt: MUTED_AT }],
        skipDuplicates: true,
      });
      expect(db.eventChatState.updateMany).not.toHaveBeenCalled();
    });

    // Muting again keeps the first time: only a chat state with no chat mute
    // is written.
    it('sets it on a chat state that has none, where one is there already', async () => {
      db.eventChatState.createMany.mockResolvedValue({ count: 0 });

      await mute();

      expect(db.eventChatState.updateMany).toHaveBeenCalledWith({
        where: { attendeeId: 'attendee-1', chatMutedAt: null },
        data: { chatMutedAt: MUTED_AT },
      });
    });
  });

  describe('unmute', () => {
    it('clears the chat mute, and makes no chat state', async () => {
      db.eventAttendee.findMany.mockResolvedValue([row()] as never);

      await expect(unmute()).resolves.toMatchObject({ chatMutedAt: null });

      expect(db.eventChatState.updateMany).toHaveBeenCalledTimes(1);
      expect(db.eventChatState.updateMany).toHaveBeenCalledWith({
        where: { attendeeId: 'attendee-1', chatMutedAt: { not: null } },
        data: { chatMutedAt: null },
      });
      expect(db.eventChatState.createMany).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ['mute', mute, () => db.eventChatState.createMany],
    ['unmute', unmute, () => db.eventChatState.updateMany],
  ] as const)('%s', (_name, write, written) => {
    it.each<[string, Actor | null]>([
      ['no actor', null],
      ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
    ])('refuses %s with EVENT_CHAT_USER_REQUIRED before anything is read', async (_who, actor) => {
      await expect(write(actor)).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_USER_REQUIRED'));

      expect(db.eventAttendee.findFirst).not.toHaveBeenCalled();
      expectNothingWritten();
    });

    it('refuses a reader whose ability denies the chat, as the history does, and writes nothing', async () => {
      abilityService.currentActorCan.mockReturnValue(false);

      await expect(write()).rejects.toMatchObject(refusal(Http.Forbidden, 'EVENT_CHAT_READ_NOT_ALLOWED'));

      expect(abilityService.currentActorCan).toHaveBeenCalledWith(Action.read, ResourceType.EventChatMessage, {
        eventId: 'event-1',
      });
      expectNothingWritten();
    });

    it('answers 404 when the event was hard-deleted before the write', async () => {
      written().mockRejectedValue(foreignKeyError());

      await expect(write()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
    });

    it('lets any other failure of the write through', async () => {
      const failure = new Error('connection lost');
      written().mockRejectedValue(failure);

      await expect(write()).rejects.toBe(failure);
    });

    // The first read of the access admits them, and the read back does not.
    it('answers 404 to one who is no longer an attendee by the read back', async () => {
      db.eventAttendee.findFirst.mockResolvedValueOnce(row() as never).mockResolvedValue(null);
      db.eventAttendee.findMany.mockResolvedValue([]);

      await expect(write()).rejects.toMatchObject(refusal(Http.NotFound, 'EVENT_CHAT_NOT_FOUND'));
    });

    // A chat mute is its owner's alone, so nothing announces one.
    it('emits nothing', async () => {
      await write();

      expect(emitter.emit).not.toHaveBeenCalled();
      expect(emitter.emitAsync).not.toHaveBeenCalled();
    });
  });
});
