import { SystemRole } from '../client';
import { assertRolePermissionCatalog } from './catalog-integrity';
import type { PermissionSlug } from './permission.catalog';
import { PERMISSION_CATALOG } from './permission.catalog';

/**
 * Role → slug assignments. Two lists are DERIVED rather than enumerated:
 *
 * - `HouseholdAdmin` = the owner list minus `HOUSEHOLD_OWNER_ONLY`, plus
 *   `HOUSEHOLD_ADMIN_ONLY`: the household admin's own member, invite and
 *   revoke permissions, which stop at the member role (#168);
 * - `EventCoHost` = the host list minus `EVENT_HOST_ONLY`.
 *
 * `Admin` used to be a third — every slug except `manage:all` — and is now
 * written out. The derivation read as "an Admin can do everything except the
 * Owner-only wildcard"; what it actually produced was 77 grants templated on a
 * household or event that the `roles` pass never supplies, so they rendered to
 * clauses matching nothing, plus `manage:content:moderate`, an unconditioned
 * `manage` on `all` that made the inert 77 irrelevant by granting everything
 * anyway. Staff authority is now a list somebody chose (#244). The cost is
 * real and is the point: a new slug reaches `Admin` only when someone adds it
 * here, where before it arrived for free and unexamined.
 *
 * Staff roles AUGMENT `User`; they do not mirror it. Every signed-in actor is
 * provisioned with `User` and elevation adds a role rather than replacing one
 * (#410), so a slug `User` already holds adds nothing to `Admin` or
 * `Moderator`: abilities union across an actor's roles and a second identical
 * `can` is a no-op. The enumeration originally repeated all 43 of `User`'s
 * slugs, because the derivation it replaced was "every slug except
 * `manage:all`" and writing that out preserved its contents rather than
 * choosing them. They are gone. What is left on a staff role is only what an
 * ordinary user does NOT have, which is also what makes the list readable as a
 * statement of staff authority.
 *
 * The subtraction is safe only because `User` is held independently — see
 * `user-provisioning.service.ts`. An actor granted `Admin` WITHOUT `User` is
 * now LESS capable than an ordinary user, which is the trap #410 describes for
 * `Owner`, and the reason neither role is ever assigned alone.
 *
 * `update:game:own`/`delete:game:own` are the one change here that is NOT a
 * subtraction, and calling it a move would understate it. `Admin` was their
 * only holder, and `Admin`'s own unconditioned `update:game`/`delete:game`
 * subsumed them, so they granted nothing anywhere: no user could edit a game
 * they had created. Putting them on `User` is a deliberate EXPANSION — every
 * authenticated actor gains them — and it is the rule the domain already runs
 * on: an imported game is always public and server-owned, while a game a user
 * creates may be private and is theirs to edit or delete. `delete:game:own`
 * reaches a HARD delete (`game.service.ts`), guarded only by a count of live
 * collection rows; that is the creator's own row to destroy, but it is a real
 * capability and not bookkeeping. `Admin` keeps the unconditioned pair that
 * looking after an install needs.
 *
 * Every other change is a removal, and none of them costs authority. The four
 * attendee-scoped event grants (`create:event_availability_vote`,
 * `create:event_game_vote`, `update:event_game_nomination:withdraw`,
 * `update:event_attendee:status:self`) are bound to the actor's OWN attendee
 * row: the event roles carry them for anyone who attends, and
 * `resolveActingAttendeeId` refuses a non-attendee before CASL is consulted. An
 * Admin attending as `EventSpectator` or `EventModerator` loses a vote it
 * should not have had — neither of those roles votes. `create:household_role`
 * and `delete:event` went the same way for a sharper reason: both were then
 * scoped `{{ user.id }}` and held by the role their own condition demanded —
 * `HouseholdOwner`/`HouseholdAdmin` for the first, `EventHost` (which an
 * event's creator is seeded as) for the second — so each rendered a clause
 * identical to one the actor already had. Neither is scoped that way now:
 * `delete:event` binds to the event its host attends (#567), and
 * `create:household_role` is gone from the catalog (#168). `Admin` now carries
 * no conditioned slug at all, which is the shape a global role should have: a
 * global role has no scope coordinate, so anything it holds that binds to one
 * is either inert or a duplicate.
 *
 * Because those lists are derived, every Owner-/Host-only slug has to be
 * named in the exclusion, or it is granted to the derived role silently, with
 * no compile-time signal. `update:household_role:transfer-ownership` is the
 * gate that keeps owner transitions (both directions) out of #156's
 * change-role endpoint; an Admin holding it would defeat that separation. The
 * household owner's member, invite and revoke permissions are excluded too,
 * because only a household owner acts on the household admin role (#168): a
 * household admin holding those could promote another household admin, remove
 * the rest, or revoke an invite a household owner sent with that role.
 *
 * Household roles hold the `:household` variant of every event sub-resource
 * grant, bound through the event's household; the event-bound original
 * belongs to the event roles alone, because the household pass never supplies
 * `{{ eventId }}` (#436, #432). Household owners and admins edit and cancel the
 * household's events, but delete neither an event nor its dates unless they
 * host it, and then through the host's grant (#168).
 *
 * A household or event role holds nothing `User` holds. Every signed-in
 * user's ability is built in one pass that includes `User`, so a scoped role's
 * copy of one of its slugs grants nothing. Where the condition names the actor
 * rather than the scope (`read:households`, `read:game_collection`), the copy
 * renders `User`'s clause again for every membership or attendance: one more
 * `OR` term per scope in that resource's ceiling. On households that was half
 * of the per-membership planning cost measured on #417. An anonymous guest's
 * ability is the exception — it carries `AnonymousUser`, not `User` — so an
 * event role given to a guest does not bring back what that role left to
 * `User`, such as `read:play` and `update:play:accepted`. Which of those a
 * guest's event role needs is #488's to decide.
 *
 * `AnonymousUser` is the one global role that repeats a `User` slug, and does
 * so on purpose. It is not an elevation: an anonymous user — a temporary,
 * account-less guest — is provisioned it INSTEAD of `User`, never beside it,
 * so its list is everything such a user can do rather than an addition to
 * anything (#484). Anyone can open an anonymous session, which is why that list
 * is pinned and why every entry on it must carry a condition, whatever `User`
 * holds. It reads Public collection entries, and Public games with their
 * platform games: the game routes, and the base games named on the collection
 * rows an anonymous user reads (#1076).
 *
 * Insertion order is the seed's assignment order.
 */

