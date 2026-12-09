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

type StoredRequest = { requesterId: string; status: FriendshipStatus } | null;

/** True while the stored friendship is still the request the event reports: Pending, from the same requester. */
function stillPending(stored: StoredRequest, request: FriendshipSnapshot): boolean {
  return stored?.status === FriendshipStatus.Pending && stored.requesterId === request.requesterId;
}

/**
 * True while the stored row is still a request the addressee's unread
 * notification tells of: from the same requester, and either Pending (asked
 * again, and its handler held back for that notification) or answered by the
 * addressee, Accepted or Declined. An answer is the addressee's own, so the
 * notification of it stays (#1649).
 */
function stillTold(stored: StoredRequest, request: FriendshipSnapshot): boolean {
  return (
    stored?.requesterId === request.requesterId &&
    (stored.status === FriendshipStatus.Pending ||
      stored.status === FriendshipStatus.Accepted ||
      stored.status === FriendshipStatus.Declined)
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
 * The friendship row is reused, and the events of one friendship are handled
 * concurrently and in any order. So each handler that writes or deletes the
 * request's notification first locks the friendship row (`FOR UPDATE`), then
 * reads it and acts, in one transaction. The handlers of a friendship run one
 * at a time, and the row can't change under one, since a friendship write
 * waits for the lock. A change written after a handler commits has its own
 * event, handled after it, which sees that change. So each handler acts on
 * the row as it now stands, and the last one leaves what that row calls for.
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
   * ran (withdrawn, answered, deleted, or asked again, either way) or they
   * hold an unread notification of it.
   */
  @OnEvent(FriendshipEvents.Requested, { async: true })
  async onRequested(event: FriendRequestedEvent): Promise<void> {
    const request = event.after;

    try {
      await this.db.$transaction((tx) => this.notifyRequested(tx, event));
    } catch (err) {
      logFailure(this.logger, `Failed to notify on FriendRequested friendshipId=${request.id}`, err);
    }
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
          return await this.db.$transaction((tx) => this.clearUnread(tx, before));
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
      await this.db.$transaction((tx) => this.clearUnread(tx, before));
    } catch (err) {
      logFailure(this.logger, `Failed to notify on FriendshipRemoved friendshipId=${before.id}`, err);
    }
  }

  /**
   * The work of {@link onRequested}, on the locked row.
   *
   * A row written again since this request is left to that write's own
   * event: a later request on the row is Pending from the same requester
   * too, and its handler can run first, notify, and have that notification
   * read before this one runs. Telling of it again here would send a second
   * notification of one request (#1649).
   */
  private async notifyRequested(tx: Prisma.TransactionClient, event: FriendRequestedEvent): Promise<void> {
    const request = event.after;

    await this.lockFriendship(tx, request);

    const stored = await tx.friendship.findUnique({
      where: { id: request.id },
      select: { status: true, requesterId: true, updatedAt: true, requester: { select: NAME_SELECT } },
    });

    if (!stored || !stillPending(stored, request)) {
      return this.logger.debug(`Request no longer pending, skipping FriendRequestReceived friendshipId=${request.id}`);
    }

    if (stored.updatedAt.getTime() !== event.writtenAt.getTime()) {
      return this.logger.debug(
        `Request written again since, skipping FriendRequestReceived friendshipId=${request.id}`,
      );
    }

    const unread = await tx.notification.findFirst({
      where: this.unreadNotificationWhere(request),
      select: { id: true },
    });

    if (unread) {
      return this.logger.debug(
        `Addressee holds an unread notification, skipping FriendRequestReceived friendshipId=${request.id}`,
      );
    }

    await this.notifications.create(
      {
        userId: request.addresseeId,
        type: NotificationType.FriendRequestReceived,
        payload: {
          friendshipId: request.id,
          requesterId: request.requesterId,
          requesterName: shownName(stored.requester),
        },
      },
      tx,
    );
  }

  /**
   * Tells the requester the addressee accepted, while the friendship still
   * stands. It writes nothing another handler reads, so it takes no lock.
   * Nor does a lock keep an ended friendship from being told of: no handler
   * takes the acceptance notification back, so a removal or a block that
   * lands between this read and the write leaves the same notification as
   * one that lands just after the write. Either way it tells of an accept
   * that happened (#1649).
   */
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
   * unanswered, on the locked row. A read one stays, and so does one that
   * still tells of the row: see {@link stillTold}.
   */
  private async clearUnread(tx: Prisma.TransactionClient, request: FriendshipSnapshot): Promise<void> {
    await this.lockFriendship(tx, request);

    const stored = await tx.friendship.findUnique({
      where: { id: request.id },
      select: { status: true, requesterId: true },
    });

    if (stillTold(stored, request)) {
      return this.logger.debug(
        `Request asked again or answered, keeping FriendRequestReceived friendshipId=${request.id}`,
      );
    }

    await tx.notification.deleteMany({ where: this.unreadNotificationWhere(request) });
  }

  /**
   * Locks the friendship row until the transaction ends, so the handlers of
   * one friendship run one at a time and no friendship write lands while one
   * runs. A deleted row locks nothing, and needs no lock: its id is never
   * used again, since a new request between the two users is a new row.
   */
  private async lockFriendship(tx: Prisma.TransactionClient, { id }: FriendshipSnapshot): Promise<void> {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM friendships WHERE id = ${id} FOR UPDATE`);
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
