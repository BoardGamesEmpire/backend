import { FriendshipStatus, ResourceType } from '@bge/database';
import type { FriendshipSnapshot } from './friendship.events';
import {
  FriendRequestedEvent,
  FriendshipEvents,
  FriendshipRemovedEvent,
  FriendshipRespondedEvent,
  friendshipSnapshot,
} from './friendship.events';

const NOW = new Date('2026-12-07T12:00:00.000Z');

const snapshot = (overrides: Partial<FriendshipSnapshot> = {}): FriendshipSnapshot => ({
  id: 'f-1',
  requesterId: 'user-riley',
  addresseeId: 'user-sam',
  status: FriendshipStatus.Pending,
  respondedAt: null,
  ...overrides,
});

describe('friendship domain events (#1649)', () => {
  // The request's message is the requester's own words to the addressee; the
  // audit record of a request is kept no fuller than an invite's.
  it('friendshipSnapshot drops message and timestamps', () => {
    const row = { ...snapshot(), message: 'hi', createdAt: NOW, updatedAt: NOW, pairKey: 'a:b' };

    expect(Object.keys(friendshipSnapshot(row as never)).sort()).toEqual([
      'addresseeId',
      'id',
      'requesterId',
      'respondedAt',
      'status',
    ]);
  });

  it('records a first request as a create, and a repurposed one as an update', () => {
    const first = new FriendRequestedEvent(null, snapshot(), NOW, NOW);
    const repeat = new FriendRequestedEvent(snapshot({ status: FriendshipStatus.Declined }), snapshot(), NOW, NOW);

    expect(first.action).toBe('create');
    expect(repeat.action).toBe('update');
  });

  it('records an answer as an update and a removal as a delete', () => {
    const answered = new FriendshipRespondedEvent(snapshot(), snapshot({ status: FriendshipStatus.Accepted }), NOW);
    const removed = new FriendshipRemovedEvent(snapshot(), NOW);

    expect(answered.action).toBe('update');
    expect(removed.action).toBe('delete');
  });

  it('names the friendship as the subject of each event', () => {
    const events = [
      new FriendRequestedEvent(null, snapshot(), NOW, NOW),
      new FriendshipRespondedEvent(snapshot(), snapshot({ status: FriendshipStatus.Accepted }), NOW),
      new FriendshipRemovedEvent(snapshot(), NOW),
    ];

    for (const event of events) {
      expect(event).toMatchObject({ subject: ResourceType.Friendship, subjectId: 'f-1', initiatedAt: NOW });
    }

    expect([FriendRequestedEvent, FriendshipRespondedEvent, FriendshipRemovedEvent].map((e) => e.eventName)).toEqual([
      FriendshipEvents.Requested,
      FriendshipEvents.Responded,
      FriendshipEvents.Removed,
    ]);
  });
});
