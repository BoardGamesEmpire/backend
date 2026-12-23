import type { Prisma } from '@bge/database';
import { EventParticipationStatus, SystemRole } from '@bge/database';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService } from '@bge/testing';
import { ChatHostUnmutedEvent } from '../events/chat.events';
import { endHostMuteOfModeratorWithin } from './host-mute';

const NOW = new Date('2026-12-21T12:00:00.000Z');
const MUTED_AT = new Date('2026-12-21T10:00:00.000Z');
const PAST = new Date('2026-12-21T11:00:00.000Z');
const AHEAD = new Date('2026-12-21T13:00:00.000Z');

const MODERATE = { permission: { slug: 'delete:event_chat_message' } };
const POST = { permission: { slug: 'create:event_chat_message' } };

/** The attendee's row as read once their new event role is written: an event moderator under a host mute. */
const row = (overrides: object = {}) => ({
  id: 'attendee-1',
  eventId: 'event-1',
  userId: 'user-1',
  status: EventParticipationStatus.Attending,
  role: { role: { name: SystemRole.EventModerator, permissions: [POST, MODERATE] } },
  event: { cancelledAt: null, archivedAt: null, policy: null },
  chatState: { hostMutedAt: MUTED_AT, hostMutedUntil: AHEAD },
  ...overrides,
});

describe('endHostMuteOfModeratorWithin (#1171)', () => {
  let db: MockDatabaseService;

  const end = (attendee: object | null) => {
    db.eventAttendee.findUnique.mockResolvedValue(attendee as never);

    return endHostMuteOfModeratorWithin(db as unknown as Prisma.TransactionClient, 'attendee-1', NOW);
  };

  beforeEach(() => {
    db = createMockDatabaseService();
  });

  const expectCleared = () =>
    expect(db.eventChatState.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { attendeeId: 'attendee-1' },
        data: { hostMutedAt: null, hostMutedUntil: null },
      }),
    );

  it('ends a host mute that holds once the attendee moderates', async () => {
    const event = await end(row());

    expectCleared();
    expect(event).toBeInstanceOf(ChatHostUnmutedEvent);
    expect(event).toMatchObject({
      before: { id: 'attendee-1', eventId: 'event-1', userId: 'user-1', hostMutedAt: MUTED_AT, hostMutedUntil: AHEAD },
      after: { id: 'attendee-1', eventId: 'event-1', userId: 'user-1', hostMutedAt: null, hostMutedUntil: null },
    });
  });

  it('clears one past its end, and announces nothing', async () => {
    await expect(end(row({ chatState: { hostMutedAt: MUTED_AT, hostMutedUntil: PAST } }))).resolves.toBeNull();

    expectCleared();
  });

  // Decided by the grant, never the role's name (#1552).
  it("leaves the mute of an attendee who doesn't moderate", async () => {
    await expect(
      end(row({ role: { role: { name: SystemRole.EventModerator, permissions: [POST] } } })),
    ).resolves.toBeNull();

    expect(db.eventChatState.update).not.toHaveBeenCalled();
  });

  it.each<[string, object | null]>([
    ['no chat state', row({ chatState: null })],
    ['no mute stored', row({ chatState: { hostMutedAt: null, hostMutedUntil: null } })],
    ['no account', row({ userId: null, chatState: null })],
    ['no row', null],
  ])('writes nothing with %s', async (_what, attendee) => {
    await expect(end(attendee)).resolves.toBeNull();

    expect(db.eventChatState.update).not.toHaveBeenCalled();
  });
});
