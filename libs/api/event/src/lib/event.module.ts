import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { InvitesModule } from '@bge/invites';
import { NotificationsServiceModule } from '@bge/notifications-service';
import { PermissionsModule } from '@bge/permissions';
import { QuotaModule } from '@bge/quota';
import { Module } from '@nestjs/common';
import { EventAttendeeController } from './attendee/event-attendee.controller';
import { EventAttendeeService } from './attendee/event-attendee.service';
import { ChatMessageService } from './chat/chat-message.service';
import { OwnChatMuteController } from './chat/chat-mute-own/own-chat-mute.controller';
import { OwnChatMuteService } from './chat/chat-mute-own/own-chat-mute.service';
import { EventChatController } from './chat/event-chat.controller';
import { ChatListController } from './chat/list/chat-list.controller';
import { ChatListService } from './chat/list/chat-list.service';
import { EventChatLiveListener } from './chat/live/event-chat-live.listener';
import { EventChatLiveTopic } from './chat/live/event-chat.live-topic';
import { ChatMuteController } from './chat/mute/chat-mute.controller';
import { ChatMuteService } from './chat/mute/chat-mute.service';
import { ChatNotificationListener } from './chat/notify/chat-notification.listener';
import { ChatReactionController } from './chat/reaction/chat-reaction.controller';
import { ChatReactionService } from './chat/reaction/chat-reaction.service';
import { ChatStandingService } from './chat/read-position/chat-standing.service';
import { ReadPositionController } from './chat/read-position/read-position.controller';
import { ReadPositionService } from './chat/read-position/read-position.service';
import { EventCheckInController } from './check-in/event-check-in.controller';
import { EventCheckInService } from './check-in/event-check-in.service';
import { EventController } from './event.controller';
import { EventService } from './event.service';
import { HouseholdEventsController } from './household-events.controller';
import { EventInviteResponder } from './invite/event-invite-responder';
import { EventInviteController } from './invite/event-invite.controller';
import { EventInviteService } from './invite/event-invite.service';
import { EventLifecycleController } from './lifecycle/event-lifecycle.controller';
import { EventLifecycleService } from './lifecycle/event-lifecycle.service';
import { LineupController } from './lineup/lineup.controller';
import { LineupService } from './lineup/lineup.service';
import { EventNotificationListener } from './listeners/event-notification.listener';
import { EventGameNominationController } from './nomination/event-game-nomination.controller';
import { EventGameNominationService } from './nomination/event-game-nomination.service';
import { EventOccurrenceController } from './occurrence/event-occurrence.controller';
import { EventOccurrenceService } from './occurrence/event-occurrence.service';
import { OccurrenceLiveController } from './occurrence/live/occurrence-live.controller';
import { OccurrenceLiveService } from './occurrence/live/occurrence-live.service';
import { OfferedGameController } from './offered-game/offered-game.controller';
import { OfferedGameService } from './offered-game/offered-game.service';
import { EventPolicyController } from './policy/event-policy.controller';
import { EventPolicyService } from './policy/event-policy.service';
import { UserEventsController } from './user-events.controller';

@Module({
  // InvitesModule supplies InviteService, the only writer of an invite's
  // status: the event's invite routes create and revoke through it, the
  // event's delete revokes its outstanding invites, removing an attendee
  // revokes theirs, and EventInviteResponder answers an invitee (#742).
  // QuotaModule supplies QuotaService to the invite create, which gates
  // `event_invite_count` in its own transaction (#742), and to the event's
  // create, which gates `event_count` (#1932) and its invitees' invites.
  //
  // AuditContextModule supplies AuditContextService, which EventChatController
  // reads the request's actor from and passes to ChatMessageService (#1545).
  // ChatMuteController reads it for ChatMuteService too (#1552), and
  // ChatReactionController for ChatReactionService (#1548), and
  // ReadPositionController for ReadPositionService (#1550), and
  // ChatListController for ChatListService (#1874). ChatStandingService reads
  // the actor itself, for the reads that serve an unread count (#1550).
  // OwnChatMuteController reads it for OwnChatMuteService (#1551).
  imports: [
    AuditContextModule,
    DatabaseModule,
    PermissionsModule,
    NotificationsServiceModule,
    InvitesModule,
    QuotaModule,
  ],
  controllers: [
    EventController,
    HouseholdEventsController,
    UserEventsController,
    EventLifecycleController,
    EventAttendeeController,
    EventGameNominationController,
    EventOccurrenceController,
    OccurrenceLiveController,
    EventCheckInController,
    OfferedGameController,
    LineupController,
    EventPolicyController,
    EventInviteController,
    EventChatController,
    ChatMuteController,
    ChatReactionController,
    ReadPositionController,
    ChatListController,
    OwnChatMuteController,
  ],
  providers: [
    EventService,
    EventLifecycleService,
    EventAttendeeService,
    EventGameNominationService,
    EventOccurrenceService,
    OccurrenceLiveService,
    EventCheckInService,
    EventNotificationListener,
    OfferedGameService,
    LineupService,
    EventPolicyService,
    EventInviteService,
    EventInviteResponder,
    ChatMessageService,
    ChatMuteService,
    ChatReactionService,
    ChatStandingService,
    ReadPositionService,
    ChatListService,
    OwnChatMuteService,
    EventChatLiveListener,
    EventChatLiveTopic,
    ChatNotificationListener,
  ],
  // EventInviteResponder is the event's side of the party routes under
  // `/invites`, which `@bge/party-invite` serves for every kind of invite
  // (#742).
  exports: [
    EventService,
    EventAttendeeService,
    EventGameNominationService,
    EventOccurrenceService,
    EventInviteResponder,
  ],
})
export class EventModule {}