const HOUSEHOLD_OWNER: readonly PermissionSlug[] = [
  'create:event_game:household',
  'create:event_invite:household',
  'create:event_occurrence:household',
  'create:event:household',
  'create:play:household',
  'create:play_player:join:household',
  'create:game_share:household',
  'create:household_invite',
  'delete:event_game:household',
  'manage:quota:household_member',
  'delete:household_member:leave',
  // A member's own collection sharing and excluded games (#170): every
  // household role, the guest's included, holds it.
  'update:household_member:own',
  // Household bans (#782): owners and admins alike.
  'create:household_ban',
  'delete:household_ban',
  'read:household_ban',
  'update:household_ban',
  'read:quota:household',
  'delete:play:household',
  'delete:game_share:household',
  'delete:household',
  'manage:attendee_game_list:household',
  'manage:event_attendee:household',
  // Owners and admins read the attendees through the manage above, and
  // check-ins are read as widely as the attendee list (#1748).
  'read:event_check_in:household',
  'manage:household_member',
  // Plugin unit administration (#59 C4): household owners AND admins —
  // deliberately absent from every non-admin household role.
  'manage:plugin:household',
  'read:plugin:household',
  'read:attendee_game_list:household',
  'read:event_availability_vote:household',
  'read:event_game_nomination:household',
  'read:event_game_vote:household',
  'read:event_game:household',
  // The household roles that invite to the household's events list those
  // invites and revoke one someone else sent, attending or not (#742).
  'read:event_invite:household',
  'update:event_invite:revoke:household',
  'read:event_occurrence:household',
  'read:event_policy:household',
  // The Event row itself. Without it an owner updates a household event and
  // manages its attendees but cannot read the event unless attending it.
  'read:event:participant:household',
  'read:game_share:household',
  'read:household',
  'read:household_invite',
  'read:household_member',
  // Every household role reads the household's plays. Owners and admins, who
  // edit them all, also read the limited ones (#2008).
  'read:play:household',
  'read:play:household:limited',
  // And the notes shared on them, which they can remove (#2011).
  'delete:play_note:household',
  'read:play_note:household',
  'read:play_note:household:limited',
  'update:event_game_nomination:resolve:household',
  'update:event_occurrence:cancel:household',
  'update:event_occurrence:confirm:household',
  'update:event_occurrence:decline:household',
  'update:event_occurrence:household',
  'update:event_policy:household',
  'update:event:cancel:household',
  'update:event:household',
  // Only once its recorder is gone, while it is at no event (#2008).
  'update:play:access:household',
  'update:play:household',
  'update:game_share:approve',
  'update:household',
  'update:household_invite:approve',
  'update:household_invite:revoke',
  'update:household_role:transfer-ownership',
];

