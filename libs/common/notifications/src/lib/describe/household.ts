import { NotificationType } from '@bge/database';
import { t } from '@bge/i18n';
import type { InviteeAsInvitedPayload } from '../interfaces';
import type { NotificationDescribers } from './notification-description';
import { describeAs, present, unreadableField } from './notification-description';

/** The invitee as the invite names them, or undefined when it names nobody (#682). */
function inviteeOf({ inviteeEmail, inviteeName }: InviteeAsInvitedPayload): string | undefined {
  return present(inviteeName) ?? present(inviteeEmail);
}

export const HOUSEHOLD_DESCRIBERS = {
  [NotificationType.HouseholdInviteAccepted]: ({ householdId, householdName, memberName }) =>
    describeAs(t('notifications.household_invite_accepted.title', { memberName, householdName }), {
      target: { kind: 'household', householdId },
    }),

  [NotificationType.HouseholdInviteAwaitingApproval]: (payload) => {
    const { householdId, householdName, inviteeEmail, inviteeName, inviteId, inviterName } = payload;
    const invitee = inviteeOf(payload);
    // A row without these fields doesn't say that the invite names nobody (#1608).
    if (!invitee && (inviteeEmail === undefined || inviteeName === undefined)) {
      throw unreadableField('invitee');
    }

    return describeAs(t('notifications.household_invite_awaiting_approval.title', { inviterName, householdName }), {
      body: invitee
        ? t('notifications.household_invite_awaiting_approval.body', { invitee })
        : t('notifications.household_invite_awaiting_approval.body_unnamed'),
      target: { kind: 'householdInvites', householdId, inviteId },
    });
  },

  // Opens the household, not its invites: the inviter is told too, and may not
  // be allowed to read them (#1608).
  [NotificationType.HouseholdInviteDeclined]: (payload) => {
    const { householdId, householdName } = payload;
    const invitee = inviteeOf(payload);

    return describeAs(
      invitee
        ? t('notifications.household_invite_declined.title', { invitee, householdName })
        : t('notifications.household_invite_declined.title_unnamed', { householdName }),
      { target: { kind: 'household', householdId } },
    );
  },

  [NotificationType.HouseholdInviteReceived]: ({ householdId, householdName, inviteId, inviterName }) =>
    describeAs(t('notifications.household_invite_received.title', { inviterName, householdName }), {
      target: { kind: 'receivedInvite', inviteId, householdId },
    }),

  [NotificationType.HouseholdOwnershipTransferred]: ({ householdId, householdName, previousOwnerName }) => {
    const name = present(previousOwnerName);

    return describeAs(
      name
        ? t('notifications.household_ownership_transferred.title', { householdName, previousOwnerName: name })
        : t('notifications.household_ownership_transferred.title_unnamed', { householdName }),
      { target: { kind: 'household', householdId } },
    );
  },
} satisfies Partial<NotificationDescribers>;
