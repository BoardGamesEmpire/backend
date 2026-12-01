import type { Actor } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { Prisma } from '@bge/database';
import { EventParticipationStatus, SystemRole } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, rawQueryText } from '@bge/testing';
import { Http } from '@status/codes';
import { lockChatReader } from './chat-lock';

const NOW = new Date('2026-11-26T12:00:00.000Z');
const USER: Actor = { kind: 'user', userId: 'user-1' };

/** An attending participant's row, as the facts read selects it, under the event policy's defaults. */
const row = (overrides: object = {}) => ({
  id: 'attendee-1',
  status: EventParticipationStatus.Attending,
  role: {
    role: {
      name: SystemRole.EventParticipant,
      permissions: [
        { permission: { slug: 'read:event_chat_message' } },
        { permission: { slug: 'create:event_chat_message' } },
      ],
    },
  },
  event: { cancelledAt: null, archivedAt: null, policy: null },
  chatState: null,
  ...overrides,
});

const isAttendeeLock = (query: unknown): boolean => /FROM event_attendees/.test(rawQueryText(query));

describe('lockChatReader (#1545)', () => {
  let tx: MockDatabaseService;

  /** Each statement and read in the order they ran: the mocks count their calls apart. */
  let order: { statement: string; values?: unknown[] }[];

  const lock = (actor: Actor | null, now: Date | undefined = NOW) =>
    lockChatReader(tx as unknown as Prisma.TransactionClient, actor, 'event-1', now);

  beforeEach(() => {
    order = [];
    tx = createMockDatabaseService();
    tx.$queryRaw.mockImplementation((async (query: Prisma.Sql) => {
      order.push({ statement: rawQueryText(query), values: query.values });

      return isAttendeeLock(query) ? [{ id: 'attendee-1' }] : [];
    }) as never);
    tx.eventAttendee.findFirst.mockImplementation((async () => {
      order.push({ statement: 'facts' });

      return row();
    }) as never);
  });

  it("takes the caller's user row, then the event's row, then their attendee row, then reads the facts", async () => {
    await lock(USER);

    expect(order).toEqual([
      { statement: 'SELECT id FROM users WHERE id = ? FOR KEY SHARE', values: ['user-1'] },
      { statement: 'SELECT id FROM events WHERE id = ? FOR SHARE', values: ['event-1'] },
      {
        statement: 'SELECT id FROM event_attendees WHERE event_id = ? AND user_id = ? FOR SHARE',
        values: ['event-1', 'user-1'],
      },
      { statement: 'facts' },
    ]);
  });

  it('answers the access the facts read under the locks give', async () => {
    await expect(lock(USER)).resolves.toMatchObject({
      canRead: true,
      attendeeId: 'attendee-1',
      post: { allowed: true },
    });
  });

  // With no row to lock, an invite accept could seat the caller after the lock
  // and before the facts read, and nothing would hold their RSVP or a removal.
  it('refuses a caller with no attendee row to lock with 404 EVENT_CHAT_NOT_FOUND, and reads no facts', async () => {
    tx.$queryRaw.mockResolvedValue([]);

    await expect(lock(USER)).rejects.toMatchObject({
      status: Http.NotFound,
      response: { code: 'EVENT_CHAT_NOT_FOUND' },
    });
    expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
    expect(tx.eventAttendee.findFirst).not.toHaveBeenCalled();
  });

  // The facts read answers a deleted event and a removed attendee alike. The
  // event's own liveness check is not run: its 404 carries no code.
  it('refuses a chat the facts do not find with 404 EVENT_CHAT_NOT_FOUND, and no liveness check of its own', async () => {
    tx.eventAttendee.findFirst.mockResolvedValue(null);

    await expect(lock(USER)).rejects.toMatchObject({
      status: Http.NotFound,
      response: { code: 'EVENT_CHAT_NOT_FOUND' },
    });
    expect(tx.event.count).not.toHaveBeenCalled();
    expect(tx.event.findUnique).not.toHaveBeenCalled();
  });

  it('refuses a reader the access decision refuses', async () => {
    tx.eventAttendee.findFirst.mockResolvedValue(
      row({
        event: {
          cancelledAt: null,
          archivedAt: null,
          policy: {
            chatEnabled: false,
            chatReadAccess: 'AllAttendees',
            chatPostAccess: 'AllAttendees',
            chatSpectatorsMayPost: false,
          },
        },
      }) as never,
    );

    await expect(lock(USER)).rejects.toMatchObject({ status: Http.Forbidden, response: { code: 'EVENT_CHAT_OFF' } });
  });

  // A wait on the locks can outlast a host mute, so the moment it is judged at
  // is read once they are held, not when the call began.
  it('judges a host mute at a moment read after the locks, when given none', async () => {
    const until = new Date(NOW.getTime() + 1_000);
    jest.useFakeTimers({ now: NOW });

    try {
      tx.$queryRaw.mockImplementation((async (query: Prisma.Sql) => {
        jest.setSystemTime(until);

        return isAttendeeLock(query) ? [{ id: 'attendee-1' }] : [];
      }) as never);
      tx.eventAttendee.findFirst.mockResolvedValue(
        row({ chatState: { hostMutedAt: new Date(0), hostMutedUntil: until } }) as never,
      );

      await expect(lockChatReader(tx as unknown as Prisma.TransactionClient, USER, 'event-1')).resolves.toMatchObject({
        post: { allowed: true },
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it.each<[string, Actor | null]>([
    ['a missing actor', null],
    ['an API key', { kind: 'apiKey', apiKeyId: 'key-1', userId: 'user-1' }],
    ['a plugin acting for a user', { kind: 'plugin', pluginId: 'plugin-1', unit: SERVER_PLUGIN_UNIT, trigger: USER }],
    ['the system', { kind: 'system', reason: 'test' }],
    ['a foreign system', { kind: 'external', system: 'gateway', identifier: 'gw-1' }],
    ['an anonymous user', { kind: 'anonymous', userId: 'user-1' }],
  ])('refuses %s with 403 EVENT_CHAT_USER_REQUIRED, with no query', async (_name, actor) => {
    await expect(lock(actor)).rejects.toMatchObject({
      status: Http.Forbidden,
      response: { code: 'EVENT_CHAT_USER_REQUIRED' },
    });
    expect(order).toEqual([]);
  });
});
