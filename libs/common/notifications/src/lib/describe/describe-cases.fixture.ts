import {
  DataGatewayCapability,
  EventParticipationStatus,
  JobType,
  NotificationType,
  ResourceType,
  SystemRole,
} from '@bge/database';
import { t } from '@bge/i18n';
import type { NotificationPayloadMap } from '../interfaces';
import { LineupRemovalReason } from '../interfaces';
import type { NotificationDescription } from './notification-description';

/** What a notification of one type is described as, and the `en` text that renders to (#1608). */
interface DescribeCase<T extends NotificationType> {
  expected: NotificationDescription;

  /** What sets this case apart from the type's others. */
  name: string;

  payload: NotificationPayloadMap[T];
  text: { body?: string; title: string };
  type: T;
}

type AnyDescribeCase = { [T in NotificationType]: DescribeCase<T> }[NotificationType];

const GAME = { batchId: 'batch-1', gameId: 'game-1', gameTitle: 'Root', jobId: 'job-1', thumbnail: null };
const EVENT = { eventId: 'event-1', eventTitle: 'Game night' };
const HOUSEHOLD = { householdId: 'household-1', householdName: 'The Meeples' };
const CONTRIBUTION = {
  contributionId: 'contribution-1',
  mediaObjectId: 'media-1',
  subjectId: 'game-1',
  subjectType: ResourceType.Game,
};
const REJECTED = { ...CONTRIBUTION, reclaimDeadline: '2026-12-28T00:00:00.000Z' };
const DATA_GATEWAY = { gatewayId: 'gateway-1', gatewayName: 'BoardGameGeek' };
const AUTO_DISABLED = {
  ...DATA_GATEWAY,
  consecutiveFailures: 5,
  firstFailureAt: '2026-11-28T10:00:00.000Z',
  lastError: 'connect ECONNREFUSED 127.0.0.1:50051',
  lastFailureAt: '2026-11-28T11:00:00.000Z',
};
const PLUGIN_REF = { pluginName: 'Demo Sink', pluginSlug: 'acme.demo-sink', version: '2.0.0' };
const PLUGIN_HOUSEHOLD = { ...HOUSEHOLD, consentScope: 'household' } as const;
const PLUGIN_HOUSEHOLD_TARGET = {
  kind: 'pluginConsent',
  pluginSlug: 'acme.demo-sink',
  consentScope: 'household',
  householdId: 'household-1',
} as const;
const PLUGIN_USER_TARGET = { kind: 'pluginConsent', pluginSlug: 'acme.demo-sink', consentScope: 'user' } as const;
const CHAT_MESSAGE = {
  ...EVENT,
  authorId: 'user-1',
  authorName: 'Ann',
  chatMessageId: 'message-1',
  chatMessageSequence: 7,
  mentionedAfterRead: false,
};
const CHAT_MESSAGE_TARGET = {
  kind: 'event',
  eventId: 'event-1',
  chatMessageId: 'message-1',
  chatMessageSequence: 7,
} as const;
const OCCURRENCE = { ...EVENT, occurrenceId: 'occurrence-1', occurrenceLabel: 'Session 2' };
const NOMINATION = {
  eventId: 'event-1',
  nominatedGameSubtitle: 'Second Edition',
  nominatedGameTitle: 'Root',
  nominationId: 'nomination-1',
};
const LINEUP_GAME = { ...EVENT, gameSubtitle: 'Second Edition', gameTitle: 'Root', lineupGameId: 'lineup-game-1' };
const NAMED_GAME = t('notifications.game_with_subtitle', { title: 'Root', subtitle: 'Second Edition' });
const NOMINATION_TARGET = { kind: 'event', eventId: 'event-1', nominationId: 'nomination-1' } as const;
const OCCURRENCE_TARGET = { kind: 'event', eventId: 'event-1', occurrenceId: 'occurrence-1' } as const;

/**
 * One case per `NotificationType` and per variant of its message (#1608). For
 * specs only: `tsconfig.lib.json` excludes a fixture.
 */
