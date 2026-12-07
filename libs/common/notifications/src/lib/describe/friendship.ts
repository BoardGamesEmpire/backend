import { NotificationType } from '@bge/database';
import { t } from '@bge/i18n';
import type { NotificationDescribers } from './notification-description';
import { describeAs } from './notification-description';

/**
 * A received request opens the request, for the addressee to answer; an
 * accepted one opens the addressee who accepted it (#1649).
 */
export const FRIENDSHIP_DESCRIBERS = {
  [NotificationType.FriendRequestAccepted]: ({ addresseeId, addresseeName }) =>
    describeAs(t('notifications.friend_request_accepted.title', { addresseeName }), {
      target: { kind: 'user', userId: addresseeId },
    }),

  [NotificationType.FriendRequestReceived]: ({ friendshipId, requesterName }) =>
    describeAs(t('notifications.friend_request_received.title', { requesterName }), {
      target: { kind: 'friendRequest', friendshipId },
    }),
} satisfies Partial<NotificationDescribers>;
