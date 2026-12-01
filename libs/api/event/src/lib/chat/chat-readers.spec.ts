import type { Prisma } from '@bge/database';
import { EventChatAccess, EventParticipationStatus, liveEventWhere, SystemRole } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import type { ChatPolicy } from './chat-facts';
import { CHAT_FACTS_SELECT } from './chat-facts';
import { chatReaders } from './chat-readers';

const NOW = new Date('2026-11-26T12:00:00.000Z');

const READ = { permission: { slug: 'read:event_chat_message' } };
const MODERATE = { permission: { slug: 'delete:event_chat_message' } };

const POLICY: ChatPolicy = {
  chatEnabled: true,
  chatReadAccess: EventChatAccess.AllAttendees,
  chatPostAccess: EventChatAccess.AllAttendees,
  chatSpectatorsMayPost: false,
};

/** An attendee row as the readers' read selects it: an attending participant's, unless overridden. */
const row = (userId: string, overrides: object = {}, policy: Partial<ChatPolicy> = {}) => ({
  id: `attendee-of-${userId}`,
  userId,
  status: EventParticipationStatus.Attending,
  role: { role: { name: SystemRole.EventParticipant, permissions: [READ] } },
  event: { cancelledAt: null, archivedAt: null, policy: { ...POLICY, ...policy } },
  chatState: null,
  user: { isAnonymous: false },
  ...overrides,
});

const HOST = { role: { role: { name: SystemRole.EventHost, permissions: [READ, MODERATE] } } };

describe('chatReaders (#1545)', () => {
  let db: MockDatabaseService;

  const readers = (...userIds: string[]) =>
    chatReaders(db as unknown as Prisma.TransactionClient, 'event-1', userIds, NOW);

  const found = (...rows: object[]) => db.eventAttendee.findMany.mockResolvedValue(rows as never);

  beforeEach(() => {
    db = createMockDatabaseService();
    found();
  });

  it('asks nothing for no users', async () => {
    await expect(readers()).resolves.toEqual(new Set());
    expect(db.eventAttendee.findMany).not.toHaveBeenCalled();
  });

  // One read for every user, leaving out the attendees a host removed (#551)
  // and an event that isn't live (#992), as one user's facts do.
  it("reads the users' attendee rows once, with the facts access is decided from", async () => {
    await readers('user-1', 'user-2');

    expect(db.eventAttendee.findMany).toHaveBeenCalledTimes(1);
    expect(db.eventAttendee.findMany).toHaveBeenCalledWith({
      where: {
        eventId: 'event-1',
        userId: { in: ['user-1', 'user-2'] },
        removedAt: null,
        event: { is: liveEventWhere() },
      },
      select: { ...CHAT_FACTS_SELECT, userId: true, user: { select: { isAnonymous: true } } },
    });
  });

  it('names a repeated user once', async () => {
    found(row('user-1'));

    await expect(readers('user-1', 'user-1')).resolves.toEqual(new Set(['user-1']));
    expect(db.eventAttendee.findMany.mock.calls[0][0]?.where).toMatchObject({ userId: { in: ['user-1'] } });
  });

  // A removed attendee is left out by the read's where, so it finds no row.
  it('answers the user ids of those who read, and leaves out anyone with no row', async () => {
    found(row('user-1'), row('user-3'));

    await expect(readers('user-1', 'removed', 'user-3', 'stranger')).resolves.toEqual(new Set(['user-1', 'user-3']));
  });

  // `isAnonymous` is nullable, and only true says the user is anonymous. An
  // anonymous user is refused the chat, so they are not one of its readers.
  it.each<[boolean | null, string[]]>([
    [true, []],
    [false, ['user-1']],
    [null, ['user-1']],
  ])('with isAnonymous %s, answers %j', async (isAnonymous, expected) => {
    found(row('user-1', { user: { isAnonymous } }));

    await expect(readers('user-1')).resolves.toEqual(new Set(expected));
  });

  it('leaves out an attendee with no event role (#551)', async () => {
    found(row('user-1', { role: null }), row('user-2'));

    await expect(readers('user-1', 'user-2')).resolves.toEqual(new Set(['user-2']));
  });

  it('leaves out an attendee whose event role does not hold the read (#772)', async () => {
    found(row('user-1', { role: { role: { name: SystemRole.EventSpectator, permissions: [] } } }), row('user-2'));

    await expect(readers('user-1', 'user-2')).resolves.toEqual(new Set(['user-2']));
  });

  it('leaves out an attendee whose RSVP the read access does not admit (#1544)', async () => {
    const level = { chatReadAccess: EventChatAccess.Attending };
    found(row('user-1', { status: EventParticipationStatus.Maybe }, level), row('user-2', {}, level));

    await expect(readers('user-1', 'user-2')).resolves.toEqual(new Set(['user-2']));
  });

  it('keeps a moderator, and no one else, with the chat off (#1544)', async () => {
    found(row('host', HOST, { chatEnabled: false }), row('user-2', {}, { chatEnabled: false }));

    await expect(readers('host', 'user-2')).resolves.toEqual(new Set(['host']));
  });

  it('keeps a reader who may not post, under a host mute or in a cancelled event', async () => {
    found(
      row('muted', { chatState: { hostMutedAt: new Date(0), hostMutedUntil: null } }),
      row('cancelled', { event: { cancelledAt: new Date(0), archivedAt: null, policy: POLICY } }),
    );

    await expect(readers('muted', 'cancelled')).resolves.toEqual(new Set(['muted', 'cancelled']));
  });
});
