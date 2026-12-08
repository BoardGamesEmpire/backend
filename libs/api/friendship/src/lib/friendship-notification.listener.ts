import { DatabaseService, FriendshipStatus, NotificationType, Prisma } from '@bge/database';
import { logFailure } from '@bge/logger';
import { NotificationsService } from '@bge/notifications-service';
import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type {
  FriendRequestedEvent,
  FriendshipRemovedEvent,
  FriendshipRespondedEvent,
  FriendshipSnapshot,
} from './friendship.events';
import { FriendshipEvents } from './friendship.events';

/** What a user's name in a notification is read from. */
const NAME_SELECT = {
  username: true,
  profile: { select: { displayName: true } },
} as const satisfies Prisma.UserSelect;

type NamedUser = Prisma.UserGetPayload<{ select: typeof NAME_SELECT }>;

/**
 * A user as a notification names them: their display name, or their username
 * when it is unset or empty. The same rule as the household's, event's and game
 * share's notifications (#742), so a user is named alike in all of them. The
 * profile routes trim a display name and refuse a blank one (#818).
 */
function shownName({ profile, username }: NamedUser): string {
  return profile?.displayName || username;
}

/** True while the stored friendship is still the request the event reports: Pending, from the same requester. */
function stillPending(
  stored: { requesterId: string; status: FriendshipStatus } | null,
  request: FriendshipSnapshot,
): boolean {
  return stored?.status === FriendshipStatus.Pending && stored.requesterId === request.requesterId;
}

/**
 * True once the addressee has answered the request the event reports: the
 * stored row is Accepted or Declined with the same requester. An answer is the
 * addressee's own, so the notification of it stays (#1649).
 */
function answered(
  stored: { requesterId: string; status: FriendshipStatus } | null,
  request: FriendshipSnapshot,
): boolean {
  return (
    (stored?.status === FriendshipStatus.Accepted || stored?.status === FriendshipStatus.Declined) &&
    stored.requesterId === request.requesterId
  );
}

/**
 * Tells people about friend requests (#1649): the addressee when a request
 * reaches them, and the requester when the addressee accepts it. A decline
 * tells nobody.
 *
 * A request asked again after a decline or a withdrawal keeps its friendship
 * id, so the addressee is told of it only while they hold no unread
 * notification of that friendship: an unread one already says what a second
 * would, and a requester can't flood them. One they have read holds nothing
 * back.
 *
 * A request that ends unanswered, by a withdrawal, a block or a removal, takes
 * the addressee's unread notification of it along, since it would tell them
 * of a request that is gone. One they read stays, and so does one of a
 * request they answered themselves, and so does one of a request the same
 * requester has already asked again: it tells of that one.
 *
 * The domain events are emitted once the write is done, so the request has
 * already answered. The handlers therefore never throw: each logs its own
 * failure and resolves, and the notification is lost rather than the
 * friendship it reports.
 */
