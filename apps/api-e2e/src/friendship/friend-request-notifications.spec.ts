import { FriendshipStatus, NotificationType } from '@bge/database';
import type { Actors, SessionActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import type { UnreadNotificationWire } from '../notification/notification-wire';
import { unreadWhen } from '../notification/unread-poll';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { friendshipEnvelope } from './friendship-wire';

type Unread = readonly UnreadNotificationWire[];

/**
 * The friend request notifications, driven over HTTP and read back through
 * `GET /api/notifications/unread` (#1649):
 *
 * - a request tells its addressee, and an accept tells the requester;
 * - a request asked again while the addressee's notification of it is unread sends
 *   no second one;
 * - a request that ends unanswered takes the addressee's unread notification along.
 *
 * The listener runs after the response to the request that caused it, so each
 * test polls for what it expects. Where a user must NOT be told again, the
 * test sends them a later notification and waits for that one before
 * checking: a fixed sleep would pass as well if the listener never ran.
 *
 * That later notification shows the listener is running, but nothing orders
 * its handler after the held-back one: the two run independently. So the
 * hold-back check here is a smoke test of the whole path. The listener's unit
 * spec is what pins that a repeat request writes nothing.
 */
describe('friend request notifications', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const requestFriendship = async (requester: SessionActor, addressee: SessionActor) =>
    friendshipEnvelope(
      await request(baseUrl)
        .post('/api/friendships')
        .set(requester.headers)
        .send({ addresseeId: addressee.user.id })
        .expect(201),
      'POST /api/friendships',
    );

  const answer = async (actor: SessionActor, friendshipId: string, status: FriendshipStatus) =>
    friendshipEnvelope(
      await request(baseUrl).patch(`/api/friendships/${friendshipId}`).set(actor.headers).send({ status }).expect(200),
      'PATCH /api/friendships/:id',
    );

  /** A user's display name, or their username when it is unset or empty: how a notification names them. */
  const nameOf = async (actor: SessionActor) => {
    const profile = await db.client.userProfile.findUnique({ where: { userId: actor.user.id } });

    return profile?.displayName || actor.user.username;
  };

  const unread = (actor: SessionActor, predicate: (unread: Unread) => boolean) => unreadWhen(baseUrl, actor, predicate);

  /** The notifications of one type, about one friendship. */
  const about = (list: Unread, type: NotificationType, friendshipId: string) =>
    list.filter(
      (notification) => notification.type === type && notification.payload?.['friendshipId'] === friendshipId,
    );

  const holds = (type: NotificationType, friendshipId: string) => (list: Unread) =>
    about(list, type, friendshipId).length > 0;

  it('tells the addressee of a request, and the requester once it is accepted (#1649)', async () => {
    const [riley, sam] = await Promise.all([actors.user(), actors.user()]);

    const friendship = await requestFriendship(riley, sam);

    const told = await unread(sam, holds(NotificationType.FriendRequestReceived, friendship.id));

    expect(about(told, NotificationType.FriendRequestReceived, friendship.id)).toEqual([
      expect.objectContaining({
        payload: { friendshipId: friendship.id, requesterId: riley.user.id, requesterName: await nameOf(riley) },
        target: { kind: 'friendRequest', friendshipId: friendship.id },
      }),
    ]);

    await answer(sam, friendship.id, FriendshipStatus.Accepted);

    const accepted = await unread(riley, holds(NotificationType.FriendRequestAccepted, friendship.id));

    expect(about(accepted, NotificationType.FriendRequestAccepted, friendship.id)).toEqual([
      expect.objectContaining({
        payload: { addresseeId: sam.user.id, addresseeName: await nameOf(sam), friendshipId: friendship.id },
        target: { kind: 'user', userId: sam.user.id },
      }),
    ]);
  });

  it('clears the unread notification of a withdrawn request, and holds back a repeat while one is unread (#1649)', async () => {
    const [riley, sam, sentinel] = await Promise.all([actors.user(), actors.user(), actors.user()]);

    const friendship = await requestFriendship(riley, sam);
    await unread(sam, holds(NotificationType.FriendRequestReceived, friendship.id));

    // Withdrawn unanswered: the notification would tell Sam of a request that is gone.
    await answer(riley, friendship.id, FriendshipStatus.Withdrawn);
    await unread(sam, (list) => about(list, NotificationType.FriendRequestReceived, friendship.id).length === 0);

    // Asked again, the request keeps its id and Sam is told of it again.
    const again = await requestFriendship(riley, sam);
    expect(again.id).toBe(friendship.id);
    await unread(sam, holds(NotificationType.FriendRequestReceived, friendship.id));

    // Declined, the notification stays: Sam answered it. Asked once more while it is
    // still unread, no second notification is sent.
    await answer(sam, friendship.id, FriendshipStatus.Declined);
    await requestFriendship(riley, sam);

    // The sentinel's request is the later notification waited for. A smoke
    // check only: see the note at the top of the file.
    const sentinelRequest = await requestFriendship(sentinel, sam);
    const list = await unread(sam, holds(NotificationType.FriendRequestReceived, sentinelRequest.id));

    expect(about(list, NotificationType.FriendRequestReceived, friendship.id)).toHaveLength(1);
  });
});