const HOUSEHOLD_OWNER_ONLY: readonly PermissionSlug[] = [
  'create:household_invite',
  'delete:household',
  'manage:household_member',
  'update:household_invite:revoke',
  'update:household_role:transfer-ownership',
];

// Only a household owner acts on the household admin role (#168). A household
// admin holds these in place of the owner's member, invite and revoke
// permissions: each stops at the member role.
const HOUSEHOLD_ADMIN_ONLY: readonly PermissionSlug[] = [
  'create:household_invite:as-admin',
  'manage:household_member:as-admin',
  'update:household_invite:revoke:as-admin',
];

const EVENT_HOST: readonly PermissionSlug[] = [
  'create:event_invite',
  'delete:event',
  'manage:event_attendee',
  'read:event_attendee',
  'read:event:participant',
  'update:event_attendee:status',
  'update:event:archive',
  'update:event:cancel',
  'update:event',

  // Plays: the host and co-hosts edit every play at the event, limited or
  // locked, and choose who else can. Organizers do too, but don't delete one
  // (#2008).
  'create:play_player:join',
  'create:play',
  'delete:play',
  'read:play:event:limited',
  'read:play:event',
  'update:play:access',
  'update:play',

  // The notes shared on those plays (#2011).
  'delete:play_note:event',
  'delete:play_note:event:access',
  'read:play_note:event',
  'read:play_note:event:limited',

  // Occurrences
  'create:event_occurrence',
  'delete:event_occurrence',
  'read:event_occurrence',
  'update:event_occurrence:cancel',
  'update:event_occurrence:confirm',
  'update:event_occurrence:decline',
  // The host and co-hosts open, end and reopen a date (#1747).
  'update:event_occurrence:open',
  'update:event_occurrence',

  // Check-ins: the host and co-hosts check themselves in, check in anyone on
  // the list, undo any check-in, and read them (#1748).
  'create:event_check_in:self',
  'create:event_check_in',
  'delete:event_check_in',
  'read:event_check_in',

  // Availability
  'create:event_availability_vote',
  'read:event_availability_vote',

  // Nominations
  'create:event_game_nomination',
  'read:event_game_nomination',
  'update:event_game_nomination:approve',
  'update:event_game_nomination:reject',
  'update:event_game_nomination:resolve',
  'update:event_game_nomination:withdraw',

  // Game votes
  'create:event_game_vote',
  'read:event_game_vote',

  // Event games
  'create:event_game',
  'delete:event_game',
  'read:event_game',

  // Game lists
  'create:attendee_game_list',
  'delete:attendee_game_list',
  'manage:attendee_game_list',
  'read:attendee_game_list',

  // Policy
  'read:event_policy',
  'update:event_policy',

  // Invites: the host and co-host list the event's invites, and revoke one
  // someone else sent (#742).
  'read:event_invite',
  'update:event_invite:revoke',

  // Chat: every event role reads, posts, and edits and deletes its own chat
  // messages; the host, co-host and event moderator also delete anyone's,
  // which is what makes them moderate the chat (#1543). Who may post right
  // now, within these grants, is the event's policy (#1544).
  'create:event_chat_message',
  'delete:event_chat_message:own',
  'delete:event_chat_message',
  'read:event_chat_message',
  'update:event_chat_message:own',
];

