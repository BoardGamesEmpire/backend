import { EventParticipationStatus, NotificationType, SystemRole } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { t } from '@bge/i18n';
import type { EventChatMessagePayload, OccurrenceChangePayload } from '../interfaces';
import type { NotificationDescribers, NotificationDescription } from './notification-description';
import { describeAs, present, unreadableField } from './notification-description';

const RSVP_BODIES: Readonly<Partial<Record<EventParticipationStatus, I18nPath>>> = {
  [EventParticipationStatus.Attending]: 'notifications.event_rsvp_changed.body_attending',
  [EventParticipationStatus.Invited]: 'notifications.event_rsvp_changed.body_invited',
  [EventParticipationStatus.Maybe]: 'notifications.event_rsvp_changed.body_maybe',
  [EventParticipationStatus.NotAttending]: 'notifications.event_rsvp_changed.body_not_attending',
} satisfies Record<EventParticipationStatus, I18nPath>;

const ROLE_BODIES: Readonly<Record<string, I18nPath>> = {
  [SystemRole.EventCoHost]: 'notifications.event_role_changed.body_co_host',
  [SystemRole.EventGuest]: 'notifications.event_role_changed.body_guest',
  [SystemRole.EventModerator]: 'notifications.event_role_changed.body_moderator',
  [SystemRole.EventOrganizer]: 'notifications.event_role_changed.body_organizer',
  [SystemRole.EventParticipant]: 'notifications.event_role_changed.body_participant',
  [SystemRole.EventSpectator]: 'notifications.event_role_changed.body_spectator',
};

function describeOccurrenceChange(
  titleKey: I18nPath,
  bodyKey: I18nPath,
): (payload: OccurrenceChangePayload) => NotificationDescription {
  return ({ eventId, eventTitle, occurrenceId, occurrenceLabel }) => {
    const label = present(occurrenceLabel);

    return describeAs(t(titleKey, { eventTitle }), {
      body: label ? t(bodyKey, { occurrenceLabel: label }) : undefined,
      target: { kind: 'event', eventId, occurrenceId },
    });
  };
}

/** A chat message's notification opens the event's chat at the message (#1551). */
function describeChatMessage(titleKey: I18nPath): (payload: EventChatMessagePayload) => NotificationDescription {
  return ({ authorName, chatMessageId, chatMessageSequence, eventId, eventTitle }) =>
    describeAs(t(titleKey, { authorName, eventTitle }), {
      target: { kind: 'event', eventId, chatMessageId, chatMessageSequence },
    });
}

export const EVENT_DESCRIBERS = {
  [NotificationType.EventAttendeeRemoved]: ({ eventTitle }) =>
    describeAs(t('notifications.event_attendee_removed.title', { eventTitle })),

  [NotificationType.EventCancelled]: ({ eventId, eventTitle, reason }) => {
    const given = present(reason);

    return describeAs(t('notifications.event_cancelled.title', { eventTitle }), {
      body: given ? t('notifications.event_cancelled.body', { reason: given }) : undefined,
      target: { kind: 'event', eventId },
    });
  },

  [NotificationType.EventChatMention]: describeChatMessage('notifications.event_chat_mention.title'),

  [NotificationType.EventChatReply]: describeChatMessage('notifications.event_chat_reply.title'),

  [NotificationType.EventCreated]: ({ eventId, eventTitle }) =>
    describeAs(t('notifications.event_created.title', { eventTitle }), { target: { kind: 'event', eventId } }),

  [NotificationType.EventDeleted]: ({ eventTitle }) =>
    describeAs(t('notifications.event_deleted.title', { eventTitle })),

  [NotificationType.EventInviteAccepted]: ({ eventId, eventTitle, inviteeName }) =>
    describeAs(t('notifications.event_invite_accepted.title', { inviteeName, eventTitle }), {
      target: { kind: 'event', eventId },
    }),

  [NotificationType.EventInviteDeclined]: ({ eventId, eventTitle, inviteeName }) =>
    describeAs(t('notifications.event_invite_declined.title', { inviteeName, eventTitle }), {
      target: { kind: 'event', eventId },
    }),

  [NotificationType.EventInviteReceived]: ({ eventId, eventTitle, inviteId, inviterName }) =>
    describeAs(t('notifications.event_invite_received.title', { inviterName, eventTitle }), {
      target: { kind: 'receivedInvite', inviteId, eventId },
    }),

  [NotificationType.EventOccurrenceCanceled]: describeOccurrenceChange(
    'notifications.event_occurrence_canceled.title',
    'notifications.event_occurrence_canceled.body',
  ),

  [NotificationType.EventOccurrenceConfirmed]: describeOccurrenceChange(
    'notifications.event_occurrence_confirmed.title',
    'notifications.event_occurrence_confirmed.body',
  ),

  [NotificationType.EventOccurrenceDeclined]: describeOccurrenceChange(
    'notifications.event_occurrence_declined.title',
    'notifications.event_occurrence_declined.body',
  ),

  [NotificationType.EventOccurrenceOpened]: describeOccurrenceChange(
    'notifications.event_occurrence_opened.title',
    'notifications.event_occurrence_opened.body',
  ),

  [NotificationType.EventOccurrenceProposed]: describeOccurrenceChange(
    'notifications.event_occurrence_proposed.title',
    'notifications.event_occurrence_proposed.body',
  ),

  [NotificationType.EventOccurrenceRescheduled]: describeOccurrenceChange(
    'notifications.event_occurrence_rescheduled.title',
    'notifications.event_occurrence_rescheduled.body',
  ),

  [NotificationType.EventReopened]: ({ eventId, eventTitle }) =>
    describeAs(t('notifications.event_reopened.title', { eventTitle }), { target: { kind: 'event', eventId } }),

  [NotificationType.EventRoleChanged]: ({ changedByName, eventId, eventTitle, role }) => {
    const name = present(changedByName);
    // Own keys only: a stored role may be one this version doesn't know (#1608).
    const bodyKey = Object.hasOwn(ROLE_BODIES, role) ? ROLE_BODIES[role] : undefined;

    return describeAs(
      name
        ? t('notifications.event_role_changed.title', { changedByName: name, eventTitle })
        : t('notifications.event_role_changed.title_unnamed', { eventTitle }),
      { body: bodyKey && t(bodyKey), target: { kind: 'event', eventId } },
    );
  },

  [NotificationType.EventRsvpChanged]: ({ changedByName, eventId, eventTitle, status }) => {
    const name = present(changedByName);
    // Own keys only: a stored status may be one this version doesn't know (#1608).
    const bodyKey = Object.hasOwn(RSVP_BODIES, status) ? RSVP_BODIES[status] : undefined;

    return describeAs(
      name
        ? t('notifications.event_rsvp_changed.title', { changedByName: name, eventTitle })
        : t('notifications.event_rsvp_changed.title_unnamed', { eventTitle }),
      { body: bodyKey && t(bodyKey), target: { kind: 'event', eventId } },
    );
  },

  [NotificationType.EventRsvpReceived]: ({ attendeeName, eventId, eventTitle }) => {
    const name = present(attendeeName);
    // Only null is an attendee without an account (#1608).
    if (!name && attendeeName !== null) {
      throw unreadableField('attendeeName');
    }

    return describeAs(
      name
        ? t('notifications.event_rsvp_received.title', { attendeeName: name, eventTitle })
        : t('notifications.event_rsvp_received.title_without_account', { eventTitle }),
      { target: { kind: 'event', eventId } },
    );
  },
} satisfies Partial<NotificationDescribers>;