export const DESCRIBE_CASES: readonly AnyDescribeCase[] = [
  {
    type: NotificationType.GameImported,
    name: 'an imported game',
    payload: GAME,
    expected: {
      message: { title: t('notifications.game_imported.title', { gameTitle: 'Root' }) },
      target: { kind: 'game', gameId: 'game-1' },
    },
    text: { title: 'Root was imported' },
  },
  {
    type: NotificationType.ExpansionImported,
    name: 'an imported expansion',
    payload: { ...GAME, gameTitle: 'Root: The Riverfolk Expansion' },
    expected: {
      message: { title: t('notifications.expansion_imported.title', { gameTitle: 'Root: The Riverfolk Expansion' }) },
      target: { kind: 'game', gameId: 'game-1' },
    },
    text: { title: 'The expansion Root: The Riverfolk Expansion was imported' },
  },
  {
    type: NotificationType.WatchedExpansionImported,
    name: 'opens the expansion, not its base game',
    payload: {
      baseGameId: 'game-base',
      baseGameTitle: 'Root',
      gameId: 'game-1',
      gameTitle: 'The Riverfolk Expansion',
      thumbnail: null,
    },
    expected: {
      message: {
        title: t('notifications.watched_expansion_imported.title', {
          baseGameTitle: 'Root',
          gameTitle: 'The Riverfolk Expansion',
        }),
      },
      target: { kind: 'game', gameId: 'game-1' },
    },
    text: { title: 'Root has a new expansion: The Riverfolk Expansion' },
  },
  {
    type: NotificationType.ProductImported,
    name: 'an imported product',
    payload: {
      batchId: 'batch-1',
      jobId: 'job-1',
      productId: 'product-1',
      productTitle: 'Root: The Roleplaying Game',
      thumbnail: null,
    },
    expected: {
      message: { title: t('notifications.product_imported.title', { productTitle: 'Root: The Roleplaying Game' }) },
      target: { kind: 'product', productId: 'product-1' },
    },
    text: { title: 'Root: The Roleplaying Game was added to the game catalog' },
  },
  {
    type: NotificationType.ImportFailed,
    name: 'says what its stored message says',
    payload: {
      batchId: 'batch-1',
      error: t('errors.game_import.failure.not_found'),
      errorCode: 'NOT_FOUND',
      externalId: '237182',
      gatewayId: 'gateway-1',
      jobId: 'job-1',
      jobType: JobType.GameImport,
      origin: 'Requested',
    },
    expected: {
      message: {
        title: t('notifications.import_failed.title'),
        body: t('errors.game_import.failure.not_found'),
      },
      target: { kind: 'importBatch', batchId: 'batch-1' },
    },
    text: { title: 'An import failed', body: 'The DataGateway has nothing with this ID.' },
  },
  {
    type: NotificationType.MediaContributionRejected,
    name: 'with a reason',
    payload: { ...REJECTED, rejectionReason: 'Too blurry' },
    expected: {
      message: {
        title: t('notifications.media_contribution_rejected.title'),
        body: t('notifications.media_contribution_rejected.body', { reason: 'Too blurry' }),
      },
    },
    text: { title: 'A contribution of yours was rejected', body: 'Reason: Too blurry' },
  },
  {
    type: NotificationType.MediaContributionRejected,
    name: 'without a reason',
    payload: { ...REJECTED, rejectionReason: null },
    expected: { message: { title: t('notifications.media_contribution_rejected.title') } },
    text: { title: 'A contribution of yours was rejected' },
  },
  {
    type: NotificationType.MediaContributionReclaimExpired,
    name: 'a lapsed reclaim window',
    payload: CONTRIBUTION,
    expected: {
      message: {
        title: t('notifications.media_contribution_reclaim_expired.title'),
        body: t('notifications.media_contribution_reclaim_expired.body'),
      },
    },
    text: {
      title: 'A rejected contribution of yours is no longer available',
      body: 'Its reclaim window has ended',
    },
  },
  {
    type: NotificationType.AuditUnattributedEvent,
    name: 'an entry without an actor',
    payload: { eventName: 'game.updated', source: null, subject: 'Game' },
    expected: {
      message: {
        title: t('notifications.audit_unattributed_event.title'),
        body: t('notifications.audit_unattributed_event.body', { eventName: 'game.updated' }),
      },
    },
    text: { title: 'The audit log has an entry without an actor', body: 'Event: game.updated' },
  },
  {
    type: NotificationType.MailTestResult,
    name: 'sent',
    payload: { code: null, message: t('mail.test_result.sent'), outcome: 'sent' },
    expected: {
      message: {
        title: t('notifications.mail_test_result.title_sent'),
        body: t('mail.test_result.sent'),
      },
    },
    text: {
      title: 'The test email was sent',
      body: "The test email was sent to your address. If it isn't in your inbox, check your spam folder.",
    },
  },
  {
    type: NotificationType.MailTestResult,
    name: 'failed',
    payload: { code: 'MAIL_SEND_FAILED', message: t('mail.test_result.send_failed'), outcome: 'failed' },
    expected: {
      message: {
        title: t('notifications.mail_test_result.title_failed'),
        body: t('mail.test_result.send_failed'),
      },
    },
    text: {
      title: "The test email wasn't sent",
      body: "The test email wasn't sent, because something went wrong while sending it. Try again, and check the worker's log if it keeps failing.",
    },
  },
  {
    type: NotificationType.DataGatewayAutoDisabled,
    name: 'after failed connections',
    payload: { ...AUTO_DISABLED, reason: 'repeated_connection_failure' },
    expected: {
      message: {
        title: t('notifications.data_gateway_auto_disabled.title', { gatewayName: 'BoardGameGeek' }),
        body: t('notifications.data_gateway_auto_disabled.body_connection_failure'),
      },
      target: { kind: 'dataGateway', gatewayId: 'gateway-1' },
    },
    text: {
      title: 'BoardGameGeek was switched off automatically',
      body: "It couldn't connect, again and again",
    },
  },
  {
    type: NotificationType.DataGatewayAutoDisabled,
    name: 'after failed calls',
    payload: { ...AUTO_DISABLED, reason: 'repeated_call_failure' },
    expected: {
      message: {
        title: t('notifications.data_gateway_auto_disabled.title', { gatewayName: 'BoardGameGeek' }),
        body: t('notifications.data_gateway_auto_disabled.body_call_failure'),
      },
      target: { kind: 'dataGateway', gatewayId: 'gateway-1' },
    },
    text: { title: 'BoardGameGeek was switched off automatically', body: 'Its calls kept failing' },
  },
  {
    type: NotificationType.DataGatewayAutoDisabled,
    name: 'for a reason this build has no words for',
    payload: { ...AUTO_DISABLED, reason: 'repeated_something_else' },
    expected: {
      message: {
        title: t('notifications.data_gateway_auto_disabled.title', { gatewayName: 'BoardGameGeek' }),
        body: t('notifications.data_gateway_auto_disabled.body_failures'),
      },
      target: { kind: 'dataGateway', gatewayId: 'gateway-1' },
    },
    text: {
      title: 'BoardGameGeek was switched off automatically',
      body: 'It failed too many times in a row',
    },
  },
  {
    type: NotificationType.DataGatewayCapabilitiesLost,
    name: 'lost capabilities',
    payload: { ...DATA_GATEWAY, lostCapabilities: [DataGatewayCapability.Search] },
    expected: {
      message: { title: t('notifications.data_gateway_capabilities_lost.title', { gatewayName: 'BoardGameGeek' }) },
      target: { kind: 'dataGateway', gatewayId: 'gateway-1' },
    },
    text: { title: 'BoardGameGeek lost some capabilities' },
  },
  {
    type: NotificationType.HouseholdInviteReceived,
    name: 'a household invite',
    payload: { ...HOUSEHOLD, inviteId: 'invite-1', inviterName: 'Sam' },
    expected: {
      message: {
        title: t('notifications.household_invite_received.title', { inviterName: 'Sam', householdName: 'The Meeples' }),
      },
      target: { kind: 'receivedInvite', inviteId: 'invite-1', householdId: 'household-1' },
    },
    text: { title: 'Sam invited you to The Meeples' },
  },
  {
    type: NotificationType.HouseholdInviteAwaitingApproval,
    name: 'an invitee with a name',
    payload: {
      ...HOUSEHOLD,
      inviteeEmail: 'alex@bge.test',
      inviteeId: null,
      inviteeName: 'Alex',
      inviteId: 'invite-1',
      inviterName: 'Sam',
    },
    expected: {
      message: {
        title: t('notifications.household_invite_awaiting_approval.title', {
          inviterName: 'Sam',
          householdName: 'The Meeples',
        }),
        body: t('notifications.household_invite_awaiting_approval.body', { invitee: 'Alex' }),
      },
      target: { kind: 'householdInvites', householdId: 'household-1', inviteId: 'invite-1' },
    },
    text: { title: "Sam's invite to The Meeples is awaiting approval", body: 'For Alex' },
  },
  {
    type: NotificationType.HouseholdInviteAwaitingApproval,
    name: 'an invitee with only an address',
    payload: {
      ...HOUSEHOLD,
      inviteeEmail: 'alex@bge.test',
      inviteeId: null,
      inviteeName: null,
      inviteId: 'invite-1',
      inviterName: 'Sam',
    },
    expected: {
      message: {
        title: t('notifications.household_invite_awaiting_approval.title', {
          inviterName: 'Sam',
          householdName: 'The Meeples',
        }),
        body: t('notifications.household_invite_awaiting_approval.body', { invitee: 'alex@bge.test' }),
      },
      target: { kind: 'householdInvites', householdId: 'household-1', inviteId: 'invite-1' },
    },
    text: { title: "Sam's invite to The Meeples is awaiting approval", body: 'For alex@bge.test' },
  },
  {
    type: NotificationType.HouseholdInviteAwaitingApproval,
    name: 'an unnamed invitee',
    payload: {
      ...HOUSEHOLD,
      inviteeEmail: null,
      inviteeId: null,
      inviteeName: null,
      inviteId: 'invite-1',
      inviterName: 'Sam',
    },
    expected: {
      message: {
        title: t('notifications.household_invite_awaiting_approval.title', {
          inviterName: 'Sam',
          householdName: 'The Meeples',
        }),
        body: t('notifications.household_invite_awaiting_approval.body_unnamed'),
      },
      target: { kind: 'householdInvites', householdId: 'household-1', inviteId: 'invite-1' },
    },
    text: {
      title: "Sam's invite to The Meeples is awaiting approval",
      body: "For someone the invite doesn't name",
    },
  },
  {
    type: NotificationType.HouseholdInviteAccepted,
    name: 'a new member',
    payload: { ...HOUSEHOLD, inviteId: 'invite-1', memberName: 'Alex', memberUserId: 'user-2' },
    expected: {
      message: {
        title: t('notifications.household_invite_accepted.title', { memberName: 'Alex', householdName: 'The Meeples' }),
      },
      target: { kind: 'household', householdId: 'household-1' },
    },
    text: { title: 'Alex joined The Meeples' },
  },
  {
    type: NotificationType.HouseholdInviteDeclined,
    name: 'an invitee with a name',
    payload: {
      ...HOUSEHOLD,
      inviteeEmail: 'alex@bge.test',
      inviteeId: 'user-2',
      inviteeName: 'Alex',
      inviteId: 'invite-1',
    },
    expected: {
      message: {
        title: t('notifications.household_invite_declined.title', { invitee: 'Alex', householdName: 'The Meeples' }),
      },
      target: { kind: 'household', householdId: 'household-1' },
    },
    text: { title: 'Alex declined an invite to The Meeples' },
  },
  {
    type: NotificationType.HouseholdInviteDeclined,
    name: 'an invitee with only an address',
    payload: { ...HOUSEHOLD, inviteeEmail: 'alex@bge.test', inviteeId: null, inviteeName: null, inviteId: 'invite-1' },
    expected: {
      message: {
        title: t('notifications.household_invite_declined.title', {
          invitee: 'alex@bge.test',
          householdName: 'The Meeples',
        }),
      },
      target: { kind: 'household', householdId: 'household-1' },
    },
    text: { title: 'alex@bge.test declined an invite to The Meeples' },
  },
  {
    type: NotificationType.HouseholdInviteDeclined,
    name: 'an unnamed invitee',
    payload: { ...HOUSEHOLD, inviteeEmail: null, inviteeId: null, inviteeName: null, inviteId: 'invite-1' },
    expected: {
      message: {
        title: t('notifications.household_invite_declined.title_unnamed', { householdName: 'The Meeples' }),
      },
      target: { kind: 'household', householdId: 'household-1' },
    },
    text: { title: 'Someone declined an invite to The Meeples' },
  },
  {
    type: NotificationType.HouseholdOwnershipTransferred,
    name: 'from a named member',
    payload: {
      ...HOUSEHOLD,
      newOwnerMemberId: 'member-2',
      newOwnerName: 'Alex',
      previousOwnerMemberId: 'member-1',
      previousOwnerName: 'Sam',
    },
    expected: {
      message: {
        title: t('notifications.household_ownership_transferred.title', {
          householdName: 'The Meeples',
          previousOwnerName: 'Sam',
        }),
      },
      target: { kind: 'household', householdId: 'household-1' },
    },
    text: { title: 'Ownership of The Meeples passed to you from Sam' },
  },
  {
    type: NotificationType.HouseholdOwnershipTransferred,
    name: 'from a deleted user',
    payload: {
      ...HOUSEHOLD,
      newOwnerMemberId: 'member-2',
      newOwnerName: 'Alex',
      previousOwnerMemberId: 'member-1',
      previousOwnerName: null,
    },
    expected: {
      message: {
        title: t('notifications.household_ownership_transferred.title_unnamed', { householdName: 'The Meeples' }),
      },
      target: { kind: 'household', householdId: 'household-1' },
    },
    text: { title: 'Ownership of The Meeples passed to you from the previous owner' },
  },
  {
    type: NotificationType.EventCreated,
    name: 'a new event',
    payload: EVENT,
    expected: {
      message: { title: t('notifications.event_created.title', { eventTitle: 'Game night' }) },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'New event: Game night' },
  },
  {
    type: NotificationType.EventReopened,
    name: 'a reopened event',
    payload: EVENT,
    expected: {
      message: { title: t('notifications.event_reopened.title', { eventTitle: 'Game night' }) },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Game night was reopened' },
  },
  {
    type: NotificationType.EventCancelled,
    name: 'with a reason',
    payload: { ...EVENT, reason: 'Storm' },
    expected: {
      message: {
        title: t('notifications.event_cancelled.title', { eventTitle: 'Game night' }),
        body: t('notifications.event_cancelled.body', { reason: 'Storm' }),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Game night was cancelled', body: 'Reason: Storm' },
  },
  {
    type: NotificationType.EventCancelled,
    name: 'without a reason',
    payload: { ...EVENT, reason: null },
    expected: {
      message: { title: t('notifications.event_cancelled.title', { eventTitle: 'Game night' }) },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Game night was cancelled' },
  },
  {
    type: NotificationType.EventDeleted,
    name: 'opens nothing',
    payload: EVENT,
    expected: { message: { title: t('notifications.event_deleted.title', { eventTitle: 'Game night' }) } },
    text: { title: 'Game night was deleted' },
  },
  {
    type: NotificationType.EventAttendeeRemoved,
    name: 'opens nothing',
    payload: EVENT,
    expected: { message: { title: t('notifications.event_attendee_removed.title', { eventTitle: 'Game night' }) } },
    text: { title: 'You were removed from Game night' },
  },
  {
    type: NotificationType.EventRsvpReceived,
    name: 'from a user',
    payload: { ...EVENT, attendeeName: 'Alex' },
    expected: {
      message: {
        title: t('notifications.event_rsvp_received.title', { attendeeName: 'Alex', eventTitle: 'Game night' }),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: "Alex RSVP'd to Game night" },
  },
  {
    type: NotificationType.EventRsvpReceived,
    name: 'from an attendee without an account',
    payload: { ...EVENT, attendeeName: null },
    expected: {
      message: { title: t('notifications.event_rsvp_received.title_without_account', { eventTitle: 'Game night' }) },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: "Someone without an account RSVP'd to Game night" },
  },
  {
    type: NotificationType.EventRsvpChanged,
    name: 'to attending',
    payload: { ...EVENT, changedByName: 'Sam', status: EventParticipationStatus.Attending },
    expected: {
      message: {
        title: t('notifications.event_rsvp_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
        body: t('notifications.event_rsvp_changed.body_attending'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your RSVP to Game night', body: 'Now: Going' },
  },
  {
    type: NotificationType.EventRsvpChanged,
    name: 'to maybe',
    payload: { ...EVENT, changedByName: 'Sam', status: EventParticipationStatus.Maybe },
    expected: {
      message: {
        title: t('notifications.event_rsvp_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
        body: t('notifications.event_rsvp_changed.body_maybe'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your RSVP to Game night', body: 'Now: Maybe' },
  },
  {
    type: NotificationType.EventRsvpChanged,
    name: 'to not attending',
    payload: { ...EVENT, changedByName: 'Sam', status: EventParticipationStatus.NotAttending },
    expected: {
      message: {
        title: t('notifications.event_rsvp_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
        body: t('notifications.event_rsvp_changed.body_not_attending'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your RSVP to Game night', body: 'Now: Not going' },
  },
  {
    type: NotificationType.EventRsvpChanged,
    name: 'to invited, by someone who is not a user',
    payload: { ...EVENT, changedByName: null, status: EventParticipationStatus.Invited },
    expected: {
      message: {
        title: t('notifications.event_rsvp_changed.title_unnamed', { eventTitle: 'Game night' }),
        body: t('notifications.event_rsvp_changed.body_invited'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Your RSVP to Game night was changed', body: 'Now: Invited' },
  },
  {
    type: NotificationType.EventRsvpChanged,
    name: 'to a status this build has no words for',
    payload: { ...EVENT, changedByName: 'Sam', status: 'Tentative' as EventParticipationStatus },
    expected: {
      message: {
        title: t('notifications.event_rsvp_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your RSVP to Game night' },
  },
  {
    type: NotificationType.EventRoleChanged,
    name: 'to co host',
    payload: { ...EVENT, changedByName: 'Sam', role: SystemRole.EventCoHost },
    expected: {
      message: {
        title: t('notifications.event_role_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
        body: t('notifications.event_role_changed.body_co_host'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your role in Game night', body: 'Now: Co-host' },
  },
  {
    type: NotificationType.EventRoleChanged,
    name: 'to organizer',
    payload: { ...EVENT, changedByName: 'Sam', role: SystemRole.EventOrganizer },
    expected: {
      message: {
        title: t('notifications.event_role_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
        body: t('notifications.event_role_changed.body_organizer'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your role in Game night', body: 'Now: Organizer' },
  },
  {
    type: NotificationType.EventRoleChanged,
    name: 'to moderator',
    payload: { ...EVENT, changedByName: 'Sam', role: SystemRole.EventModerator },
    expected: {
      message: {
        title: t('notifications.event_role_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
        body: t('notifications.event_role_changed.body_moderator'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your role in Game night', body: 'Now: Event moderator' },
  },
  {
    type: NotificationType.EventRoleChanged,
    name: 'to participant',
    payload: { ...EVENT, changedByName: 'Sam', role: SystemRole.EventParticipant },
    expected: {
      message: {
        title: t('notifications.event_role_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
        body: t('notifications.event_role_changed.body_participant'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your role in Game night', body: 'Now: Participant' },
  },
  {
    type: NotificationType.EventRoleChanged,
    name: 'to guest',
    payload: { ...EVENT, changedByName: 'Sam', role: SystemRole.EventGuest },
    expected: {
      message: {
        title: t('notifications.event_role_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
        body: t('notifications.event_role_changed.body_guest'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your role in Game night', body: 'Now: Guest' },
  },
  {
    type: NotificationType.EventRoleChanged,
    name: 'to spectator',
    payload: { ...EVENT, changedByName: 'Sam', role: SystemRole.EventSpectator },
    expected: {
      message: {
        title: t('notifications.event_role_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
        body: t('notifications.event_role_changed.body_spectator'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your role in Game night', body: 'Now: Spectator' },
  },
  {
    type: NotificationType.EventRoleChanged,
    name: 'by a user since deleted',
    payload: { ...EVENT, changedByName: null, role: SystemRole.EventGuest },
    expected: {
      message: {
        title: t('notifications.event_role_changed.title_unnamed', { eventTitle: 'Game night' }),
        body: t('notifications.event_role_changed.body_guest'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Your role in Game night was changed', body: 'Now: Guest' },
  },
  {
    type: NotificationType.EventRoleChanged,
    name: 'to a role this build has no words for',
    payload: { ...EVENT, changedByName: 'Sam', role: 'EventTimekeeper' },
    expected: {
      message: {
        title: t('notifications.event_role_changed.title', { changedByName: 'Sam', eventTitle: 'Game night' }),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Sam changed your role in Game night' },
  },
  {
    type: NotificationType.EventInviteReceived,
    name: 'an event invite',
    payload: { ...EVENT, inviteId: 'invite-1', inviterName: 'Sam' },
    expected: {
      message: {
        title: t('notifications.event_invite_received.title', { inviterName: 'Sam', eventTitle: 'Game night' }),
      },
      target: { kind: 'receivedInvite', inviteId: 'invite-1', eventId: 'event-1' },
    },
    text: { title: 'Sam invited you to Game night' },
  },
  {
    type: NotificationType.EventInviteAccepted,
    name: 'an accepted invite',
    payload: { ...EVENT, inviteeName: 'Alex', inviteId: 'invite-1' },
    expected: {
      message: {
        title: t('notifications.event_invite_accepted.title', { inviteeName: 'Alex', eventTitle: 'Game night' }),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Alex accepted your invite to Game night' },
  },
  {
    type: NotificationType.EventInviteDeclined,
    name: 'a declined invite',
    payload: { ...EVENT, inviteeName: 'Alex', inviteId: 'invite-1' },
    expected: {
      message: {
        title: t('notifications.event_invite_declined.title', { inviteeName: 'Alex', eventTitle: 'Game night' }),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Alex declined your invite to Game night' },
  },
  {
    type: NotificationType.EventOccurrenceProposed,
    name: 'with a label',
    payload: OCCURRENCE,
    expected: {
      message: {
        title: t('notifications.event_occurrence_proposed.title', { eventTitle: 'Game night' }),
        body: t('notifications.event_occurrence_proposed.body', { occurrenceLabel: 'Session 2' }),
      },
      target: OCCURRENCE_TARGET,
    },
    text: { title: 'A new date was proposed for Game night', body: 'Date: Session 2' },
  },
  {
    type: NotificationType.EventOccurrenceConfirmed,
    name: 'with a label',
    payload: OCCURRENCE,
    expected: {
      message: {
        title: t('notifications.event_occurrence_confirmed.title', { eventTitle: 'Game night' }),
        body: t('notifications.event_occurrence_confirmed.body', { occurrenceLabel: 'Session 2' }),
      },
      target: OCCURRENCE_TARGET,
    },
    text: { title: 'A date for Game night was confirmed', body: 'Date: Session 2' },
  },
  {
    type: NotificationType.EventOccurrenceConfirmed,
    name: 'without a label',
    payload: { ...OCCURRENCE, occurrenceLabel: null },
    expected: {
      message: { title: t('notifications.event_occurrence_confirmed.title', { eventTitle: 'Game night' }) },
      target: OCCURRENCE_TARGET,
    },
    text: { title: 'A date for Game night was confirmed' },
  },
  {
    type: NotificationType.EventOccurrenceOpened,
    name: 'with a label',
    payload: OCCURRENCE,
    expected: {
      message: {
        title: t('notifications.event_occurrence_opened.title', { eventTitle: 'Game night' }),
        body: t('notifications.event_occurrence_opened.body', { occurrenceLabel: 'Session 2' }),
      },
      target: OCCURRENCE_TARGET,
    },
    text: { title: 'Game night has started', body: 'Session 2 is open now.' },
  },
  {
    type: NotificationType.EventOccurrenceOpened,
    name: 'without a label',
    payload: { ...OCCURRENCE, occurrenceLabel: null },
    expected: {
      message: { title: t('notifications.event_occurrence_opened.title', { eventTitle: 'Game night' }) },
      target: OCCURRENCE_TARGET,
    },
    text: { title: 'Game night has started' },
  },
  {
    type: NotificationType.EventOccurrenceDeclined,
    name: 'with a label',
    payload: OCCURRENCE,
    expected: {
      message: {
        title: t('notifications.event_occurrence_declined.title', { eventTitle: 'Game night' }),
        body: t('notifications.event_occurrence_declined.body', { occurrenceLabel: 'Session 2' }),
      },
      target: OCCURRENCE_TARGET,
    },
    text: { title: 'A proposed date for Game night was declined', body: 'Date: Session 2' },
  },
  {
    type: NotificationType.EventOccurrenceCanceled,
    name: 'with a label',
    payload: OCCURRENCE,
    expected: {
      message: {
        title: t('notifications.event_occurrence_canceled.title', { eventTitle: 'Game night' }),
        body: t('notifications.event_occurrence_canceled.body', { occurrenceLabel: 'Session 2' }),
      },
      target: OCCURRENCE_TARGET,
    },
    text: { title: 'A date for Game night was cancelled', body: 'Date: Session 2' },
  },
  {
    type: NotificationType.EventOccurrenceRescheduled,
    name: 'with a label',
    payload: OCCURRENCE,
    expected: {
      message: {
        title: t('notifications.event_occurrence_rescheduled.title', { eventTitle: 'Game night' }),
        body: t('notifications.event_occurrence_rescheduled.body', { occurrenceLabel: 'Session 2' }),
      },
      target: OCCURRENCE_TARGET,
    },
    text: { title: 'A date for Game night was rescheduled', body: 'Date: Session 2' },
  },
  {
    type: NotificationType.GameNominated,
    name: 'a game with a subtitle',
    payload: { ...NOMINATION, ...EVENT },
    expected: {
      message: { title: t('notifications.game_nominated.title', { game: NAMED_GAME, eventTitle: 'Game night' }) },
      target: NOMINATION_TARGET,
    },
    text: { title: 'Root: Second Edition was nominated for Game night' },
  },
  {
    type: NotificationType.GameNominated,
    name: 'a game without a subtitle',
    payload: { ...NOMINATION, ...EVENT, nominatedGameSubtitle: null },
    expected: {
      message: { title: t('notifications.game_nominated.title', { game: 'Root', eventTitle: 'Game night' }) },
      target: NOMINATION_TARGET,
    },
    text: { title: 'Root was nominated for Game night' },
  },
  {
    type: NotificationType.GameNominationApproved,
    name: 'a game with a subtitle',
    payload: NOMINATION,
    expected: {
      message: { title: t('notifications.game_nomination_approved.title', { game: NAMED_GAME }) },
      target: NOMINATION_TARGET,
    },
    text: { title: 'Your nomination of Root: Second Edition was approved' },
  },
  {
    type: NotificationType.GameNominationRejected,
    name: 'a game with a subtitle',
    payload: NOMINATION,
    expected: {
      message: { title: t('notifications.game_nomination_rejected.title', { game: NAMED_GAME }) },
      target: NOMINATION_TARGET,
    },
    text: { title: 'Your nomination of Root: Second Edition was turned down' },
  },
  {
    type: NotificationType.GameNominationPassed,
    name: 'a game with a subtitle',
    payload: NOMINATION,
    expected: {
      message: { title: t('notifications.game_nomination_passed.title', { game: NAMED_GAME }) },
      target: NOMINATION_TARGET,
    },
    text: { title: 'Your nomination of Root: Second Edition passed the vote' },
  },
  {
    type: NotificationType.GameNominationFailed,
    name: 'a game with a subtitle',
    payload: NOMINATION,
    expected: {
      message: { title: t('notifications.game_nomination_failed.title', { game: NAMED_GAME }) },
      target: NOMINATION_TARGET,
    },
    text: { title: "Your nomination of Root: Second Edition didn't pass the vote" },
  },
  {
    type: NotificationType.GameNominationQuorumNotMet,
    name: 'a game with a subtitle',
    payload: NOMINATION,
    expected: {
      message: { title: t('notifications.game_nomination_quorum_not_met.title', { game: NAMED_GAME }) },
      target: NOMINATION_TARGET,
    },
    text: { title: 'Too few people voted on your nomination of Root: Second Edition' },
  },
  {
    type: NotificationType.GameAddedToEvent,
    name: 'a game with a subtitle',
    payload: { ...EVENT, nominatedGameSubtitle: 'Second Edition', nominatedGameTitle: 'Root' },
    expected: {
      message: { title: t('notifications.game_added_to_event.title', { game: NAMED_GAME, eventTitle: 'Game night' }) },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Root: Second Edition was added to the lineup for Game night' },
  },
  {
    type: NotificationType.GameRemovedFromEvent,
    name: "taken out of the event's own lineup",
    payload: { ...LINEUP_GAME, occurrenceId: null, reason: LineupRemovalReason.TakenOut },
    expected: {
      message: {
        title: t('notifications.game_removed_from_event.title_taken_out', {
          game: NAMED_GAME,
          eventTitle: 'Game night',
        }),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Root: Second Edition was taken out of the lineup for Game night' },
  },
  {
    type: NotificationType.GameRemovedFromEvent,
    name: 'from an occurrence, when its supplier was removed or is not attending',
    payload: { ...LINEUP_GAME, occurrenceId: 'occurrence-1', reason: LineupRemovalReason.SupplierLeft },
    expected: {
      message: {
        title: t('notifications.game_removed_from_event.title', { game: NAMED_GAME, eventTitle: 'Game night' }),
        body: t('notifications.game_removed_from_event.body_supplier_left'),
      },
      target: OCCURRENCE_TARGET,
    },
    text: {
      title: 'Root: Second Edition left the lineup for Game night',
      body: "Whoever was bringing it isn't coming any more",
    },
  },
  {
    type: NotificationType.GameRemovedFromEvent,
    name: 'with nobody bringing it',
    payload: {
      ...LINEUP_GAME,
      gameSubtitle: null,
      occurrenceId: null,
      reason: LineupRemovalReason.NobodyBringing,
    },
    expected: {
      message: {
        title: t('notifications.game_removed_from_event.title', { game: 'Root', eventTitle: 'Game night' }),
        body: t('notifications.game_removed_from_event.body_nobody_bringing'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Root left the lineup for Game night', body: 'Nobody is bringing it now' },
  },
  {
    type: NotificationType.GameRemovedFromEvent,
    name: "removed from its supplier's collection",
    payload: { ...LINEUP_GAME, occurrenceId: null, reason: LineupRemovalReason.RemovedFromCollection },
    expected: {
      message: {
        title: t('notifications.game_removed_from_event.title', { game: NAMED_GAME, eventTitle: 'Game night' }),
        body: t('notifications.game_removed_from_event.body_removed_from_collection'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: {
      title: 'Root: Second Edition left the lineup for Game night',
      body: 'Whoever was bringing it removed it from their collection',
    },
  },
  {
    type: NotificationType.GameRemovedFromEvent,
    // The date is gone, so the link opens the event (#1310).
    name: 'with its date, which was removed from the event',
    payload: { ...LINEUP_GAME, occurrenceId: 'occurrence-1', reason: LineupRemovalReason.DateRemoved },
    expected: {
      message: {
        title: t('notifications.game_removed_from_event.title', { game: NAMED_GAME, eventTitle: 'Game night' }),
        body: t('notifications.game_removed_from_event.body_date_removed'),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: {
      title: 'Root: Second Edition left the lineup for Game night',
      body: 'The date it was planned for was removed',
    },
  },
  {
    type: NotificationType.GameRemovedFromEvent,
    name: 'for a reason this build has no words for',
    payload: { ...LINEUP_GAME, occurrenceId: null, reason: 'Retired' as LineupRemovalReason },
    expected: {
      message: {
        title: t('notifications.game_removed_from_event.title', { game: NAMED_GAME, eventTitle: 'Game night' }),
      },
      target: { kind: 'event', eventId: 'event-1' },
    },
    text: { title: 'Root: Second Edition left the lineup for Game night' },
  },
  {
    type: NotificationType.GameShareReceived,
    name: 'a shared game',
    payload: { gameId: 'game-1', gameTitle: 'Root', shareId: 'share-1', sharerName: 'Sam' },
    expected: {
      message: { title: t('notifications.game_share_received.title', { sharerName: 'Sam', gameTitle: 'Root' }) },
      target: { kind: 'game', gameId: 'game-1' },
    },
    text: { title: 'Sam shared Root with you' },
  },
  {
    type: NotificationType.GameShareAwaitingApproval,
    name: 'a share with a household',
    payload: { ...HOUSEHOLD, gameId: 'game-1', gameTitle: 'Root', shareId: 'share-1', sharerName: 'Sam' },
    expected: {
      message: {
        title: t('notifications.game_share_awaiting_approval.title', {
          sharerName: 'Sam',
          gameTitle: 'Root',
          householdName: 'The Meeples',
        }),
      },
      target: { kind: 'household', householdId: 'household-1' },
    },
    text: { title: "Sam's share of Root with The Meeples is awaiting approval" },
  },
  {
    type: NotificationType.UsernameVariantAssigned,
    name: 'the user can change it',
    payload: { requestedUsername: 'sam', username: 'sam-2', usernameChangeAllowed: true },
    expected: {
      message: {
        title: t('notifications.username_variant_assigned.title', { username: 'sam-2', requestedUsername: 'sam' }),
        body: t('notifications.username_variant_assigned.body_changeable'),
      },
    },
    text: { title: 'Your username is sam-2, because sam was taken', body: 'You can change your username' },
  },
  {
    type: NotificationType.UsernameVariantAssigned,
    name: 'only a server admin can change it',
    payload: { requestedUsername: 'sam', username: 'sam-2', usernameChangeAllowed: false },
    expected: {
      message: {
        title: t('notifications.username_variant_assigned.title', { username: 'sam-2', requestedUsername: 'sam' }),
        body: t('notifications.username_variant_assigned.body_ask_admin'),
      },
    },
    text: { title: 'Your username is sam-2, because sam was taken', body: 'A server admin can change it' },
  },
  {
    type: NotificationType.PluginUpdateStaged,
    name: 'a household unit',
    payload: { ...PLUGIN_REF, ...PLUGIN_HOUSEHOLD, permissionSlugs: ['storage.read'] },
    expected: {
      message: {
        title: t('notifications.plugin_update_staged.title_household', {
          pluginName: 'Demo Sink',
          householdName: 'The Meeples',
        }),
        body: t('notifications.plugin_update_staged.body', { version: '2.0.0' }),
      },
      target: PLUGIN_HOUSEHOLD_TARGET,
    },
    text: {
      title: 'An update to Demo Sink asks The Meeples for permissions',
      body: "Version 2.0.0 is waiting for a server admin's approval. You can answer now, without waiting for it.",
    },
  },
  {
    type: NotificationType.PluginUpdateStaged,
    name: 'a user unit',
    payload: { ...PLUGIN_REF, consentScope: 'user', permissionSlugs: ['storage.read'] },
    expected: {
      message: {
        title: t('notifications.plugin_update_staged.title_user', { pluginName: 'Demo Sink' }),
        body: t('notifications.plugin_update_staged.body', { version: '2.0.0' }),
      },
      target: PLUGIN_USER_TARGET,
    },
    text: {
      title: 'An update to Demo Sink asks you for permissions',
      body: "Version 2.0.0 is waiting for a server admin's approval. You can answer now, without waiting for it.",
    },
  },
  {
    type: NotificationType.PluginUpdateActivated,
    name: 'a household unit',
    payload: { ...PLUGIN_REF, ...PLUGIN_HOUSEHOLD },
    expected: {
      message: {
        title: t('notifications.plugin_update_activated.title_household', {
          pluginName: 'Demo Sink',
          householdName: 'The Meeples',
        }),
        body: t('notifications.plugin_update_activated.body', { version: '2.0.0' }),
      },
      target: PLUGIN_HOUSEHOLD_TARGET,
    },
    text: {
      title: 'Demo Sink was updated for The Meeples',
      body: 'Version 2.0.0 has no permissions waiting for an answer.',
    },
  },
  {
    type: NotificationType.PluginUpdateActivated,
    name: 'a user unit',
    payload: { ...PLUGIN_REF, consentScope: 'user' },
    expected: {
      message: {
        title: t('notifications.plugin_update_activated.title_user', { pluginName: 'Demo Sink' }),
        body: t('notifications.plugin_update_activated.body', { version: '2.0.0' }),
      },
      target: PLUGIN_USER_TARGET,
    },
    text: { title: 'Demo Sink was updated', body: 'Version 2.0.0 has no permissions waiting for an answer.' },
  },
  {
    type: NotificationType.PluginReviewPending,
    name: 'a household unit',
    payload: { ...PLUGIN_REF, ...PLUGIN_HOUSEHOLD, permissionSlugs: ['storage.read'] },
    expected: {
      message: {
        title: t('notifications.plugin_review_pending.title_household', {
          pluginName: 'Demo Sink',
          householdName: 'The Meeples',
        }),
        body: t('notifications.plugin_review_pending.body', { version: '2.0.0' }),
      },
      target: PLUGIN_HOUSEHOLD_TARGET,
    },
    text: {
      title: 'Demo Sink needs a review for The Meeples',
      body: 'Version 2.0.0 has permissions waiting for an answer. Until they are answered, it uses only what was agreed.',
    },
  },
  {
    type: NotificationType.PluginReviewPending,
    name: 'a user unit',
    payload: { ...PLUGIN_REF, consentScope: 'user', permissionSlugs: ['storage.read'] },
    expected: {
      message: {
        title: t('notifications.plugin_review_pending.title_user', { pluginName: 'Demo Sink' }),
        body: t('notifications.plugin_review_pending.body', { version: '2.0.0' }),
      },
      target: PLUGIN_USER_TARGET,
    },
    text: {
      title: 'Demo Sink needs your review',
      body: 'Version 2.0.0 has permissions waiting for an answer. Until they are answered, it uses only what was agreed.',
    },
  },
  {
    type: NotificationType.FriendRequestReceived,
    name: 'a friend request',
    payload: { friendshipId: 'friendship-1', requesterId: 'user-riley', requesterName: 'Riley' },
    expected: {
      message: { title: t('notifications.friend_request_received.title', { requesterName: 'Riley' }) },
      target: { kind: 'friendRequest', friendshipId: 'friendship-1' },
    },
    text: { title: 'Riley sent you a friend request' },
  },
  {
    type: NotificationType.FriendRequestAccepted,
    name: 'an accepted friend request',
    payload: { addresseeId: 'user-sam', addresseeName: 'Sam', friendshipId: 'friendship-1' },
    expected: {
      message: { title: t('notifications.friend_request_accepted.title', { addresseeName: 'Sam' }) },
      target: { kind: 'user', userId: 'user-sam' },
    },
    text: { title: 'Sam accepted your friend request' },
  },
  {
    type: NotificationType.EventChatMention,
    name: 'opens the chat message',
    payload: CHAT_MESSAGE,
    expected: {
      message: {
        title: t('notifications.event_chat_mention.title', { authorName: 'Ann', eventTitle: 'Game night' }),
      },
      target: CHAT_MESSAGE_TARGET,
    },
    text: { title: 'Ann mentioned you in Game night' },
  },
  {
    type: NotificationType.EventChatReply,
    name: 'opens the reply',
    payload: CHAT_MESSAGE,
    expected: {
      message: {
        title: t('notifications.event_chat_reply.title', { authorName: 'Ann', eventTitle: 'Game night' }),
      },
      target: CHAT_MESSAGE_TARGET,
    },
    text: { title: 'Ann replied to you in Game night' },
  },
  {
    type: NotificationType.PluginSecurityAdvisory,
    name: 'a release that fixes a security problem, in the words of the release',
    payload: { ...PLUGIN_REF, securityAdvisory: 'Fixes a token leak.\nUpdate soon.' },
    expected: {
      message: {
        title: t('notifications.plugin_security_advisory.title', { pluginName: 'Demo Sink' }),
        body: t('notifications.plugin_security_advisory.body', {
          version: '2.0.0',
          securityAdvisory: 'Fixes a token leak.\nUpdate soon.',
        }),
      },
      target: { kind: 'plugin', pluginSlug: 'acme.demo-sink' },
    },
    text: {
      title: 'A security fix is available for Demo Sink',
      body: 'Version 2.0.0 is out. The release says: Fixes a token leak.\nUpdate soon.',
    },
  },
];
