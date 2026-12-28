import type { Actor } from '@bge/actor-context';
import { AuditContextService } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import {
  Action,
  EventChatAccess,
  EventParticipationStatus,
  liveEventWhere,
  Prisma,
  ResourceType,
  SystemRole,
} from '@bge/database';
import { AbilityService, ScopeComposer } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createMockDatabaseService,
  createTestingModuleWithDb,
  MOCK_RESOURCE_CONDITION,
} from '@bge/testing';
import { Http } from '@status/codes';
import { ChatStandingService } from '../read-position/chat-standing.service';
import { ChatListService } from './chat-list.service';
import { ListEventChatsQueryDto } from './list-event-chats.query.dto';

const USER: Actor = { kind: 'user', userId: 'user-1' };

interface RowOptions {
  chatEnabled?: boolean;
  chatReadAccess?: EventChatAccess;
  lastReadSequence?: number;
  lastSequence?: number;
  status?: EventParticipationStatus;
}

/** The attendee row the standing read selects, for a chat with messages in it. */
const row = (eventId: string, options: RowOptions = {}) => {
  const {
    chatEnabled = true,
    chatReadAccess = EventChatAccess.AllAttendees,
    lastReadSequence = 0,
    lastSequence = 3,
    status = EventParticipationStatus.Attending,
  } = options;

  return {
    id: `attendee-${eventId}`,
    eventId,
    status,
    role: {
      role: { name: SystemRole.EventParticipant, permissions: [{ permission: { slug: 'read:event_chat_message' } }] },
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
      chatCounter: { lastSequence },
    },
    chatState: { hostMutedAt: null, hostMutedUntil: null, lastReadSequence },
  };
};

const eventFields = (id: string) => ({
  id,
  title: `Night ${id}`,
  image: null,
  cancelledAt: null,
  archivedAt: null,
});

const at = (hour: number) => new Date(Date.UTC(2026, 11, 24, hour));

const query = (values: Partial<ListEventChatsQueryDto> = {}): ListEventChatsQueryDto =>
  Object.assign(new ListEventChatsQueryDto(), values);

