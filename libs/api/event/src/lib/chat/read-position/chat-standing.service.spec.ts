import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import {
  Action,
  EventChatAccess,
  EventParticipationStatus,
  liveEventWhere,
  ResourceType,
  SystemRole,
} from '@bge/database';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb, MOCK_RESOURCE_CONDITION } from '@bge/testing';
import { ChatStandingService } from './chat-standing.service';

const USER: Actor = { kind: 'user', userId: 'user-1' };

/** The messages `USER` didn't write, those of deleted accounts among them. */
const NOT_THEIR_OWN = { OR: [{ authorId: null }, { authorId: { not: 'user-1' } }] };

/** The chat's read and post, as a participant's event role holds them. */
const PARTICIPANT_SLUGS = ['read:event_chat_message', 'create:event_chat_message'];

/** A host's, who moderates too, and so reads a chat that is off (#1544). */
const HOST_SLUGS = [...PARTICIPANT_SLUGS, 'delete:event_chat_message'];

interface RowOptions {
  chatEnabled?: boolean;

  /** When the attendee muted the chat, or null when they haven't. */
  chatMutedAt?: Date | null;

  chatReadAccess?: EventChatAccess;

  /** Null for an attendee with no chat state. */
  lastReadSequence?: number | null;

  /** Null for an event with no counter row, which no message has ever been sent in. */
  lastSequence?: number | null;

  slugs?: readonly string[];
  status?: EventParticipationStatus;
}

/** The attendee row the standing read selects, as Prisma shapes it. */
const row = (eventId: string, options: RowOptions = {}) => {
  const {
    chatEnabled = true,
    chatMutedAt = null,
    chatReadAccess = EventChatAccess.AllAttendees,
    lastReadSequence = null,
    lastSequence = null,
    slugs = PARTICIPANT_SLUGS,
    status = EventParticipationStatus.Attending,
  } = options;

  return {
    id: `attendee-${eventId}`,
    eventId,
    status,
    role: {
      role: { name: SystemRole.EventParticipant, permissions: slugs.map((slug) => ({ permission: { slug } })) },
    },
    event: {
      cancelledAt: null,
      archivedAt: null,
      policy: {
        chatEnabled,
        chatReadAccess,
        chatPostAccess: EventChatAccess.AllAttendees,
        chatSpectatorsMayPost: false,
      },
      chatCounter: lastSequence === null ? null : { lastSequence },
    },
    chatState:
      lastReadSequence === null ? null : { chatMutedAt, hostMutedAt: null, hostMutedUntil: null, lastReadSequence },
  };
};

