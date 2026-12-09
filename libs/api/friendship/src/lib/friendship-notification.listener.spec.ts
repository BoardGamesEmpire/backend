import type { Prisma } from '@bge/database';
import { FriendshipStatus, NotificationType } from '@bge/database';
import { NotificationsService } from '@bge/notifications-service';
import type { MockDatabaseService } from '@bge/testing';
import { createMockDatabaseService, createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { FriendshipNotificationListener } from './friendship-notification.listener';
import type { FriendshipSnapshot } from './friendship.events';
import { FriendRequestedEvent, FriendshipRemovedEvent, FriendshipRespondedEvent } from './friendship.events';

const NOW = new Date('2026-12-07T12:00:00.000Z');
/** The row's `updatedAt` as the request wrote it. */
const WRITTEN = new Date('2026-12-07T12:00:00.005Z');

const FRIENDSHIP_ID = 'f-1';
const RILEY = 'user-riley';
const SAM = 'user-sam';

/** Prisma's delegate types want full rows; the listener selects narrower ones. */
const resolves = (value: unknown) => value as never;

/** Riley's request to Sam, Pending unless a test says otherwise. */
const snapshot = (overrides: Partial<FriendshipSnapshot> = {}): FriendshipSnapshot => ({
  id: FRIENDSHIP_ID,
  requesterId: RILEY,
  addresseeId: SAM,
  status: FriendshipStatus.Pending,
  respondedAt: null,
  ...overrides,
});

const requested = (before: FriendshipSnapshot | null = null) =>
  new FriendRequestedEvent(before, snapshot(), NOW, WRITTEN);

const responded = (after: Partial<FriendshipSnapshot>, before: Partial<FriendshipSnapshot> = {}) =>
  new FriendshipRespondedEvent(snapshot(before), snapshot({ respondedAt: NOW, ...after }), NOW);

const removed = (before: Partial<FriendshipSnapshot> = {}) => new FriendshipRemovedEvent(snapshot(before), NOW);

/** A user as the listener reads their name. */
const named = (username: string, displayName: string | null) => ({ username, profile: { displayName } });

/** The stored friendship, as the listener re-reads it. */
const storedRow = (overrides: Record<string, unknown> = {}) => ({
  status: FriendshipStatus.Pending,
  requesterId: RILEY,
  addresseeId: SAM,
  updatedAt: WRITTEN,
  requester: named('riley', 'Riley'),
  addressee: named('sam', 'Sam'),
  ...overrides,
});

/** The addressee's unread notification of this request, as both the hold-back and the clean-up find it. */
const unreadNotificationOf = (userId: string) => ({
  userId,
  type: NotificationType.FriendRequestReceived,
  read: false,
  payload: { path: ['friendshipId'], equals: FRIENDSHIP_ID },
});

describe('FriendshipNotificationListener (#1649)', () => {
  let listener: FriendshipNotificationListener;
  let db: MockDatabaseService;
  let tx: MockDatabaseService;
  let notifications: jest.Mocked<Pick<NotificationsService, 'create'>>;
  let loggedError: jest.SpyInstance;

  beforeEach(async () => {
    notifications = { create: jest.fn().mockResolvedValue(undefined) };

    const { module, db: mockDb } = await createTestingModuleWithDb({
      providers: [FriendshipNotificationListener, { provide: NotificationsService, useValue: notifications }],
    });

    listener = module.get(FriendshipNotificationListener);
    db = mockDb;

    // The handlers that lock the row run in a transaction. Its client is a
    // mock of its own, so a read or write sent to `db` instead fails the test.
    tx = createMockDatabaseService();
    db.$transaction.mockImplementation(((work: (client: MockDatabaseService) => Promise<unknown>) =>
      work(tx)) as never);
    tx.friendship.findUnique.mockResolvedValue(resolves(storedRow()));
    tx.notification.findFirst.mockResolvedValue(null);
    tx.notification.deleteMany.mockResolvedValue(resolves({ count: 0 }));

    // The handler logs its own failure and resolves, so a test that expects
    // nothing sent would pass just as well if the handler threw before its
    // guard. An error logged therefore fails the test, unless the test made
    // it fail on purpose and cleared it.
    loggedError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
  });

  afterEach(() => {
    // Read before the restore, so a failure here still leaves the next test a real logger.
    const errorsLogged = [...loggedError.mock.calls];

    jest.restoreAllMocks();

    expect(errorsLogged).toEqual([]);
  });

  describe('a friend request', () => {
    it('notifies the addressee of a new friend request', async () => {
      await listener.onRequested(requested());

      // Written in the transaction that holds the row lock.
      expect(notifications.create).toHaveBeenCalledWith(
        {
          userId: SAM,
          type: NotificationType.FriendRequestReceived,
          payload: { friendshipId: FRIENDSHIP_ID, requesterId: RILEY, requesterName: 'Riley' },
        },
        tx,
      );
      // The hold-back looks only at the addressee's unread notifications of this friendship.
      expect(tx.notification.findFirst).toHaveBeenCalledWith({
        where: unreadNotificationOf(SAM),
        select: { id: true },
      });
      // The lock, the read and the hold-back all go through the transaction.
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.friendship.findUnique).not.toHaveBeenCalled();
      expect(db.notification.findFirst).not.toHaveBeenCalled();
    });

    // A request withdrawn and asked again keeps the row, so the later
    // request's handler can run first and its notification be read before
    // this one runs. The row is Pending from the same requester either way;
    // only its write time tells the two apart.
    it('skips a request the row was written over since: the later write tells of itself', async () => {
      tx.friendship.findUnique.mockResolvedValue(resolves(storedRow({ updatedAt: new Date(WRITTEN.getTime() + 1) })));

      await listener.onRequested(requested());

      expect(notifications.create).not.toHaveBeenCalled();
      expect(tx.notification.findFirst).not.toHaveBeenCalled();
    });

    // The friendship row is reused, and a request's handlers run in any
    // order: each locks the row before it reads it, so the next friendship
    // write and the next handler both wait until it has written.
    it('locks the friendship row before it reads it', async () => {
      const order: string[] = [];
      tx.$queryRaw.mockImplementation((() => {
        order.push('lock');
        return Promise.resolve([]);
      }) as never);
      tx.friendship.findUnique.mockImplementation((() => {
        order.push('read');
        return Promise.resolve(storedRow());
      }) as never);

      await listener.onRequested(requested());

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['lock', 'read']);
      const [lock] = tx.$queryRaw.mock.calls[0] as unknown as [Prisma.Sql];
      expect(lock.text).toBe('SELECT id FROM friendships WHERE id = $1 FOR UPDATE');
      expect(lock.values).toEqual([FRIENDSHIP_ID]);
    });

    // A declined or withdrawn request asked again keeps its friendship id, so
    // the addressee's unread notification of it already says what a second would.
    it('skips a request whose addressee still has an unread notification of it', async () => {
      tx.notification.findFirst.mockResolvedValue(resolves({ id: 'n-1' }));

      await listener.onRequested(requested(snapshot({ status: FriendshipStatus.Withdrawn })));

      expect(notifications.create).not.toHaveBeenCalled();
    });

    // Only an unread notification holds a new one back: once the addressee has read
    // it, a repeat request is news again.
    it('notifies again once the earlier notification was read', async () => {
      await listener.onRequested(
        requested(snapshot({ requesterId: SAM, addresseeId: RILEY, status: FriendshipStatus.Declined })),
      );

      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(expect.objectContaining({ userId: SAM }), tx);
    });

    // The handler runs after the request answered: by then it may have been
    // withdrawn, answered or deleted, and a notification of it would be false.
    it.each([
      ['withdrawn', resolves(storedRow({ status: FriendshipStatus.Withdrawn }))],
      ['accepted', resolves(storedRow({ status: FriendshipStatus.Accepted }))],
      ['asked again the other way', resolves(storedRow({ requesterId: SAM, addresseeId: RILEY }))],
      ['deleted', null],
    ])('skips a request no longer pending when the handler runs: %s', async (_case, row) => {
      tx.friendship.findUnique.mockResolvedValue(row);

      await listener.onRequested(requested());

      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('names the requester by username when the display name is empty', async () => {
      tx.friendship.findUnique.mockResolvedValue(resolves(storedRow({ requester: named('riley', '') })));

      await listener.onRequested(requested());

      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({ payload: expect.objectContaining({ requesterName: 'riley' }) }),
        tx,
      );
    });

    it('names the requester by username when they have no profile', async () => {
      tx.friendship.findUnique.mockResolvedValue(
        resolves(storedRow({ requester: { username: 'riley', profile: null } })),
      );

      await listener.onRequested(requested());

      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({ payload: expect.objectContaining({ requesterName: 'riley' }) }),
        tx,
      );
    });
  });

  describe('an answer', () => {
    it('notifies the requester when the addressee accepts', async () => {
      db.friendship.findUnique.mockResolvedValue(resolves(storedRow({ status: FriendshipStatus.Accepted })));

      await listener.onResponded(responded({ status: FriendshipStatus.Accepted }));

      expect(notifications.create).toHaveBeenCalledWith({
        userId: RILEY,
        type: NotificationType.FriendRequestAccepted,
        payload: { addresseeId: SAM, addresseeName: 'Sam', friendshipId: FRIENDSHIP_ID },
      });
      expect(tx.notification.deleteMany).not.toHaveBeenCalled();
    });

    // An unfriend or a block between the accept and the handler leaves
    // nothing to tell the requester of.
    it.each([
      ['blocked', resolves(storedRow({ status: FriendshipStatus.Blocked }))],
      ['deleted', null],
    ])('skips an accept no longer standing when the handler runs: %s', async (_case, row) => {
      db.friendship.findUnique.mockResolvedValue(row);

      await listener.onResponded(responded({ status: FriendshipStatus.Accepted }));

      expect(notifications.create).not.toHaveBeenCalled();
    });

    it("a decline notifies nobody and leaves the addressee's notification", async () => {
      await listener.onResponded(responded({ status: FriendshipStatus.Declined }));

      expect(notifications.create).not.toHaveBeenCalled();
      expect(tx.notification.deleteMany).not.toHaveBeenCalled();
    });

    it("a withdrawal clears the addressee's unread notification", async () => {
      tx.friendship.findUnique.mockResolvedValue(resolves(storedRow({ status: FriendshipStatus.Withdrawn })));

      await listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }));

      expect(tx.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
      expect(notifications.create).not.toHaveBeenCalled();
    });

    // A withdrawn request asked again keeps its friendship id, and the new
    // request's handler holds back for the unread notification. A withdrawal
    // cleaned up late must not delete it, or the new request goes untold.
    it('a withdrawal keeps the notification once the same requester asked again', async () => {
      await listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }));

      expect(tx.notification.deleteMany).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    // The withdrawn request was asked again by the same requester, whose
    // handler held back for the unread notification, and the addressee
    // answered that one before this clean-up ran. The notification tells of
    // a request they answered, so it stays.
    it.each([
      ['accepted', FriendshipStatus.Accepted],
      ['declined', FriendshipStatus.Declined],
    ])('a withdrawal keeps the notification of a request asked again and %s', async (_case, status) => {
      tx.friendship.findUnique.mockResolvedValue(resolves(storedRow({ status })));

      await listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }));

      expect(tx.notification.deleteMany).not.toHaveBeenCalled();
    });

    // Answered after it was asked again the other way, the row's answer is
    // the former requester's, not the answer of the request this
    // notification told of.
    it.each([
      ['pending', FriendshipStatus.Pending],
      ['accepted', FriendshipStatus.Accepted],
      ['declined', FriendshipStatus.Declined],
    ])(
      'a withdrawal clears the notification once the request was asked again the other way and is %s',
      async (_case, status) => {
        tx.friendship.findUnique.mockResolvedValue(
          resolves(storedRow({ requesterId: SAM, addresseeId: RILEY, status })),
        );

        await listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }));

        expect(tx.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
        expect(notifications.create).not.toHaveBeenCalled();
      },
    );

    it('a withdrawal locks the friendship row before it reads it', async () => {
      const order: string[] = [];
      tx.$queryRaw.mockImplementation((() => {
        order.push('lock');
        return Promise.resolve([]);
      }) as never);
      tx.friendship.findUnique.mockImplementation((() => {
        order.push('read');
        return Promise.resolve(storedRow({ status: FriendshipStatus.Withdrawn }));
      }) as never);
      tx.notification.deleteMany.mockImplementation((() => {
        order.push('delete');
        return Promise.resolve({ count: 1 });
      }) as never);

      await listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }));

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['lock', 'read', 'delete']);
    });

    // A block reorients the row so the blocker is its requester: the notification
    // to clear is the one the request's addressee got, named by `before`.
    it("a block by the addressee clears the addressee's unread notification", async () => {
      tx.friendship.findUnique.mockResolvedValue(
        resolves(storedRow({ requesterId: SAM, addresseeId: RILEY, status: FriendshipStatus.Blocked })),
      );

      await listener.onResponded(
        responded(
          { requesterId: SAM, addresseeId: RILEY, status: FriendshipStatus.Blocked },
          { requesterId: RILEY, addresseeId: SAM, status: FriendshipStatus.Pending },
        ),
      );

      expect(tx.notification.deleteMany).toHaveBeenCalledTimes(1);
      expect(tx.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it("a block by the requester clears the addressee's unread notification", async () => {
      tx.friendship.findUnique.mockResolvedValue(resolves(storedRow({ status: FriendshipStatus.Blocked })));

      await listener.onResponded(responded({ status: FriendshipStatus.Blocked }));

      expect(tx.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
    });

    it('blocking an accepted friendship notifies nobody', async () => {
      await listener.onResponded(
        responded({ status: FriendshipStatus.Blocked }, { status: FriendshipStatus.Accepted, respondedAt: NOW }),
      );

      expect(notifications.create).not.toHaveBeenCalled();
      expect(tx.notification.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('a removal', () => {
    it("removing a pending request clears the addressee's unread notification", async () => {
      tx.friendship.findUnique.mockResolvedValue(null);

      await listener.onRemoved(removed());

      expect(tx.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it.each([FriendshipStatus.Accepted, FriendshipStatus.Declined, FriendshipStatus.Blocked])(
      'removing a %s friendship touches no notification',
      async (status) => {
        await listener.onRemoved(removed({ status }));

        expect(tx.notification.deleteMany).not.toHaveBeenCalled();
        expect(notifications.create).not.toHaveBeenCalled();
      },
    );
  });

  describe('every handler', () => {
    it('a failed write is logged, never thrown', async () => {
      const failure = new Error('DB down');
      notifications.create.mockRejectedValue(failure);
      tx.notification.deleteMany.mockRejectedValue(failure);

      await expect(listener.onRequested(requested())).resolves.toBeUndefined();

      db.friendship.findUnique.mockResolvedValue(resolves(storedRow({ status: FriendshipStatus.Accepted })));
      await expect(listener.onResponded(responded({ status: FriendshipStatus.Accepted }))).resolves.toBeUndefined();

      tx.friendship.findUnique.mockResolvedValue(resolves(storedRow({ status: FriendshipStatus.Withdrawn })));
      await expect(listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }))).resolves.toBeUndefined();

      tx.friendship.findUnique.mockResolvedValue(null);
      await expect(listener.onRemoved(removed())).resolves.toBeUndefined();

      expect(loggedError).toHaveBeenCalledTimes(4);
      expect(loggedError).toHaveBeenCalledWith(
        `Failed to notify on FriendRequested friendshipId=${FRIENDSHIP_ID}: ${failure.message}`,
        failure.stack,
      );
      expect(loggedError).toHaveBeenCalledWith(
        `Failed to notify on FriendshipResponded friendshipId=${FRIENDSHIP_ID}: ${failure.message}`,
        failure.stack,
      );
      expect(loggedError).toHaveBeenCalledWith(
        `Failed to notify on FriendshipRemoved friendshipId=${FRIENDSHIP_ID}: ${failure.message}`,
        failure.stack,
      );
      // Logged on purpose, so cleared: the check after each test is for any other error.
      loggedError.mockClear();
    });

    it('a failed read is logged, never thrown', async () => {
      tx.friendship.findUnique.mockRejectedValue(new Error('DB down'));

      await expect(listener.onRequested(requested())).resolves.toBeUndefined();

      expect(notifications.create).not.toHaveBeenCalled();
      expect(loggedError).toHaveBeenCalledTimes(1);
      loggedError.mockClear();
    });
  });
});