@Injectable()
export class FriendshipNotificationListener {
  private readonly logger = new Logger(FriendshipNotificationListener.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Tells the addressee of a request, unless it moved on before the handler
   * ran (withdrawn, answered, deleted, or asked again the other way) or they
   * hold an unread notification of it.
   *
   * A withdrawal, block or removal written while this handler runs can have
   * its clean-up run before the notification exists, which would leave it
   * telling of a request that is gone. So once it has written, the handler
   * reads the request again and deletes what it sent if the request ended
   * unanswered. The ending is written before its own handler runs, so this
   * second read sees it. An accept or a decline in that window is the
   * addressee's own answer, and leaves the notification.
   *
   * The hold-back's read and the write are separate steps, so two handlers of
   * one friendship (a request withdrawn and asked again at once) can both
   * find nothing unread and both write. Each therefore keeps only the oldest
   * unread notification of the friendship once it has written: both agree on
   * which that is, and neither deletes it, so one stays.
   */
  @OnEvent(FriendshipEvents.Requested, { async: true })
  async onRequested(event: FriendRequestedEvent): Promise<void> {
    const request = event.after;

    try {
      await this.notifyRequested(request);
    } catch (err) {
      logFailure(this.logger, `Failed to notify on FriendRequested friendshipId=${request.id}`, err);
    }
  }

  /**
   * The work of {@link onRequested}. `recheck` is passed on to the clean-up
   * of a request that ended meanwhile; see {@link clearUnread}.
   */
  private async notifyRequested(request: FriendshipSnapshot, recheck = true): Promise<void> {
    const stored = await this.db.friendship.findUnique({
      where: { id: request.id },
      select: { status: true, requesterId: true, requester: { select: NAME_SELECT } },
    });

    if (!stored || !stillPending(stored, request)) {
      return this.logger.debug(`Request no longer pending, skipping FriendRequestReceived friendshipId=${request.id}`);
    }

    const unread = await this.db.notification.findFirst({
      where: this.unreadNotificationWhere(request),
      select: { id: true },
    });

    if (unread) {
      return this.logger.debug(
        `Addressee holds an unread notification, skipping FriendRequestReceived friendshipId=${request.id}`,
      );
    }

    await this.notifications.create({
      userId: request.addresseeId,
      type: NotificationType.FriendRequestReceived,
      payload: {
        friendshipId: request.id,
        requesterId: request.requesterId,
        requesterName: shownName(stored.requester),
      },
    });

    const afterWrite = await this.readStatus(request);

    if (!stillPending(afterWrite, request) && !answered(afterWrite, request)) {
      return await this.clearUnread(request, recheck);
    }

    await this.keepOldestUnread(request);
  }

  /**
   * An answer to a Pending request. An accept tells the requester, unless the
   * friendship was ended or removed before the handler ran. A withdrawal or a
   * block ends the request unanswered, so it clears the addressee's unread
   * notification; a decline is the addressee's own answer, and tells nobody.
   * An answer to a friendship that was not Pending, such as a block of an
   * accepted one, touches no notification.
   *
   * `before` names who asked whom: a block reorients the row so the blocker
   * is its requester.
   */
  @OnEvent(FriendshipEvents.Responded, { async: true })
  async onResponded(event: FriendshipRespondedEvent): Promise<void> {
    const { before, after } = event;

    if (before.status !== FriendshipStatus.Pending) {
      return;
    }

    try {
      switch (after.status) {
        case FriendshipStatus.Accepted:
          return await this.notifyAccepted(before);
        case FriendshipStatus.Withdrawn:
        case FriendshipStatus.Blocked:
          return await this.clearUnread(before);
      }
    } catch (err) {
      logFailure(this.logger, `Failed to notify on FriendshipResponded friendshipId=${before.id}`, err);
    }
  }

  /** A Pending request deleted ends unanswered, so it clears the addressee's unread notification. */
  @OnEvent(FriendshipEvents.Removed, { async: true })
  async onRemoved(event: FriendshipRemovedEvent): Promise<void> {
    const { before } = event;

    if (before.status !== FriendshipStatus.Pending) {
      return;
    }

    try {
      await this.clearUnread(before);
    } catch (err) {
      logFailure(this.logger, `Failed to notify on FriendshipRemoved friendshipId=${before.id}`, err);
    }
  }

  /** Tells the requester the addressee accepted, while the friendship still stands. */
  private async notifyAccepted(request: FriendshipSnapshot): Promise<void> {
    const stored = await this.db.friendship.findUnique({
      where: { id: request.id },
      select: { status: true, addressee: { select: NAME_SELECT } },
    });

    if (stored?.status !== FriendshipStatus.Accepted) {
      return this.logger.debug(
        `Friendship no longer accepted, skipping FriendRequestAccepted friendshipId=${request.id}`,
      );
    }

    await this.notifications.create({
      userId: request.requesterId,
      type: NotificationType.FriendRequestAccepted,
      payload: {
        addresseeId: request.addresseeId,
        addresseeName: shownName(stored.addressee),
        friendshipId: request.id,
      },
    });
  }

  /**
   * Deletes the addressee's unread notification of a request that ended
   * unanswered. A read one stays.
   *
   * A request withdrawn and asked again by the same requester keeps its
   * friendship id, and the addressee's unread notification then tells of the
   * new request too: its handler holds back for it. So while the row stands
   * Pending from the same requester again, the notification stays.
   *
   * The read and the delete are separate steps, so a request asked again
   * between them can have its handler hold back for the notification this
   * deletes. Once it has deleted, the clean-up therefore reads the row again
   * and, if a request from the same requester now stands, tells the
   * addressee of it as its own handler would have (#1649). That telling's
   * own clean-up doesn't check again, which bounds the two to one round.
   */
  private async clearUnread(request: FriendshipSnapshot, recheck = true): Promise<void> {
    if (stillPending(await this.readStatus(request), request)) {
      return this.logger.debug(`Request asked again, keeping FriendRequestReceived friendshipId=${request.id}`);
    }

    await this.db.notification.deleteMany({ where: this.unreadNotificationWhere(request) });

    if (recheck && stillPending(await this.readStatus(request), request)) {
      await this.notifyRequested(request, false);
    }
  }

  /** The stored friendship's status and requester, or null once it is deleted. */
  private readStatus({ id }: FriendshipSnapshot) {
    return this.db.friendship.findUnique({ where: { id }, select: { status: true, requesterId: true } });
  }

  /**
   * Deletes all but the oldest of the addressee's unread notifications of a
   * request. Ordered by creation time and then id, every handler names the
   * same oldest, so concurrent handlers leave exactly one. `read: false` on
   * the delete spares one the addressee read in the meantime.
   */
  private async keepOldestUnread(request: FriendshipSnapshot): Promise<void> {
    const unread = await this.db.notification.findMany({
      where: this.unreadNotificationWhere(request),
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });

    const extra = unread.slice(1).map(({ id }) => id);

    if (extra.length) {
      await this.db.notification.deleteMany({ where: { id: { in: extra }, read: false } });
    }
  }

  /**
   * The addressee's unread notifications of a request. `userId` leads the
   * where, so the query enters through the (userId, read, createdAt) index
   * rather than matching the JSON payload across the table.
   */
  private unreadNotificationWhere({ addresseeId, id }: FriendshipSnapshot): Prisma.NotificationWhereInput {
    return {
      userId: addresseeId,
      type: NotificationType.FriendRequestReceived,
      read: false,
      payload: { path: ['friendshipId'], equals: id },
    };
  }
}