const EVENT_HOST_ONLY: readonly PermissionSlug[] = ['delete:event'];

export const ROLE_PERMISSION_CATALOG: Readonly<Record<SystemRole, readonly PermissionSlug[]>> = {
  [SystemRole.Owner]: ['manage:all'],
  [SystemRole.Admin]: [
    // Cross-subject read. The only wildcard a staff role holds, and read-only.
    'read:public_content',

    // Server staff administration: the writes that deliberately ignore the
    // household scope coordinate, so staff can act on a household they are no
    // member of. Transferring ownership is NOT among them — no route performs
    // it for a non-member, and the catalog says so rather than implying
    // otherwise (see the block comment on these slugs). Restore is conditioned
    // on the tombstone, so it can never reach a live household.
    'manage:household_member:administer',
    'delete:household:administer',
    'update:household:restore:administer',
    'delete:play:moderate',
    'delete:play_log_entry:moderate',
    'delete:play_note:moderate',

    // The games catalogue. Unconditioned, which is what looking after an install
    // requires: an imported game belongs to the server, and a user-created one
    // may be private without being beyond moderation. The `createdById`-scoped
    // pair lives on `User` and would add nothing here anyway.
    'update:game',
    'delete:game',

    // The product catalog (#1571), for the same reason.
    'update:product',
    'delete:product',

    // PlatformGame
    'create:platform_game',
    'update:platform_game',
    'delete:platform_game',

    // Platform
    'create:platform',
    'update:platform',
    'delete:platform',

    // Store. No delete: a store is retired, never deleted (#933).
    'create:store',
    'update:store',

    // DataGateway
    'read:data_gateway',
    'create:data_gateway',
    'update:data_gateway',
    'delete:data_gateway',

    // Events. Only the moderation variant: `delete:event` is bound to
    // `{{ eventId }}`, which the global pass never supplies, and the host
    // holds it through `EventHost` (#567).
    'read:event',
    'delete:event:moderate',

    // Media moderation
    'read:media_contribution',
    'update:media_contribution:moderate',

    // Feedback triage
    'read:feedback_report',
    'delete:feedback_report',
    'manage:feedback_report',
    'read:feedback_sink_dispatch',

    // Operations surfaces: the server's own, with no scope to bind to.
    'read:safe_http_policy',
    'manage:safe_http_policy',
    'manage:plugin',
    'read:plugin',
    'read:audit_log',
    'manage:server_log',
    'manage:quota',
    'read:quota',
    'update:system_setting',
    'manage:privacy_policy',
    'manage:default_home_layout',
  ],
  [SystemRole.Moderator]: [
    // Cross-subject read: a moderator triages content in households they are
    // no member of, and this is the grant that lets them see it.
    'read:public_content',

    // audit
    'read:audit_log',

    // event
    'read:event',
    'delete:event:moderate',

    // feedback
    'read:feedback_report',
    'read:feedback_sink_dispatch',

    // game
    'update:game',
    'delete:play:moderate',
    'delete:play_log_entry:moderate',
    'delete:play_note:moderate',

    // product
    'update:product',

    'read:safe_http_policy',

    // media
    'read:media_contribution',
    'update:media_contribution:moderate',
  ],
  [SystemRole.User]: [
    // event
    'create:event',
    'read:event:public',
    'read:event_occurrence:public',
    'read:event_policy:public',
    // An event the user holds an open invite to, with its dates and policy,
    // and none of its attendees (#742).
    'read:event:invitee',
    'read:event_occurrence:invitee',
    'read:event_policy:invitee',

    // feedback
    'create:feedback_report',
    'read:feedback_report:own',

    // friendships
    'create:friendship',
    'read:friendships:own',
    'update:friendship:own',
    'delete:friendship:own',
    'read:event:friends',
    'read:event:friends-of-friends',
    'read:event:extended-network',
    'read:event_occurrence:friends',
    'read:event_occurrence:friends-of-friends',
    'read:event_occurrence:extended-network',
    'read:event_policy:friends',
    'read:event_policy:friends-of-friends',
    'read:event_policy:extended-network',
    'read:households:friends',
    'read:household_member:friends',

    // upstream accounts
    'create:upstream_account:own',
    'read:upstream_account:own',
    'delete:upstream_account:own',

    // game
    'create:game',
    'delete:game:own',
    'read:data_gateway:search',
    'read:game',
    'read:game:friends',
    'read:game:friends-of-friends',
    'read:game:extended-network',
    'read:game:public',
    'read:game:shared',
    'read:job',
    'update:game:own',

    // product
    'create:product',
    'delete:product:own',
    'read:product',
    'read:product:friends',
    'read:product:friends-of-friends',
    'read:product:extended-network',
    'read:product:public',
    'update:product:own',

    // game share
    'create:game_share',
    'delete:game_share',
    'read:game_share:own',

    // game collection
    'create:game_collection',
    'delete:game_collection',
    'read:game_collection',
    'read:game_collection:household',
    'read:game_collection:friends',
    'read:game_collection:friends-of-friends',
    'read:game_collection:extended-network',
    'read:game_collection:public',
    'update:game_collection',

    // lists
    'create:list',
    'delete:list',
    'read:list',
    'read:list:friends',
    'read:list:friends-of-friends',
    'read:list:extended-network',
    'read:list:public',
    'update:list',

    // household
    'create:household',
    'read:households',

    // plays: the ones they recorded or are on, and the ones whose reach
    // admits them. Joining one comes from an event or household role (#2008).
    'create:play:own',
    'delete:play:own',
    'read:play',
    'read:play:friends',
    'read:play:friends-of-friends',
    'read:play:extended-network',
    'read:play:public',
    'update:play:accepted',
    // Only once its recorder is gone and no event or household has it (#2008).
    'update:play:access:accepted',
    'update:play:access:own',
    'update:play:own',

    // play notes: their own, and the ones a play they see shows them. They
    // remove someone else's from a play whose access is theirs (#2011).
    'create:play_note',
    'delete:play_note:accepted',
    'delete:play_note:own',
    'delete:play_note:recorded',
    'read:play_note:extended-network',
    'read:play_note:friends',
    'read:play_note:friends-of-friends',
    'read:play_note:own',
    'read:play_note:people',
    'read:play_note:public',
    'read:play_note:side',
    'update:play_note:own',
    'update:play_note:sharing',

    // play flags: raising one, and reading what became of it (#2012).
    'create:play_flag',
    'read:play_flag:own',

    // media
    'create:media_contribution',
    'create:media_object',
    'delete:media_object:own',
    'read:media_object:own',
    'read:media_object:public',
    'update:media_contribution:reclaim',
    'update:media_object:own',

    // notification
    'read:notification:own',
    'update:notification:own',

    // platform
    'read:platform_game',
    'read:platform',

    // plugin
    'read:plugin:installed',

    // rule variant
    'create:rule_variant',
    'update:rule_variant',
    'delete:rule_variant',

    // user
    'create:user_game_customization',
    'delete:user_game_customization',
    'read:user:profile:own',
    'read:user:profile:friends',
    'read:user:profile:friends-of-friends',
    'read:user:profile:extended-network',
    'read:user:profile:public',
    'read:user:searchable',
    'update:user_game_customization',
    'update:user:profile:own',

    // home layout
    'delete:home_layout:own',
    'read:home_layout:own',
    'update:home_layout:own',

    // user settings
    'read:user_settings:own',
    'update:user_settings:own',

    // webhook
    'manage:webhook_subscription:own',
    'read:webhook_subscription:own',
  ],
  [SystemRole.AnonymousUser]: [
    'read:game_collection:public',
    'read:game:public',
    'read:platform_game:public',
    'read:product:public',
  ],
  [SystemRole.HouseholdOwner]: HOUSEHOLD_OWNER,
  [SystemRole.HouseholdAdmin]: [
    ...HOUSEHOLD_OWNER.filter((slug) => !HOUSEHOLD_OWNER_ONLY.includes(slug)),
    ...HOUSEHOLD_ADMIN_ONLY,
  ],
  [SystemRole.HouseholdMember]: [
    // Members create household events as they record household plays, and
    // host the events they create; guests do neither (#168). What each
    // household role can do is the table in `libs/api/household/README.md`.
    'create:event:household',
    'create:play:household',
    'create:play_player:join:household',
    // Members invite under the household's member invite policy (#166);
    // guests never invite.
    'create:household_invite:member-approval',
    'create:household_invite:member-direct',
    // Members share the games they created under the household's member share
    // policy (#810); guests never share with the household.
    'create:game_share:household:member-approval',
    'create:game_share:household:member-direct',
    'read:attendee_game_list:household',
    'read:event_attendee:household',
    // Check-ins are read as widely as the attendee list (#1748).
    'read:event_check_in:household',
    'read:event_availability_vote:household',
    'read:event_game_nomination:household',
    'read:event_game_vote:household',
    'read:event_game:household',
    'read:household_member',
    'delete:household_member:leave',
    'update:household_member:own',
    'read:event_occurrence:household',
    'read:event_policy:household',
    'read:event:participant:household',
    'read:household',
    'read:play:household',
    'read:play_note:household',
    // Only a play whose level is Everyone, away from an event (#2008).
    'update:play:household:everyone',
  ],
  [SystemRole.HouseholdGuest]: [
    // A guest reads the household's events with their dates and rules, but
    // not who attends them, reads and joins its plays (#2008), sets its own
    // collection sharing and excluded games (#170), and leaves; the rest of a
    // guest's reach comes from `User` (#168). See the table in
    // `libs/api/household/README.md`.
    'create:play_player:join:household',
    'delete:household_member:leave',
    'read:event:participant:household',
    'read:event_occurrence:household',
    'read:event_policy:household',
    'read:household',
    'read:household_member',
    'read:play:household',
    'read:play_note:household',
    'update:household_member:own',
  ],
  [SystemRole.EventHost]: EVENT_HOST,
  [SystemRole.EventCoHost]: EVENT_HOST.filter((slug) => !EVENT_HOST_ONLY.includes(slug)),
  [SystemRole.EventOrganizer]: [
    'create:attendee_game_list',
    'create:event_attendee:attending-role',
    'create:event_availability_vote',
    'create:event_chat_message',
    'create:event_check_in',
    'create:event_check_in:self',
    'create:event_invite',
    'create:event_occurrence',
    'create:play_player:join',
    'create:play',
    'delete:attendee_game_list',
    'delete:event_attendee:attending-role',
    'delete:event_chat_message:own',
    'delete:event_check_in',
    'delete:play_note:event',
    'delete:play_note:event:access',
    'read:attendee_game_list',
    'read:event_attendee',
    'read:event_availability_vote',
    'read:event_chat_message',
    'read:event_check_in',
    'read:event_game_nomination',
    'read:event_game_vote',
    'read:event_game',
    'read:event_occurrence',
    'read:event_policy',
    'read:event:participant',
    'read:play:event:limited',
    'read:play:event',
    'read:play_note:event',
    'read:play_note:event:limited',
    'update:event_attendee:status',
    'update:event_chat_message:own',
    // An organizer runs the night with the hosts: they open, end and reopen
    // a date, though they don't confirm, decline or cancel one (#979, #1747).
    'update:event_occurrence:open',
    'update:event_occurrence',
    // The one setting of the policy they change: who edits the event's plays (#2008).
    'update:event_policy:play_editing',
    'update:event',
    // They edit every play and choose who else can, as the hosts do, and delete
    // none (#2008).
    'update:play:access',
    'update:play',
  ],
  [SystemRole.EventModerator]: [
    'create:event_attendee:attending-role',
    'create:event_chat_message',
    'create:event_check_in:self',
    'create:play_player:join',
    'delete:event_attendee:attending-role',
    'delete:event_chat_message:own',
    'delete:event_chat_message',
    'delete:event_game',
    // Only a play they can see, so not a limited one (#2008).
    'delete:play:event',
    // Nor a note they can't read (#2011).
    'delete:play_note:event',
    'manage:attendee_game_list',
    'read:attendee_game_list',
    'read:event_attendee',
    'read:event_availability_vote',
    'read:event_chat_message',
    'read:event_check_in',
    'read:event_game_nomination',
    'read:event_game_vote',
    'read:event_game',
    'read:event_occurrence',
    'read:event_policy',
    'read:event:participant',
    'read:play:event',
    'read:play_note:event',
    'update:event_attendee:status',
    'update:event_chat_message:own',
    'update:event_game_nomination:resolve',
    'update:event_occurrence:cancel',
    'update:event_occurrence',
    'update:event',
  ],
  [SystemRole.EventParticipant]: [
    'create:attendee_game_list',
    'create:event_availability_vote',
    'create:event_chat_message',
    'create:event_check_in:self',
    'create:event_game_nomination',
    'create:event_game_vote',
    'create:event_invite',
    'create:play_player:join',
    'create:play',
    'create:media:upload',
    'delete:attendee_game_list',
    'delete:event_chat_message:own',
    'read:attendee_game_list',
    'read:event_attendee',
    'read:event_availability_vote',
    'read:event_chat_message',
    'read:event_check_in',
    'read:event_game_nomination',
    'read:event_game_vote',
    'read:event_game',
    'read:event_occurrence',
    'read:event_policy',
    'read:event:participant',
    'read:play:event:chosen',
    'read:play:event',
    'read:play_note:event',
    'read:play_note:event:chosen',
    'update:event_attendee:status:self',
    'update:event_chat_message:own',
    'update:event_game_nomination:withdraw',
    'update:play:everyone',
  ],
  [SystemRole.EventGuest]: [
    'create:attendee_game_list',
    'create:event_availability_vote',
    'create:event_chat_message',
    'create:event_check_in:self',
    'create:play_player:join',
    'delete:attendee_game_list',
    'delete:event_chat_message:own',
    'read:attendee_game_list',
    'read:event_attendee',
    'read:event_availability_vote',
    'read:event_chat_message',
    'read:event_check_in',
    'read:event_game_nomination',
    'read:event_game_vote',
    'read:event_game',
    'read:event_occurrence',
    'read:event_policy',
    'read:event:participant',
    'read:play:event',
    'read:play_note:event',
    'update:event_attendee:status:self',
    'update:event_chat_message:own',
  ],
  [SystemRole.EventSpectator]: [
    // A spectator holds the post like every attending role; the event's
    // policy decides whether spectators post, and the chat's access check
    // reads it (#1543, #1544).
    'create:event_chat_message',
    'create:event_check_in:self',
    'create:play_player:observer:join',
    'delete:event_chat_message:own',
    'read:attendee_game_list',
    'read:event_attendee',
    'read:event_availability_vote',
    'read:event_chat_message',
    'read:event_check_in',
    'read:event_game_nomination',
    'read:event_game_vote',
    'read:event_game',
    'read:event_occurrence',
    'read:event_policy',
    'read:event:participant',
    'read:play:event',
    'read:play_note:event',
    // A spectator is part of the headcount, so they answer whether they are
    // coming, as every other attending role does (#568).
    'update:event_attendee:status:self',
    'update:event_chat_message:own',
  ],
};

assertRolePermissionCatalog(ROLE_PERMISSION_CATALOG, PERMISSION_CATALOG);

/**
 * Grants a role should hold together. Read each pair as "the first is undone
 * by the second": approving a member's invite lets it out to the invitee, and
 * revoking takes an invite back. A role that approves with no revoke lets out
 * an invite it cannot take back, and one that revokes with no approve can turn
 * a member's invite down but never let it through.
 *
 * One first can have several seconds, and a role needs only one of them: a
 * household owner revokes any invite, while a household admin's revoke stops
 * at invites offering the member or guest role (#168). So a role is unpaired
 * when it holds a first and none of the seconds paired with it, or a second
 * without its first. No shipped role is. An edit on the server (#772) can
 * leave a role unpaired, which is allowed with a warning rather than refused.
 */
export const PAIRED_GRANTS: readonly (readonly [PermissionSlug, PermissionSlug])[] = [
  ['update:household_invite:approve', 'update:household_invite:revoke'],
  ['update:household_invite:approve', 'update:household_invite:revoke:as-admin'],
];