describe('ChatStandingService (#1550)', () => {
  let service: ChatStandingService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  let auditContext: jest.Mocked<Pick<AuditContextService, 'getActor'>>;

  // Prisma's `groupBy` signature is too generic for the mock's mapped type to
  // keep its helpers, so it is held as a plain mock.
  let groupBy: jest.Mock;

  /** The arguments the one count was made with. */
  const counted = () => groupBy.mock.calls[0][0] as Prisma.EventChatMessageGroupByArgs;

  const client = () => db as unknown as Prisma.TransactionClient;

  const attendees = (...rows: ReturnType<typeof row>[]) => db.eventAttendee.findMany.mockResolvedValue(rows as never);

  /** What the unread messages are grouped to: one count per event that has any. */
  const unread = (counts: Record<string, number>) =>
    groupBy.mockResolvedValue(Object.entries(counts).map(([eventId, count]) => ({ eventId, _count: { _all: count } })));

  const read = (...eventIds: string[]) => service.read(client(), eventIds);

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    auditContext = { getActor: jest.fn().mockReturnValue(USER) };

    const ctx = await createTestingModuleWithDb({
      providers: [
        ChatStandingService,
        // The REAL composer, so the where asserted below is the merge the
        // count actually runs.
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: AuditContextService, useValue: auditContext },
      ],
    });

    db = ctx.db;
    groupBy = db.eventChatMessage.groupBy as unknown as jest.Mock;
    service = ctx.module.get(ChatStandingService);
    attendees();
    unread({});
  });

  afterEach(() => jest.clearAllMocks());

  describe('who it reads for', () => {
    it('makes no query for no events', async () => {
      await expect(read()).resolves.toEqual(new Map());

      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
      expect(groupBy).not.toHaveBeenCalled();
    });

    // Each of these carries, or acts for, a user who does attend, so only the
    // actor's kind keeps the count from them (#1550, ADR 0009).
    it.each<[string, Actor | null]>([
      ['no actor', null],
      ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
      [
        'a plugin acting for a user',
        { kind: 'plugin', pluginId: 'plugin-1', unit: { scopeType: 'Server' }, trigger: USER },
      ],
      ['an anonymous user', { kind: 'anonymous', userId: 'user-1' }],
    ])('makes no query for %s', async (_who, actor) => {
      auditContext.getActor.mockReturnValue(actor);
      attendees(row('event-1', { lastSequence: 3 }));

      await expect(read('event-1')).resolves.toEqual(new Map());

      expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
      expect(groupBy).not.toHaveBeenCalled();
    });

    it("reads three events in one query of the user's own standing attendee rows", async () => {
      await read('event-1', 'event-2', 'event-3');

      expect(db.eventAttendee.findMany).toHaveBeenCalledTimes(1);
      expect(db.eventAttendee.findMany.mock.calls[0][0]?.where).toEqual({
        userId: 'user-1',
        AND: [
          { removedAt: null, event: { is: liveEventWhere() } },
          { eventId: { in: ['event-1', 'event-2', 'event-3'] } },
        ],
      });
    });

    // Without these two columns every chat reads as never read and empty.
    it('selects the read position and the latest sequence with the facts access is decided from', async () => {
      await read('event-1');

      expect(db.eventAttendee.findMany.mock.calls[0][0]?.select).toMatchObject({
        eventId: true,
        status: true,
        chatState: { select: { chatMutedAt: true, hostMutedAt: true, hostMutedUntil: true, lastReadSequence: true } },
        event: { select: { policy: expect.anything(), chatCounter: { select: { lastSequence: true } } } },
      });
    });
  });

  describe('which chats it answers for', () => {
    it('leaves out a participant while the chat is off, and keeps the host', async () => {
      attendees(
        row('event-1', { chatEnabled: false, lastSequence: 3 }),
        row('event-2', { chatEnabled: false, lastSequence: 3, slugs: HOST_SLUGS }),
      );
      unread({ 'event-1': 3, 'event-2': 3 });

      const standings = await read('event-1', 'event-2');

      expect([...standings.keys()]).toEqual(['event-2']);
    });

    it('leaves out a participant whose RSVP the read access does', async () => {
      attendees(
        row('event-1', {
          chatReadAccess: EventChatAccess.Attending,
          status: EventParticipationStatus.NotAttending,
        }),
        row('event-2', { chatReadAccess: EventChatAccess.Attending }),
      );

      const standings = await read('event-1', 'event-2');

      expect([...standings.keys()]).toEqual(['event-2']);
    });

    // The ability may be cached from before the caller joined, or hold a
    // direct denial: the history refuses them, so there is no count either.
    it("leaves out an event whose chat messages the caller's ability can't read", async () => {
      attendees(row('event-1', { lastSequence: 3 }), row('event-2', { lastSequence: 3 }));
      abilityService.currentActorCan.mockImplementation(
        (_action, _type, instance) => (instance as { eventId: string }).eventId !== 'event-1',
      );
      unread({ 'event-1': 3, 'event-2': 3 });

      const standings = await read('event-1', 'event-2');

      expect([...standings.keys()]).toEqual(['event-2']);
      expect(abilityService.currentActorCan).toHaveBeenCalledWith(Action.read, ResourceType.EventChatMessage, {
        eventId: 'event-1',
      });
    });
  });

  describe('what is unread', () => {
    it('counts the messages past the read position, deleted ones left out', async () => {
      attendees(row('event-1', { lastReadSequence: 4, lastSequence: 9 }));
      unread({ 'event-1': 3 });

      const standings = await read('event-1');

      expect(standings.get('event-1')).toEqual({ lastReadSequence: 4, unreadCount: 3, chatMutedAt: null });
      expect(groupBy).toHaveBeenCalledTimes(1);
      expect(counted()).toEqual({
        by: ['eventId'],
        where: {
          deletedAt: null,
          OR: [{ eventId: 'event-1', sequence: { gt: 4 } }],
          AND: [NOT_THEIR_OWN, MOCK_RESOURCE_CONDITION],
        },
        _count: { _all: true },
      });
    });

    // Their own send can commit between the statements that read their position
    // and those that count, and so be past the position read. No bound from the
    // first read is sure to leave it out, so the count does.
    it("leaves out the user's own messages, and keeps those of deleted accounts", async () => {
      await service.standingsOf(client(), 'user-9', [
        { eventId: 'event-1', lastReadSequence: 5, latestSequence: 6, chatMutedAt: null },
      ]);

      expect(counted().where).toMatchObject({
        AND: [{ OR: [{ authorId: null }, { authorId: { not: 'user-9' } }] }, MOCK_RESOURCE_CONDITION],
      });
    });

    // A message denied to this attendee directly is not in their history, so
    // it is not in their count: the ceiling rides in the count's where.
    it("holds the count to the caller's ceiling on chat messages", async () => {
      const ceiling = { id: { not: 'message-denied' } };
      abilityService.getCurrentResourceConditions.mockReturnValue([ceiling]);
      attendees(row('event-1', { lastSequence: 2 }));

      await read('event-1');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(
        ResourceType.EventChatMessage,
        Action.read,
      );
      expect(counted().where).toMatchObject({ AND: [NOT_THEIR_OWN, ceiling] });
    });

    it('counts many events in one query, over only those with something past the read position', async () => {
      attendees(
        row('event-1', { lastReadSequence: 4, lastSequence: 9 }),
        row('event-2', { lastReadSequence: 9, lastSequence: 9 }),
        row('event-3', { lastSequence: 2 }),
      );
      unread({ 'event-1': 5, 'event-3': 2 });

      const standings = await read('event-1', 'event-2', 'event-3');

      expect(Object.fromEntries(standings)).toEqual({
        'event-1': { lastReadSequence: 4, unreadCount: 5, chatMutedAt: null },
        'event-2': { lastReadSequence: 9, unreadCount: 0, chatMutedAt: null },
        'event-3': { lastReadSequence: 0, unreadCount: 2, chatMutedAt: null },
      });
      expect(groupBy).toHaveBeenCalledTimes(1);
      expect(counted().where).toMatchObject({
        OR: [
          { eventId: 'event-1', sequence: { gt: 4 } },
          { eventId: 'event-3', sequence: { gt: 0 } },
        ],
      });
    });

    it.each([
      ['the read position is the latest message', { lastReadSequence: 9, lastSequence: 9 }],
      ['no message was ever sent', {}],
    ])('answers 0 with no count query when %s', async (_why, options) => {
      attendees(row('event-1', options));

      const standings = await read('event-1');

      expect(standings.get('event-1')?.unreadCount).toBe(0);
      expect(groupBy).not.toHaveBeenCalled();
    });

    // Every message past the read position may have been deleted, or be
    // denied to the caller, which leaves no group for the event.
    it('answers 0 for a chat the count groups nothing for', async () => {
      attendees(row('event-1', { lastReadSequence: 4, lastSequence: 9 }));

      const standings = await read('event-1');

      expect(standings.get('event-1')).toEqual({ lastReadSequence: 4, unreadCount: 0, chatMutedAt: null });
      expect(groupBy).toHaveBeenCalledTimes(1);
    });
  });

  // Their own, so it is served wherever their read position is (#1551).
  describe('the chat mute', () => {
    const MUTED_AT = new Date('2026-12-24T10:00:00.000Z');

    it('is served with the standing, and is null for a chat not muted', async () => {
      attendees(row('event-1', { chatMutedAt: MUTED_AT, lastReadSequence: 0 }), row('event-2'));

      const standings = await read('event-1', 'event-2');

      expect(standings.get('event-1')?.chatMutedAt).toEqual(MUTED_AT);
      expect(standings.get('event-2')?.chatMutedAt).toBeNull();
    });

    // It silences notifications, and nothing else.
    it('leaves the unread count alone', async () => {
      attendees(row('event-1', { chatMutedAt: MUTED_AT, lastReadSequence: 4, lastSequence: 9 }));
      unread({ 'event-1': 3 });

      await expect(read('event-1')).resolves.toEqual(
        new Map([['event-1', { lastReadSequence: 4, unreadCount: 3, chatMutedAt: MUTED_AT }]]),
      );
    });
  });

  describe('readableChats', () => {
    it('answers each readable chat with its read position and latest sequence', async () => {
      attendees(row('event-1', { lastReadSequence: 4, lastSequence: 9 }), row('event-2'));

      await expect(
        service.readableChats(client(), 'user-9', { status: EventParticipationStatus.Attending }),
      ).resolves.toEqual([
        { eventId: 'event-1', lastReadSequence: 4, latestSequence: 9, chatMutedAt: null },
        { eventId: 'event-2', lastReadSequence: 0, latestSequence: 0, chatMutedAt: null },
      ]);
    });

    // Both hold an `event` key: spread into one object, the caller's would
    // replace the live-event test.
    it("keeps the caller's narrowing beside the standing rows' own, never over it", async () => {
      await service.readableChats(client(), 'user-9', { event: { is: { householdId: 'household-1' } } });

      expect(db.eventAttendee.findMany.mock.calls[0][0]?.where).toEqual({
        userId: 'user-9',
        AND: [{ removedAt: null, event: { is: liveEventWhere() } }, { event: { is: { householdId: 'household-1' } } }],
      });
    });
  });
});
