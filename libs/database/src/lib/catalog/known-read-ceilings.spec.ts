import type { SystemRole } from '../client';
import { ResourceType } from '../client';
import type { ReadReach } from './catalog-read-ceilings';
import { deriveReadCeilings } from './catalog-read-ceilings';
import type { PermissionSlug } from './permission.catalog';
import { PERMISSION_CATALOG } from './permission.catalog';
import { ROLE_PERMISSION_CATALOG } from './role-permission.catalog';

/**
 * Every catalog role's read ceiling on every subject, pinned exactly. This is
 * the half of #415's intrinsic-scope table that the catalog decides: which
 * roles the catalog lets read a subject, and how much of it each one reaches.
 * The other half — what each list route SHOULD return — is prose on #365, and
 * it is read against this.
 *
 * How to read an entry (see `ReadReach`):
 *
 * - `'every row'` — no conditions; the role reads the whole table.
 * - `'fixed filter'` — a static filter; every holder reads the same rows.
 * - `'binds …'` — the rows depend on the variables named: `user.id` per
 *   caller, `householdId` per membership, `eventId` per attendance.
 *
 * The wildcards sit under `all` and apply to every subject below it; they are
 * not repeated. They don't reach an attendance-only type, such as
 * `EventChatMessage`: the ability factory denies those to every pass but the
 * event roles', so only the lines under the subject read it (#1543). A
 * subject mapped to `{}` is one no catalog role reaches except through a
 * wildcard.
 *
 * Each role is shown alone. A caller's ceiling is the union of the roles they
 * hold, and every signed-in user except an anonymous guest holds `User`
 * beneath any household, event or staff role — so a `HouseholdOwner` reads
 * `Game` through `User`, though no `Game` line names them. Direct
 * `UserPermission` rows and plugin grants are runtime data and are not here.
 *
 * A grant added, removed, or moving between those three reaches fails here,
 * and the literal is updated in the same change. That diff is the point: it is
 * where a reviewer sees a list's answer set move. Any line that is not
 * `'binds …'` deserves a second look rather than a mechanical update — a new
 * `'every row'` or `'fixed filter'`, or a `'binds …'` that became either —
 * because each gives every holder of the role the same rows, and on a list
 * whose scope is only its ceiling that is the install-wide widening #365
 * exists to remove. A change inside a clause that keeps its reach is below
 * this pin's resolution; `ReadReach` says which.
 *
 * Typed on `ResourceType`, `SystemRole` and `PermissionSlug`, so a misspelt
 * key is a compile error and a new subject cannot go unpinned.
 */
type PinnedReadCeilings = Readonly<
  Record<
    ResourceType | 'all',
    Readonly<Partial<Record<SystemRole, Readonly<Partial<Record<PermissionSlug, ReadReach>>>>>>
  >
>;