describe('ChatListService (#1874)', () => {
  let service: ChatListService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;

  // Every read belongs to the one transaction, so it is a client of its own:
  // a read made on the plain client finds nothing stubbed there.
  let tx: MockDatabaseService;

  // Prisma's `groupBy` signature is too generic for the mock's mapped type to
  // keep its helpers, so it is held as a plain mock.
  let groupBy: jest.Mock;

  const attendees = (...rows: ReturnType<typeof row>[]) => tx.eventAttendee.findMany.mockResolvedValue(rows as never);

  /** When each event's latest chat message was sent. */
  const latest = (sentAt: Record<string, Date>) =>
    tx.eventChatMessage.findMany.mockResolvedValue(
      Object.entries(sentAt).map(([eventId, createdAt]) => ({ eventId, createdAt })) as never,
    );

  const list = (values: Partial<ListEventChatsQueryDto> = {}, actor: Actor | null = USER) =>
    service.list(actor, query(values));

  const idsOf = async (values: Partial<ListEventChatsQueryDto> = {}) =>
    (await list(values)).rows.map(({ event }) => event.id);

  /** The ids the page's event details were asked for. */
  const detailsAskedFor = () => tx.event.findMany.mock.calls[0][0]?.where;

  const threeChats = () => {
    attendees(row('event-1'), row('event-2'), row('event-3'));
    latest({ 'event-1': at(9), 'event-2': at(11), 'event-3': at(10) });
  };

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    tx = createMockDatabaseService();

    const ctx = await createTestingModuleWithDb({
      providers: [
        ChatListService,
        ChatStandingService,
        // The REAL composer, so the where asserted below is the merge the
        // attendee read actually runs.
        ScopeComposer,
        { provide: AbilityService, useValue: abilityService },
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(USER) } },
      ],
    });

    db = ctx.db;
    db.$transaction.mockImplementation(((work: (client: DatabaseService) => unknown) =>
      work(tx as unknown as DatabaseService)) as never);
    service = ctx.module.get(ChatListService);

    groupBy = tx.eventChatMessage.groupBy as unknown as jest.Mock;
    groupBy.mockResolvedValue([]);
    attendees();
    latest({});
    // In an order of its own, as `id: { in }` answers.
    tx.event.findMany.mockResolvedValue(['event-3', 'event-1', 'event-2'].map(eventFields) as never);
  });

  afterEach(() => jest.clearAllMocks());

  it.each<[string, Actor | null]>([
    ['no actor', null],
    ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
  ])('refuses %s with EVENT_CHAT_USER_REQUIRED before any query', async (_who, actor) => {
    await expect(list({}, actor)).rejects.toMatchObject({
      status: Http.Forbidden,
      response: expect.objectContaining({ code: 'EVENT_CHAT_USER_REQUIRED' }),
    });

    expect(db.$transaction).not.toHaveBeenCalled();
    expect(tx.eventAttendee.findMany).not.toHaveBeenCalled();
  });

  // So the chats, their order, the counts and `total` describe one moment.
  it('reads in one REPEATABLE READ transaction', async () => {
    await list();

    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
  });

  describe('which chats it asks for', () => {
    const narrowedTo = () => tx.eventAttendee.findMany.mock.calls[0][0]?.where;

    // A counter row exists only once a message was sent, so a chat nobody
    // ever wrote in is left out. The ceiling sits in the top-level where,
    // where the CASL extension can repair a deny-all (#559).
    it("asks for the user's events with a chat, under their Event ceiling, archived ones left out", async () => {
      await list();

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.Event, Action.read);
      expect(narrowedTo()).toEqual({
        userId: 'user-1',
        AND: [
          { removedAt: null, event: { is: liveEventWhere() } },
          { event: { is: { chatCounter: { isNot: null }, archivedAt: null, AND: [MOCK_RESOURCE_CONDITION] } } },
        ],
      });
    });

    it('asks for archived events too with includeArchived', async () => {
      await list({ includeArchived: true });

      // The whole where, so a condition on archivedAt anywhere in it fails this.
      expect(narrowedTo()).toEqual({
        userId: 'user-1',
        AND: [
          { removedAt: null, event: { is: liveEventWhere() } },
          { event: { is: { chatCounter: { isNot: null }, AND: [MOCK_RESOURCE_CONDITION] } } },
        ],
      });
    });
  });

  // Access is decided before the page is cut, so no page comes up short and
  // `total` counts nothing the caller can't open.
  it('lists and counts only the chats the user can read', async () => {
    attendees(
      row('event-1', { chatEnabled: false }),
      row('event-2', { chatReadAccess: EventChatAccess.Attending, status: EventParticipationStatus.Maybe }),
      row('event-3'),
    );
    latest({ 'event-1': at(12), 'event-2': at(11), 'event-3': at(10) });

    const page = await list({ limit: 1 });

    expect(page.total).toBe(1);
    expect(page.rows.map(({ event }) => event.id)).toEqual(['event-3']);
  });

  it("leaves out a chat the caller's ability can't read, from the page and the total", async () => {
    threeChats();
    abilityService.currentActorCan.mockImplementation(
      (_action, _type, instance) => (instance as { eventId: string }).eventId !== 'event-2',
    );

    const page = await list();

    expect(page.total).toBe(2);
    expect(page.rows.map(({ event }) => event.id)).toEqual(['event-3', 'event-1']);
  });

  describe('order and paging', () => {
    it('lists the chat with the latest message first', async () => {
      threeChats();

      await expect(idsOf()).resolves.toEqual(['event-2', 'event-3', 'event-1']);
    });

    // A locale's collation puts `B` between `a` and `c`, where code units put it
    // first, so this fails if the order comes to depend on the server's locale.
    it('breaks a tie by event id, descending, whatever the locale', async () => {
      attendees(row('event-a'), row('event-c'), row('event-B'));
      latest({ 'event-a': at(9), 'event-B': at(9), 'event-c': at(9) });
      tx.event.findMany.mockResolvedValue(['event-a', 'event-B', 'event-c'].map(eventFields) as never);

      await expect(idsOf()).resolves.toEqual(['event-c', 'event-a', 'event-B']);
    });

    it('cuts the page after sorting, and counts every chat in the total', async () => {
      threeChats();

      const page = await list({ limit: 2, page: 2 });

      expect(page.total).toBe(3);
      expect(page.rows.map(({ event }) => event.id)).toEqual(['event-1']);
    });

    it("counts and reads event details for the page's chats alone", async () => {
      threeChats();

      await list({ limit: 1 });

      expect(detailsAskedFor()).toEqual({ id: { in: ['event-2'] } });
      expect(groupBy).toHaveBeenCalledTimes(1);
      expect(groupBy.mock.calls[0][0].where.OR).toEqual([{ eventId: 'event-2', sequence: { gt: 0 } }]);
    });

    it('reads neither counts nor event details for a page past the end', async () => {
      threeChats();

      await expect(list({ limit: 2, page: 3 })).resolves.toEqual({ rows: [], total: 3 });

      expect(groupBy).not.toHaveBeenCalled();
      expect(tx.event.findMany).not.toHaveBeenCalled();
    });
  });

  it('reads nothing further when the user can read no chat', async () => {
    attendees(row('event-1', { chatEnabled: false }));

    await expect(list()).resolves.toEqual({ rows: [], total: 0 });

    expect(tx.eventChatMessage.findMany).not.toHaveBeenCalled();
    expect(groupBy).not.toHaveBeenCalled();
    expect(tx.event.findMany).not.toHaveBeenCalled();
  });

  it('serves each chat with its event, its latest message time and where the user stands', async () => {
    attendees(row('event-1', { lastReadSequence: 1 }));
    latest({ 'event-1': at(9) });
    groupBy.mockResolvedValue([{ eventId: 'event-1', _count: { _all: 2 } }]);

    await expect(list()).resolves.toEqual({
      rows: [
        {
          event: eventFields('event-1'),
          lastMessageAt: at(9),
          chat: { lastReadSequence: 1, unreadCount: 2, chatMutedAt: null },
        },
      ],
      total: 1,
    });
    expect(tx.event.findMany.mock.calls[0][0]?.select).toEqual({
      archivedAt: true,
      cancelledAt: true,
      id: true,
      image: true,
      title: true,
    });
  });

  // The time alone: a ceiling here would drop a whole chat over one message
  // denied to the caller, and the text is never read.
  it("reads each latest message's time by its number, with no ceiling and no text", async () => {
    abilityService.getCurrentResourceConditions.mockImplementation((type) =>
      type === ResourceType.EventChatMessage ? [{ id: { not: 'message-denied' } }] : [],
    );
    attendees(row('event-1', { lastSequence: 7 }), row('event-2', { lastSequence: 2 }));
    latest({ 'event-1': at(9), 'event-2': at(8) });

    await list();

    expect(tx.eventChatMessage.findMany).toHaveBeenCalledTimes(1);
    expect(tx.eventChatMessage.findMany.mock.calls[0][0]).toEqual({
      where: {
        OR: [
          { eventId: 'event-1', sequence: 7 },
          { eventId: 'event-2', sequence: 2 },
        ],
      },
      select: { createdAt: true, eventId: true },
    });
  });

  // A send commits its number and its message together, so the snapshot finds
  // every row. A chat without one has no time to sort by.
  it('leaves out, of the page and the total, a chat whose latest message has no row', async () => {
    attendees(row('event-1'), row('event-2'));
    latest({ 'event-2': at(9) });

    const page = await list();

    expect(page.total).toBe(1);
    expect(page.rows.map(({ event }) => event.id)).toEqual(['event-2']);
  });
});
