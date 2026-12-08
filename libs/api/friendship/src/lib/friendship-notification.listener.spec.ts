import { FriendshipStatus, NotificationType } from '@bge/database';
import { NotificationsService } from '@bge/notifications-service';
import type { MockDatabaseService } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { FriendshipNotificationListener } from './friendship-notification.listener';
import type { FriendshipSnapshot } from './friendship.events';
import { FriendRequestedEvent, FriendshipRemovedEvent, FriendshipRespondedEvent } from './friendship.events';

const NOW = new Date('2026-12-07T12:00:00.000Z');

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

const requested = (before: FriendshipSnapshot | null = null) => new FriendRequestedEvent(before, snapshot(), NOW);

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
  let notifications: jest.Mocked<Pick<NotificationsService, 'create'>>;
  let loggedError: jest.SpyInstance;

  beforeEach(async () => {
    notifications = { create: jest.fn().mockResolvedValue(undefined) };

    const { module, db: mockDb } = await createTestingModuleWithDb({
      providers: [FriendshipNotificationListener, { provide: NotificationsService, useValue: notifications }],
    });

    listener = module.get(FriendshipNotificationListener);
    db = mockDb;

    db.friendship.findUnique.mockResolvedValue(resolves(storedRow()));
    db.notification.findFirst.mockResolvedValue(null);
    db.notification.findMany.mockResolvedValue(resolves([{ id: 'n-1' }]));
    db.notification.deleteMany.mockResolvedValue(resolves({ count: 0 }));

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

      expect(notifications.create).toHaveBeenCalledWith({
        userId: SAM,
        type: NotificationType.FriendRequestReceived,
        payload: { friendshipId: FRIENDSHIP_ID, requesterId: RILEY, requesterName: 'Riley' },
      });
      // The hold-back looks only at the addressee's unread notifications of this friendship.
      expect(db.notification.findFirst).toHaveBeenCalledWith({
        where: unreadNotificationOf(SAM),
        select: { id: true },
      });
    });

    // A withdrawal, a block or a removal written while this handler ran had
    // its clean-up run before the notification existed: the handler reads
    // the request again once it has written, and takes back what it sent.
    it.each([
      ['withdrawn', resolves(storedRow({ status: FriendshipStatus.Withdrawn }))],
      ['asked again the other way', resolves(storedRow({ requesterId: SAM, addresseeId: RILEY }))],
      ['deleted', null],
    ])('takes back a notification of a request that ended while it was sent: %s', async (_case, row) => {
      db.friendship.findUnique.mockResolvedValueOnce(resolves(storedRow())).mockResolvedValue(row);

      await listener.onRequested(requested());

      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
    });

    it('keeps the notification of a request still pending once it is sent', async () => {
      await listener.onRequested(requested());

      expect(db.friendship.findUnique).toHaveBeenCalledTimes(2);
      expect(db.notification.deleteMany).not.toHaveBeenCalled();
    });

    // An accept or a decline in the window between the write and the second
    // read is the addressee's own answer: the notification stays.
    it.each([
      ['accepted', FriendshipStatus.Accepted],
      ['declined', FriendshipStatus.Declined],
    ])('keeps the notification of a request answered while it was sent: %s', async (_case, status) => {
      db.friendship.findUnique
        .mockResolvedValueOnce(resolves(storedRow()))
        .mockResolvedValueOnce(resolves(storedRow({ status })));

      await listener.onRequested(requested());

      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(db.notification.deleteMany).not.toHaveBeenCalled();
    });

    // Two handlers of one friendship can both pass the hold-back and both
    // write. Each keeps only the oldest unread notification once it has
    // written, so the addressee ends with one.
    it('keeps only the oldest unread notification of the request once it has written', async () => {
      db.notification.findMany.mockResolvedValue(resolves([{ id: 'n-1' }, { id: 'n-2' }, { id: 'n-3' }]));

      await listener.onRequested(requested());

      expect(db.notification.findMany).toHaveBeenCalledWith({
        where: unreadNotificationOf(SAM),
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      expect(db.notification.deleteMany).toHaveBeenCalledTimes(1);
      expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['n-2', 'n-3'] }, read: false } });
    });

    // A declined or withdrawn request asked again keeps its friendship id, so
    // the addressee's unread notification of it already says what a second would.
    it('skips a request whose addressee still has an unread notification of it', async () => {
      db.notification.findFirst.mockResolvedValue(resolves({ id: 'n-1' }));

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
      expect(notifications.create).toHaveBeenCalledWith(expect.objectContaining({ userId: SAM }));
    });

    // The handler runs after the request answered: by then it may have been
    // withdrawn, answered or deleted, and a notification of it would be false.
    it.each([
      ['withdrawn', resolves(storedRow({ status: FriendshipStatus.Withdrawn }))],
      ['accepted', resolves(storedRow({ status: FriendshipStatus.Accepted }))],
      ['asked again the other way', resolves(storedRow({ requesterId: SAM, addresseeId: RILEY }))],
      ['deleted', null],
    ])('skips a request no longer pending when the handler runs: %s', async (_case, row) => {
      db.friendship.findUnique.mockResolvedValue(row);

      await listener.onRequested(requested());

      expect(notifications.create).not.toHaveBeenCalled();
    });

    it('names the requester by username when the display name is empty', async () => {
      db.friendship.findUnique.mockResolvedValue(resolves(storedRow({ requester: named('riley', '') })));

      await listener.onRequested(requested());

      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({ payload: expect.objectContaining({ requesterName: 'riley' }) }),
      );
    });

    it('names the requester by username when they have no profile', async () => {
      db.friendship.findUnique.mockResolvedValue(
        resolves(storedRow({ requester: { username: 'riley', profile: null } })),
      );

      await listener.onRequested(requested());

      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({ payload: expect.objectContaining({ requesterName: 'riley' }) }),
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
      expect(db.notification.deleteMany).not.toHaveBeenCalled();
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
      expect(db.notification.deleteMany).not.toHaveBeenCalled();
    });

    it("a withdrawal clears the addressee's unread notification", async () => {
      db.friendship.findUnique.mockResolvedValue(resolves(storedRow({ status: FriendshipStatus.Withdrawn })));

      await listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }));

      expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
      expect(notifications.create).not.toHaveBeenCalled();
    });

    // A withdrawn request asked again keeps its friendship id, and the new
    // request's handler holds back for the unread notification. A withdrawal
    // cleaned up late must not delete it, or the new request goes untold.
    it('a withdrawal keeps the notification once the same requester asked again', async () => {
      await listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }));

      expect(db.notification.deleteMany).not.toHaveBeenCalled();
      expect(notifications.create).not.toHaveBeenCalled();
    });

    // Asked again between the clean-up's read and its delete, the new
    // request's handler can hold back for the notification the delete then
    // takes. The clean-up reads again and tells the addressee itself.
    it('a withdrawal tells the addressee of a request asked again while it deleted', async () => {
      db.friendship.findUnique
        .mockResolvedValueOnce(resolves(storedRow({ status: FriendshipStatus.Withdrawn })))
        .mockResolvedValue(resolves(storedRow()));

      await listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }));

      expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
      expect(notifications.create).toHaveBeenCalledTimes(1);
      expect(notifications.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: SAM, type: NotificationType.FriendRequestReceived }),
      );
    });

    // Asked again the other way, the new request's addressee is the former
    // requester, whose hold-back this notification never touched.
    it('a withdrawal clears the notification once the request was asked again the other way', async () => {
      db.friendship.findUnique.mockResolvedValue(resolves(storedRow({ requesterId: SAM, addresseeId: RILEY })));

      await listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }));

      expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
      expect(notifications.create).not.toHaveBeenCalled();
    });

    // A block reorients the row so the blocker is its requester: the notification
    // to clear is the one the request's addressee got, named by `before`.
    it("a block by the addressee clears the addressee's unread notification", async () => {
      db.friendship.findUnique.mockResolvedValue(
        resolves(storedRow({ requesterId: SAM, addresseeId: RILEY, status: FriendshipStatus.Blocked })),
      );

      await listener.onResponded(
        responded(
          { requesterId: SAM, addresseeId: RILEY, status: FriendshipStatus.Blocked },
          { requesterId: RILEY, addresseeId: SAM, status: FriendshipStatus.Pending },
        ),
      );

      expect(db.notification.deleteMany).toHaveBeenCalledTimes(1);
      expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it("a block by the requester clears the addressee's unread notification", async () => {
      db.friendship.findUnique.mockResolvedValue(resolves(storedRow({ status: FriendshipStatus.Blocked })));

      await listener.onResponded(responded({ status: FriendshipStatus.Blocked }));

      expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
    });

    it('blocking an accepted friendship notifies nobody', async () => {
      await listener.onResponded(
        responded({ status: FriendshipStatus.Blocked }, { status: FriendshipStatus.Accepted, respondedAt: NOW }),
      );

      expect(notifications.create).not.toHaveBeenCalled();
      expect(db.notification.deleteMany).not.toHaveBeenCalled();
    });
  });

  describe('a removal', () => {
    it("removing a pending request clears the addressee's unread notification", async () => {
      db.friendship.findUnique.mockResolvedValue(null);

      await listener.onRemoved(removed());

      expect(db.notification.deleteMany).toHaveBeenCalledWith({ where: unreadNotificationOf(SAM) });
      expect(notifications.create).not.toHaveBeenCalled();
    });

    it.each([FriendshipStatus.Accepted, FriendshipStatus.Declined, FriendshipStatus.Blocked])(
      'removing a %s friendship touches no notification',
      async (status) => {
        await listener.onRemoved(removed({ status }));

        expect(db.notification.deleteMany).not.toHaveBeenCalled();
        expect(notifications.create).not.toHaveBeenCalled();
      },
    );
  });

  describe('every handler', () => {
    it('a failed write is logged, never thrown', async () => {
      const failure = new Error('DB down');
      notifications.create.mockRejectedValue(failure);
      db.notification.deleteMany.mockRejectedValue(failure);

      await expect(listener.onRequested(requested())).resolves.toBeUndefined();

      db.friendship.findUnique.mockResolvedValue(resolves(storedRow({ status: FriendshipStatus.Accepted })));
      await expect(listener.onResponded(responded({ status: FriendshipStatus.Accepted }))).resolves.toBeUndefined();
      await expect(listener.onResponded(responded({ status: FriendshipStatus.Withdrawn }))).resolves.toBeUndefined();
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
      db.friendship.findUnique.mockRejectedValue(new Error('DB down'));

      await expect(listener.onRequested(requested())).resolves.toBeUndefined();

      expect(notifications.create).not.toHaveBeenCalled();
      expect(loggedError).toHaveBeenCalledTimes(1);
      loggedError.mockClear();
    });
  });
});