const KNOWN_READ_CEILINGS: PinnedReadCeilings = {
  all: {
    Owner: { 'manage:all': 'every row' },
    Admin: { 'read:public_content': 'every row' },
    Moderator: { 'read:public_content': 'every row' },
  },
  SystemSetting: {},
  AuditLog: {
    Admin: { 'read:audit_log': 'every row' },
    Moderator: { 'read:audit_log': 'every row' },
  },
  ServerLog: {
    Admin: { 'manage:server_log': 'every row' },
  },
  Notification: {
    User: { 'read:notification:own': 'binds user.id' },
  },
  SafeHttpPolicy: {
    Admin: { 'read:safe_http_policy': 'every row', 'manage:safe_http_policy': 'every row' },
    Moderator: { 'read:safe_http_policy': 'every row' },
  },
  PrivacyPolicy: {
    Admin: { 'manage:privacy_policy': 'every row' },
  },
  DefaultHomeLayout: {
    Admin: { 'manage:default_home_layout': 'every row' },
  },
  Media: {},
  MediaObject: {
    User: { 'read:media_object:own': 'binds user.id', 'read:media_object:public': 'fixed filter' },
  },
  MediaContribution: {
    Admin: { 'read:media_contribution': 'every row' },
    Moderator: { 'read:media_contribution': 'every row' },
  },
  WebhookSubscription: {
    User: { 'manage:webhook_subscription:own': 'binds user.id', 'read:webhook_subscription:own': 'binds user.id' },
  },
  Quota: {
    Admin: { 'manage:quota': 'every row', 'read:quota': 'every row' },
    HouseholdOwner: {
      'manage:quota:household_member': 'binds householdId',
      'read:quota:household': 'binds householdId',
    },
    HouseholdAdmin: {
      'manage:quota:household_member': 'binds householdId',
      'read:quota:household': 'binds householdId',
    },
  },
  Job: {
    User: { 'read:job': 'fixed filter' },
  },
  Plugin: {
    Admin: { 'manage:plugin': 'every row', 'read:plugin': 'every row' },
    // Not the answer set anywhere. The two unit lists compose a scope of
    // their own against it, and the server list's column gate refuses it.
    User: { 'read:plugin:installed': 'fixed filter' },
  },
  PluginGrant: {},
  HouseholdPlugin: {
    HouseholdOwner: { 'manage:plugin:household': 'binds householdId', 'read:plugin:household': 'binds householdId' },
    HouseholdAdmin: { 'manage:plugin:household': 'binds householdId', 'read:plugin:household': 'binds householdId' },
  },
  UserPlugin: {},
  PluginLifecycleEvent: {},
  PluginRegistrySource: {},
  // User search composes its own scope against it: the name match, and the
  // caller left out.
  User: {
    User: { 'read:user:searchable': 'fixed filter' },
  },
  UserProfile: {
    User: {
      'read:user:profile:own': 'binds user.id',
      'read:user:profile:friends': 'binds user.id',
      'read:user:profile:friends-of-friends': 'binds user.id',
      'read:user:profile:extended-network': 'binds user.id',
      'read:user:profile:public': 'fixed filter',
    },
  },
  UserHomeLayout: {
    User: { 'read:home_layout:own': 'binds user.id' },
  },
  UserGameCustomization: {},
  UserPreferences: {
    User: { 'read:user_settings:own': 'binds user.id' },
  },
  Friendship: {
    User: { 'read:friendships:own': 'binds user.id' },
  },
  UpstreamAccount: {
    User: { 'read:upstream_account:own': 'binds user.id' },
  },
  FeedbackReport: {
    Admin: { 'read:feedback_report': 'every row', 'manage:feedback_report': 'every row' },
    Moderator: { 'read:feedback_report': 'every row' },
    User: { 'read:feedback_report:own': 'binds user.id' },
  },
  FeedbackSinkDispatch: {
    Admin: { 'read:feedback_sink_dispatch': 'every row' },
    Moderator: { 'read:feedback_sink_dispatch': 'every row' },
  },
  Campaign: {},
  Game: {
    User: {
      'read:game': 'binds user.id',
      'read:game:friends': 'binds user.id',
      'read:game:friends-of-friends': 'binds user.id',
      'read:game:extended-network': 'binds user.id',
      'read:game:public': 'fixed filter',
      'read:game:shared': 'binds user.id',
    },
    AnonymousUser: { 'read:game:public': 'fixed filter' },
  },
  // Game's ladder without `:shared`: products have no shares yet (#1571, #2038).
  Product: {
    User: {
      'read:product': 'binds user.id',
      'read:product:friends': 'binds user.id',
      'read:product:friends-of-friends': 'binds user.id',
      'read:product:extended-network': 'binds user.id',
      'read:product:public': 'fixed filter',
    },
    AnonymousUser: { 'read:product:public': 'fixed filter' },
  },
  GameCollection: {
    User: {
      'read:game_collection': 'binds user.id',
      'read:game_collection:household': 'binds user.id',
      'read:game_collection:friends': 'binds user.id',
      'read:game_collection:friends-of-friends': 'binds user.id',
      'read:game_collection:extended-network': 'binds user.id',
      'read:game_collection:public': 'fixed filter',
    },
    AnonymousUser: { 'read:game_collection:public': 'fixed filter' },
  },
  GameCreationRequest: {},
  GameCustomization: {},
  DataGateway: {
    Admin: { 'read:data_gateway': 'every row' },
  },
  DataGatewaySearch: {
    User: { 'read:data_gateway:search': 'every row' },
  },
  GameShare: {
    User: { 'read:game_share:own': 'binds user.id' },
    HouseholdOwner: { 'read:game_share:household': 'binds householdId, user.id' },
    HouseholdAdmin: { 'read:game_share:household': 'binds householdId, user.id' },
  },
  List: {
    User: {
      'read:list': 'binds user.id',
      'read:list:friends': 'binds user.id',
      'read:list:friends-of-friends': 'binds user.id',
      'read:list:extended-network': 'binds user.id',
      'read:list:public': 'fixed filter',
    },
  },
  Platform: {
    User: { 'read:platform': 'every row' },
  },
  PlatformGame: {
    User: { 'read:platform_game': 'every row' },
    AnonymousUser: { 'read:platform_game:public': 'fixed filter' },
  },
  // At an event the hosts and organizers read a limited play too, and in a
  // household its owners and admins, as the people on it do (#2008).
  Play: {
    User: {
      'read:play': 'binds user.id',
      'read:play:friends': 'binds user.id',
      'read:play:friends-of-friends': 'binds user.id',
      'read:play:extended-network': 'binds user.id',
      'read:play:public': 'fixed filter',
    },
    HouseholdOwner: {
      'read:play:household': 'binds householdId',
      'read:play:household:limited': 'binds householdId',
    },
    HouseholdAdmin: {
      'read:play:household': 'binds householdId',
      'read:play:household:limited': 'binds householdId',
    },
    HouseholdMember: { 'read:play:household': 'binds householdId' },
    HouseholdGuest: { 'read:play:household': 'binds householdId' },
    EventHost: { 'read:play:event': 'binds eventId', 'read:play:event:limited': 'binds eventId' },
    EventCoHost: { 'read:play:event': 'binds eventId', 'read:play:event:limited': 'binds eventId' },
    EventOrganizer: { 'read:play:event': 'binds eventId', 'read:play:event:limited': 'binds eventId' },
    EventModerator: { 'read:play:event': 'binds eventId' },
    EventParticipant: { 'read:play:event': 'binds eventId', 'read:play:event:chosen': 'binds eventId, user.id' },
    EventGuest: { 'read:play:event': 'binds eventId' },
    EventSpectator: { 'read:play:event': 'binds eventId' },
  },
  // Whoever can edit a play reads its other flags through the play (#2012).
  PlayFlag: {
    User: { 'read:play_flag:own': 'binds user.id' },
  },
  PlayLogEntry: {},
  // A note shared with the audience reads as its play does, and one shared with
  // the people on the play as a limited play does. The elevated users read every
  // shared note through their read of every type, and never a private one, which
  // the ability denies them (#2011).
  PlayNote: {
    User: {
      'read:play_note:own': 'binds user.id',
      'read:play_note:side': 'binds user.id',
      'read:play_note:people': 'binds user.id',
      'read:play_note:friends': 'binds user.id',
      'read:play_note:friends-of-friends': 'binds user.id',
      'read:play_note:extended-network': 'binds user.id',
      'read:play_note:public': 'fixed filter',
    },
    HouseholdOwner: {
      'read:play_note:household': 'binds householdId',
      'read:play_note:household:limited': 'binds householdId',
    },
    HouseholdAdmin: {
      'read:play_note:household': 'binds householdId',
      'read:play_note:household:limited': 'binds householdId',
    },
    HouseholdMember: { 'read:play_note:household': 'binds householdId' },
    HouseholdGuest: { 'read:play_note:household': 'binds householdId' },
    EventHost: { 'read:play_note:event': 'binds eventId', 'read:play_note:event:limited': 'binds eventId' },
    EventCoHost: { 'read:play_note:event': 'binds eventId', 'read:play_note:event:limited': 'binds eventId' },
    EventOrganizer: { 'read:play_note:event': 'binds eventId', 'read:play_note:event:limited': 'binds eventId' },
    EventModerator: { 'read:play_note:event': 'binds eventId' },
    EventParticipant: {
      'read:play_note:event': 'binds eventId',
      'read:play_note:event:chosen': 'binds eventId, user.id',
    },
    EventGuest: { 'read:play_note:event': 'binds eventId' },
    EventSpectator: { 'read:play_note:event': 'binds eventId' },
  },
  PlayPlayer: {},
  RuleVariant: {},
  // No role reads stores through a grant: the store list is open to anyone,
  // signed in or not (#933).
  Store: {},
  Household: {
    User: { 'read:households:friends': 'binds user.id', 'read:households': 'binds user.id' },
    HouseholdOwner: { 'read:household': 'binds householdId' },
    HouseholdAdmin: { 'read:household': 'binds householdId' },
    HouseholdMember: { 'read:household': 'binds householdId' },
    HouseholdGuest: { 'read:household': 'binds householdId' },
  },
  HouseholdMember: {
    Admin: { 'manage:household_member:administer': 'every row' },
    User: { 'read:household_member:friends': 'binds user.id' },
    HouseholdOwner: {
      'manage:household_member': 'binds householdId, user.id',
      'read:household_member': 'binds householdId',
    },
    HouseholdAdmin: {
      'manage:household_member:as-admin': 'binds householdId, user.id',
      'read:household_member': 'binds householdId',
    },
    HouseholdMember: { 'read:household_member': 'binds householdId' },
    HouseholdGuest: { 'read:household_member': 'binds householdId' },
  },
  HouseholdRole: {},
  HouseholdBan: {
    HouseholdOwner: { 'read:household_ban': 'binds householdId, user.id' },
    HouseholdAdmin: { 'read:household_ban': 'binds householdId, user.id' },
  },
  Invite: {
    HouseholdOwner: {
      'read:household_invite': 'binds householdId, user.id',
      'read:event_invite:household': 'binds householdId',
    },
    HouseholdAdmin: {
      'read:household_invite': 'binds householdId, user.id',
      'read:event_invite:household': 'binds householdId',
    },
    EventHost: { 'read:event_invite': 'binds eventId, user.id' },
    EventCoHost: { 'read:event_invite': 'binds eventId, user.id' },
  },
  Event: {
    Admin: { 'read:event': 'every row' },
    Moderator: { 'read:event': 'every row' },
    User: {
      'read:event:friends': 'binds user.id',
      'read:event:friends-of-friends': 'binds user.id',
      'read:event:extended-network': 'binds user.id',
      'read:event:public': 'fixed filter',
      'read:event:invitee': 'binds user.id',
    },
    HouseholdOwner: { 'read:event:participant:household': 'binds householdId' },
    HouseholdAdmin: { 'read:event:participant:household': 'binds householdId' },
    HouseholdMember: { 'read:event:participant:household': 'binds householdId' },
    HouseholdGuest: { 'read:event:participant:household': 'binds householdId' },
    EventHost: { 'read:event:participant': 'binds eventId, user.id' },
    EventCoHost: { 'read:event:participant': 'binds eventId, user.id' },
    EventOrganizer: { 'read:event:participant': 'binds eventId, user.id' },
    EventModerator: { 'read:event:participant': 'binds eventId, user.id' },
    EventParticipant: { 'read:event:participant': 'binds eventId, user.id' },
    EventGuest: { 'read:event:participant': 'binds eventId, user.id' },
    EventSpectator: { 'read:event:participant': 'binds eventId, user.id' },
  },
  EventAttendee: {
    HouseholdOwner: { 'manage:event_attendee:household': 'binds householdId' },
    HouseholdAdmin: { 'manage:event_attendee:household': 'binds householdId' },
    HouseholdMember: { 'read:event_attendee:household': 'binds householdId' },
    EventHost: { 'manage:event_attendee': 'binds eventId', 'read:event_attendee': 'binds eventId' },
    EventCoHost: { 'manage:event_attendee': 'binds eventId', 'read:event_attendee': 'binds eventId' },
    EventOrganizer: { 'read:event_attendee': 'binds eventId' },
    EventModerator: { 'read:event_attendee': 'binds eventId' },
    EventParticipant: { 'read:event_attendee': 'binds eventId' },
    EventGuest: { 'read:event_attendee': 'binds eventId' },
    EventSpectator: { 'read:event_attendee': 'binds eventId' },
  },
  EventAttendeeGameList: {
    HouseholdOwner: {
      'manage:attendee_game_list:household': 'binds householdId',
      'read:attendee_game_list:household': 'binds householdId',
    },
    HouseholdAdmin: {
      'manage:attendee_game_list:household': 'binds householdId',
      'read:attendee_game_list:household': 'binds householdId',
    },
    HouseholdMember: { 'read:attendee_game_list:household': 'binds householdId' },
    EventHost: { 'manage:attendee_game_list': 'binds eventId', 'read:attendee_game_list': 'binds eventId' },
    EventCoHost: { 'manage:attendee_game_list': 'binds eventId', 'read:attendee_game_list': 'binds eventId' },
    EventOrganizer: { 'read:attendee_game_list': 'binds eventId' },
    EventModerator: { 'manage:attendee_game_list': 'binds eventId', 'read:attendee_game_list': 'binds eventId' },
    EventParticipant: { 'read:attendee_game_list': 'binds eventId' },
    EventGuest: { 'read:attendee_game_list': 'binds eventId' },
    EventSpectator: { 'read:attendee_game_list': 'binds eventId' },
  },
  EventAvailabilityVote: {
    HouseholdOwner: { 'read:event_availability_vote:household': 'binds householdId' },
    HouseholdAdmin: { 'read:event_availability_vote:household': 'binds householdId' },
    HouseholdMember: { 'read:event_availability_vote:household': 'binds householdId' },
    EventHost: { 'read:event_availability_vote': 'binds eventId' },
    EventCoHost: { 'read:event_availability_vote': 'binds eventId' },
    EventOrganizer: { 'read:event_availability_vote': 'binds eventId' },
    EventModerator: { 'read:event_availability_vote': 'binds eventId' },
    EventParticipant: { 'read:event_availability_vote': 'binds eventId' },
    EventGuest: { 'read:event_availability_vote': 'binds eventId' },
    EventSpectator: { 'read:event_availability_vote': 'binds eventId' },
  },
  EventChatMessage: {
    EventHost: { 'read:event_chat_message': 'binds eventId' },
    EventCoHost: { 'read:event_chat_message': 'binds eventId' },
    EventOrganizer: { 'read:event_chat_message': 'binds eventId' },
    EventModerator: { 'read:event_chat_message': 'binds eventId' },
    EventParticipant: { 'read:event_chat_message': 'binds eventId' },
    EventGuest: { 'read:event_chat_message': 'binds eventId' },
    EventSpectator: { 'read:event_chat_message': 'binds eventId' },
  },
  // Read by exactly the roles that read the attendees, through the attendee
  // read or the manage that covers it (#1748).
  EventCheckIn: {
    HouseholdOwner: { 'read:event_check_in:household': 'binds householdId' },
    HouseholdAdmin: { 'read:event_check_in:household': 'binds householdId' },
    HouseholdMember: { 'read:event_check_in:household': 'binds householdId' },
    EventHost: { 'read:event_check_in': 'binds eventId' },
    EventCoHost: { 'read:event_check_in': 'binds eventId' },
    EventOrganizer: { 'read:event_check_in': 'binds eventId' },
    EventModerator: { 'read:event_check_in': 'binds eventId' },
    EventParticipant: { 'read:event_check_in': 'binds eventId' },
    EventGuest: { 'read:event_check_in': 'binds eventId' },
    EventSpectator: { 'read:event_check_in': 'binds eventId' },
  },
  EventGame: {
    HouseholdOwner: { 'read:event_game:household': 'binds householdId' },
    HouseholdAdmin: { 'read:event_game:household': 'binds householdId' },
    HouseholdMember: { 'read:event_game:household': 'binds householdId' },
    EventHost: { 'read:event_game': 'binds eventId' },
    EventCoHost: { 'read:event_game': 'binds eventId' },
    EventOrganizer: { 'read:event_game': 'binds eventId' },
    EventModerator: { 'read:event_game': 'binds eventId' },
    EventParticipant: { 'read:event_game': 'binds eventId' },
    EventGuest: { 'read:event_game': 'binds eventId' },
    EventSpectator: { 'read:event_game': 'binds eventId' },
  },
  EventGameNomination: {
    HouseholdOwner: { 'read:event_game_nomination:household': 'binds householdId' },
    HouseholdAdmin: { 'read:event_game_nomination:household': 'binds householdId' },
    HouseholdMember: { 'read:event_game_nomination:household': 'binds householdId' },
    EventHost: { 'read:event_game_nomination': 'binds eventId' },
    EventCoHost: { 'read:event_game_nomination': 'binds eventId' },
    EventOrganizer: { 'read:event_game_nomination': 'binds eventId' },
    EventModerator: { 'read:event_game_nomination': 'binds eventId' },
    EventParticipant: { 'read:event_game_nomination': 'binds eventId' },
    EventGuest: { 'read:event_game_nomination': 'binds eventId' },
    EventSpectator: { 'read:event_game_nomination': 'binds eventId' },
  },
  EventGameVote: {
    HouseholdOwner: { 'read:event_game_vote:household': 'binds householdId' },
    HouseholdAdmin: { 'read:event_game_vote:household': 'binds householdId' },
    HouseholdMember: { 'read:event_game_vote:household': 'binds householdId' },
    EventHost: { 'read:event_game_vote': 'binds eventId' },
    EventCoHost: { 'read:event_game_vote': 'binds eventId' },
    EventOrganizer: { 'read:event_game_vote': 'binds eventId' },
    EventModerator: { 'read:event_game_vote': 'binds eventId' },
    EventParticipant: { 'read:event_game_vote': 'binds eventId' },
    EventGuest: { 'read:event_game_vote': 'binds eventId' },
    EventSpectator: { 'read:event_game_vote': 'binds eventId' },
  },
  EventOccurrence: {
    User: {
      'read:event_occurrence:friends': 'binds user.id',
      'read:event_occurrence:friends-of-friends': 'binds user.id',
      'read:event_occurrence:extended-network': 'binds user.id',
      'read:event_occurrence:public': 'fixed filter',
      'read:event_occurrence:invitee': 'binds user.id',
    },
    HouseholdOwner: { 'read:event_occurrence:household': 'binds householdId' },
    HouseholdAdmin: { 'read:event_occurrence:household': 'binds householdId' },
    HouseholdMember: { 'read:event_occurrence:household': 'binds householdId' },
    HouseholdGuest: { 'read:event_occurrence:household': 'binds householdId' },
    EventHost: { 'read:event_occurrence': 'binds eventId' },
    EventCoHost: { 'read:event_occurrence': 'binds eventId' },
    EventOrganizer: { 'read:event_occurrence': 'binds eventId' },
    EventModerator: { 'read:event_occurrence': 'binds eventId' },
    EventParticipant: { 'read:event_occurrence': 'binds eventId' },
    EventGuest: { 'read:event_occurrence': 'binds eventId' },
    EventSpectator: { 'read:event_occurrence': 'binds eventId' },
  },
  EventPolicy: {
    User: {
      'read:event_policy:friends': 'binds user.id',
      'read:event_policy:friends-of-friends': 'binds user.id',
      'read:event_policy:extended-network': 'binds user.id',
      'read:event_policy:public': 'fixed filter',
      'read:event_policy:invitee': 'binds user.id',
    },
    HouseholdOwner: { 'read:event_policy:household': 'binds householdId' },
    HouseholdAdmin: { 'read:event_policy:household': 'binds householdId' },
    HouseholdMember: { 'read:event_policy:household': 'binds householdId' },
    HouseholdGuest: { 'read:event_policy:household': 'binds householdId' },
    EventHost: { 'read:event_policy': 'binds eventId' },
    EventCoHost: { 'read:event_policy': 'binds eventId' },
    EventOrganizer: { 'read:event_policy': 'binds eventId' },
    EventModerator: { 'read:event_policy': 'binds eventId' },
    EventParticipant: { 'read:event_policy': 'binds eventId' },
    EventGuest: { 'read:event_policy': 'binds eventId' },
    EventSpectator: { 'read:event_policy': 'binds eventId' },
  },
  // The permission catalog's tables carry no slug of their own (#772): the
  // Owner's manage:all and the staff roles' read:public_content, both under
  // `all` above, are the only grants that reach them.
  Permission: {},
  Role: {},
  RolePermission: {},
};

describe('the shipped catalog', () => {
  it('has exactly the pinned read ceilings, so a list whose answer set moves is a visible diff', () => {
    expect(
      deriveReadCeilings(PERMISSION_CATALOG, ROLE_PERMISSION_CATALOG, ['all', ...Object.values(ResourceType)]),
    ).toEqual(KNOWN_READ_CEILINGS);
  });
});
