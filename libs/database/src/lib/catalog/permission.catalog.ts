import type { EnumReachFilter, Prisma } from '../client';
import { Action, ResourceType, RiskLevel } from '../client';
import {
  acceptedFriendOf,
  friendOfFriendOf,
  REACHES_ADMITTING_FRIENDS,
  withinExtendedNetworkOf,
} from '../utils/friendship-conditions';
import { liveHouseholdOf } from '../utils/household-conditions';
import { gameSharedWith } from '../utils/share-conditions';
import { assertJsonConditions, assertUniqueSlugs, assertValidSubjects } from './catalog-integrity';
import type { CatalogSubject, DefinedPermission } from './permission-entry';
import { permission } from './permission-entry';

// Relational clause meaning "this User node is an accepted friend of the
// acting user", rendered by the ability factory against `{{ user.id }}` and
// evaluated live against the friendship table at query time. Its shape is
// `acceptedFriendOf`'s, which list scopes share, so a rule and a list agree on
// who a friend is. Typed as the `User` where-clause it is spliced into (not
// `as const`: a readonly tuple is not a `UserWhereInput[]`), so its paths are
// checked like any entry's — and therefore module-private: that type is
// mutable, and every entry below that uses it holds this one object by
// reference, so exporting it would hand a consumer a writable alias into
// shipped conditions the catalog presents as readonly.
const acceptedFriendOfActingUser = acceptedFriendOf('{{ user.id }}');

// The rungs of the reach ladder that admit a friend
// (`REACHES_ADMITTING_FRIENDS`). Module-private for the reasons
// `acceptedFriendOfActingUser` gives.
const reachAdmittingFriends = {
  in: [...REACHES_ADMITTING_FRIENDS],
} satisfies EnumReachFilter;

// Relational clause meaning "this User node is a friend of a friend of the
// acting user, with no block between them" (#496). Its shape is
// `friendOfFriendOf`'s, which the game list scope and the invite gate share.
// Module-private for the reasons `acceptedFriendOfActingUser` gives.
//
// Every friends-of-friends rule writes `{ AND: [{ reach: 'FriendsOfFriends' },
// <relation> ] }`, unlike the friends rules, and for one reason: cost. The
// first friendship step is a subquery Postgres builds once per statement. The
// second runs again for every row that reaches it. Measured on #496, it made
// a list three to ten times slower wherever it ran on rows a reach test would
// have turned away.
// - The rule admits `FriendsOfFriends` alone. A `Public` item reaches a friend
//   of a friend through the public rule beside it, so an arm that also passed
//   `Public` rows would run the second step on them for nothing. The ceiling's
//   arms come in the order the grants load, which nothing fixes.
// - The reach test comes first in an `AND`, which Prisma emits in order.
//   Written as sibling keys, a relation nested in a to-one filter is emitted
//   ahead of the scalar beside it.
const friendOfFriendOfActingUser = friendOfFriendOf('{{ user.id }}');

// Relational clause meaning "the extended network table puts this User node within
// three friendship steps of the acting user, with no block between them"
// (#497). Its shape is `withinExtendedNetworkOf`'s, which `gameListScope` and
// `browseEventScope` share. Module-private for the reasons
// `acceptedFriendOfActingUser` gives.
//
// Every extended network permission sits beside a friends-of-friends
// permission, admits `ExtendedNetwork` alone and is shaped as
// `friendOfFriendOfActingUser` explains. It reads the table alone, for these
// reasons:
// - Direct friends come in through the friends permissions, which admit the
//   rung, so a friend never waits for the job that writes the table.
// - The friends-of-friends permissions stay exact on their own rung, reading
//   the friendships. At `ExtendedNetwork` a friend of a friend reads through
//   the table, as anyone three steps away does, rather than through a second
//   permission that would cost each row another lookup.
// - Blocks, and on profiles bans, are checked in the query, so they take
//   effect before any job runs. Only an unfriend waits for the job.
const withinExtendedNetworkOfActingUser = withinExtendedNetworkOf('{{ user.id }}');

// The games shared with the acting user, by name or through a household they
// belong to, once each share is in effect (#810). Its shape is
// `gameSharedWith`'s, which the game list scope shares, so a read by id and
// the list agree on what is shared with a user. Module-private for the reasons
// `acceptedFriendOfActingUser` gives.
const gameSharedWithActingUser = gameSharedWith('{{ user.id }}');

// The owner's preference for showing their collection to friends. An absent
// preferences row reads as the schema default, `true`, as FriendshipService
// reads it. The friends-of-friends and extended network permissions carry it
// too, so a wider circle never sees what the narrower one can't (#496, #497).
// Module-private for the reasons `acceptedFriendOfActingUser` gives.
const showsCollectionToFriends = {
  OR: [{ preferences: null }, { preferences: { is: { showCollectionToFriends: true } } }],
} satisfies Prisma.UserWhereInput;

// A user who isn't banned, by the test user search applies
// (`read:user:searchable`): `banned` alone, not its expiry, so a lapsed ban
// still counts until better-auth lifts it at the user's next sign-in (#840).
// Module-private for the reasons `acceptedFriendOfActingUser` gives.
const unbannedUser = { banned: false } satisfies Prisma.UserWhereInput;

// An EventGame hangs off the event itself or off one of its occurrences
// (exactly one FK is set), so a grant bound to an event has to name both
// paths, and the household variant both paths' households. Typed as the
// `EventGame` where-clause they are spliced into and module-private, for the
// reasons `acceptedFriendOfActingUser` gives.
const eventGameInEvent = {
  OR: [{ eventId: '{{ eventId }}' }, { occurrence: { is: { eventId: '{{ eventId }}' } } }],
} satisfies Prisma.EventGameWhereInput;

const eventGameInHousehold = {
  OR: [
    { event: { is: { householdId: '{{ householdId }}' } } },
    { occurrence: { is: { event: { is: { householdId: '{{ householdId }}' } } } } },
  ],
} satisfies Prisma.EventGameWhereInput;

// The acting user's own attendee row, in the event the grant was rendered
// for. An event role is rendered once per attendance, so a grant on the
// actor's own row names the event as well as the user: a user-only clause
// rendered from one event matched the actor's row in every event they attend
// (#432, #458). Typed as the `EventAttendee` where-clause it is spliced into
// and module-private, for the reasons `acceptedFriendOfActingUser` gives.
const actingUserAttendeeInEvent = {
  userId: '{{ user.id }}',
  eventId: '{{ eventId }}',
} satisfies Prisma.EventAttendeeWhereInput;

// An attendee row in the event whose role attends it rather than runs it:
// participant, guest or spectator. The role is matched through the row's role
// assignment, so an add must name the role it is about to write and a removal
// matches the row's own. Typed and module-private for the reasons
// `acceptedFriendOfActingUser` gives.
const attendingRoleInEvent = {
  eventId: '{{ eventId }}',
  role: { is: { role: { is: { name: { in: ['EventParticipant', 'EventGuest', 'EventSpectator'] } } } } },
} satisfies Prisma.EventAttendeeWhereInput;

// An invite to the event the grant was rendered for, an event the acting user
// hosts or co-hosts: whose invites the host's list and revoke reach (#742).
// The role clause is read off the event's roster, as `create:event_invite`'s
// is, so a host demoted while a request of theirs is in flight is refused.
// One fragment keeps the list and the revoke on one audience. Typed and
// module-private for the reasons `acceptedFriendOfActingUser` gives.
const inviteToEventActingUserHosts = {
  eventId: '{{ eventId }}',
  event: {
    is: {
      attendees: {
        some: {
          userId: '{{ user.id }}',
          role: { is: { role: { is: { name: { in: ['EventHost', 'EventCoHost'] } } } } },
        },
      },
    },
  },
} satisfies Prisma.InviteWhereInput;

// An invite to one of the household's events, bound as
// `create:event_invite:household` is (#742). The `:household` variants follow
// the actor's household role as their ability was built and read no household
// roster, as every `:household` event grant (`create:event_invite:household`,
// `manage:event_attendee:household`) does, so "asked again under the event's
// lock" never means the household role is checked again. They are rated as
// `read:event_invite` and `update:event_invite:revoke` are. Typed and
// module-private for the reasons `acceptedFriendOfActingUser` gives.
const inviteToHouseholdEvent = {
  event: { is: { householdId: '{{ householdId }}' } },
} satisfies Prisma.InviteWhereInput;

// An event the acting user holds an open invite to: `Pending`, and not
// withheld from them (#742). An invite that is accepted, declined, withdrawn,
// revoked or swept as expired no longer matches. An expired invite the hourly
// sweep hasn't reached yet still reads `Pending`, so it opens the event for up
// to an hour past its expiry. Typed and module-private for the reasons
// `acceptedFriendOfActingUser` gives.
const openInviteToActingUser = {
  invites: { some: { inviteeId: '{{ user.id }}', status: 'Pending', withheld: false } },
} satisfies Prisma.EventWhereInput;

// The Event columns `PATCH /events/:id` writes, which the edit grants are
// bound to (#795). Leaving out the cancel columns and `archivedAt` is what
// keeps those grants from passing the cancel and archive routes, whose checks
// name those columns: an organizer edits an event but doesn't call it off.
// `PATCH` checks each column a patch sends, so the cancel and archive
// permissions, bound to other columns, don't pass it either (#1295). The
// event lib keeps its own copy for the route, and a spec there pins the two
// equal. Module-private for the reasons `acceptedFriendOfActingUser` gives.
const EVENT_PATCH_FIELDS = [
  'title',
  'description',
  'image',
  'location',
  'url',
  'type',
  'reach',
  'schedulingMode',
] as const satisfies readonly Prisma.EventScalarFieldEnum[];

// The EventOccurrence columns `PATCH /events/:eventId/occurrences/:occurrenceId`
// writes, which the date's edit permissions are bound to (#979). As with the
// event's PATCH (#1295), each field a request sends is checked. Leaving out the status columns is what keeps these
// permissions from passing the confirm, decline and cancel routes: an event
// organizer edits a date but doesn't confirm, decline or cancel it. Module-private for the
// reasons `acceptedFriendOfActingUser` gives.
const OCCURRENCE_EDIT_FIELDS = [
  'label',
  'startDate',
  'endDate',
  'location',
  'sortOrder',
] as const satisfies readonly Prisma.EventOccurrenceScalarFieldEnum[];

// The acting user's membership row, holding `HouseholdOwner` or
// `HouseholdAdmin`, in the household whose `members.some` it is spliced into.
// Several permissions gate on it, and one fragment keeps an edit to who counts
// from missing a copy. Typed and module-private for the reasons
// `acceptedFriendOfActingUser` gives.
const ownerOrAdminMembershipOfActingUser = {
  userId: '{{ user.id }}',
  role: { is: { role: { is: { name: { in: ['HouseholdOwner', 'HouseholdAdmin'] } } } } },
} satisfies Prisma.HouseholdMemberWhereInput;

// The acting user's membership row holding `HouseholdOwner`, for the member,
// invite and revoke permissions only a household owner holds (#168). The
// services ask again of the roster read under the household lock, and this
// clause is what lets that answer tell a household owner from a household
// admin: an owner whose ownership transfer landed first is refused. Typed and
// module-private for the reasons `acceptedFriendOfActingUser` gives.
const ownerMembershipOfActingUser = {
  userId: '{{ user.id }}',
  role: { is: { role: { is: { name: 'HouseholdOwner' } } } },
} satisfies Prisma.HouseholdMemberWhereInput;

// The acting user's membership row holding `HouseholdMember`, in the household
// whose `members.some` it is spliced into: what a member's invite and share
// permissions gate on, beside the household's policy (#166, #810). One
// fragment keeps an edit to who counts from missing a copy. Typed and
// module-private for the reasons `acceptedFriendOfActingUser` gives.
const memberRoleMembershipOfActingUser = {
  userId: '{{ user.id }}',
  role: { is: { role: { is: { name: 'HouseholdMember' } } } },
} satisfies Prisma.HouseholdMemberWhereInput;

// The household roles a household admin acts on: the member and guest roles.
// Only a household owner acts on the household admin role (#168), so the
// household admin's copies of the member, invite and revoke permissions match
// a target or an offer holding one of these. Typed and module-private for the
// reasons `acceptedFriendOfActingUser` gives.
const memberOrGuestRoleName = { in: ['HouseholdMember', 'HouseholdGuest'] } satisfies Prisma.StringFilter<'Role'>;

// A member's invite into their own household (#166): the acting user holds the
// member role there, the household's settings let members invite in this way,
// and the invite offers the member or guest role. Offering admin is refused, as
// it would let a member make an admin; an owner or admin invites one directly.
// Typed and module-private for the reasons `acceptedFriendOfActingUser` gives.
const memberInviteUnder = (memberInvitePolicy: 'Direct' | 'NeedsApproval') =>
  ({
    householdId: '{{ householdId }}',
    role: { is: { name: memberOrGuestRoleName } },
    household: {
      is: {
        settings: { is: { memberInvitePolicy } },
        members: { some: memberRoleMembershipOfActingUser },
      },
    },
  }) satisfies Prisma.InviteWhereInput;

// A ban from a household the acting user is an owner or admin of, as the four
// household ban permissions condition on it (#782). Typed and module-private
// for the reasons `acceptedFriendOfActingUser` gives.
const ownerOrAdminHouseholdBan = {
  householdId: '{{ householdId }}',
  household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
} satisfies Prisma.HouseholdBanWhereInput;

// A live game the acting user created, in the share whose `game` it is spliced
// into: every create of a share names one (#810). One fragment keeps an edit to
// which games may be shared from missing a copy. Typed and module-private for
// the reasons `acceptedFriendOfActingUser` gives.
const liveGameOfActingUser = {
  deletedAt: null,
  createdById: '{{ user.id }}',
} satisfies Prisma.GameWhereInput;

// A member's share of a game into their own household (#810): the acting user
// holds the member role there, the household's settings let members share in
// this way, and the game is a live one the acting user created. A household
// owner or admin shares directly, whatever the policy, and a guest never
// shares with the household.
// Typed and module-private for the reasons `acceptedFriendOfActingUser` gives.
const memberShareUnder = (memberSharePolicy: 'Direct' | 'NeedsApproval') =>
  ({
    householdId: '{{ householdId }}',
    game: { is: liveGameOfActingUser },
    household: {
      is: {
        settings: { is: { memberSharePolicy } },
        members: { some: memberRoleMembershipOfActingUser },
      },
    },
  }) satisfies Prisma.GameShareWhereInput;

// The play's current sitting is at a date of the event the grant was rendered
// for: its hosts edit the play, wherever its earlier sittings were (#2008).
// Typed and module-private, as every play fragment below, for the reasons
// `acceptedFriendOfActingUser` gives.
const playNowAtEvent = {
  currentSitting: { is: { occurrence: { is: { eventId: '{{ eventId }}' } } } },
} satisfies Prisma.PlayWhereInput;

// Any of the play's sittings was at a date of the event, so everyone who was at
// one event of a play finished at another still reads it (#2008).
const playedAtEvent = {
  sittings: { some: { occurrence: { is: { eventId: '{{ eventId }}' } } } },
} satisfies Prisma.PlayWhereInput;

// The play is at the event and was never anywhere else, so one event can't
// delete another's record, or choose who sees a play that came from elsewhere
// while its recorder is there to. `every` is true of a play with no sittings,
// so the current sitting stays beside it (#2008).
const playedOnlyAtEvent = {
  ...playNowAtEvent,
  sittings: { every: { occurrence: { is: { eventId: '{{ eventId }}' } } } },
} satisfies Prisma.PlayWhereInput;

// The acting user is one of the play's chosen editors. On its own it grants
// nothing: each permission pairs it with being on the play or attending its
// event, so a choice left behind when they leave gives them nothing (#2008).
const chosenEditor = {
  editors: { some: { userId: '{{ user.id }}' } },
} satisfies Prisma.PlayWhereInput;

// A play anyone who may join plays can join: joining lets them edit it, so a
// locked play is closed to them, and so is one they can't see (#2008).
const takesPlayers = {
  audienceLimited: false,
  editing: { in: ['Players', 'Everyone'] },
} satisfies Prisma.PlayWhereInput;

// The play is at no event now (#2008). Deleting an event keeps its row and
// nothing restores one, so a play at a deleted event is at none.
const awayFromEvents = {
  OR: [
    { currentSittingId: null },
    { currentSitting: { is: { occurrenceId: null } } },
    { currentSitting: { is: { occurrence: { is: { event: { is: { deletedAt: { not: null } } } } } } } },
  ],
} satisfies Prisma.PlayWhereInput;

// No household looks after the play (#2008). A deleted one doesn't: its roles
// grant nothing until it is restored, and then it looks after the play again.
const awayFromHouseholds = {
  OR: [{ householdId: null }, { household: { is: { deletedAt: { not: null } } } }],
} satisfies Prisma.PlayWhereInput;

// Whoever recorded the play deleted their account, and no event or household is
// left to look after it, so its accepted players do: they edit it even when it
// is locked, and choose who else can edit and see it. Nobody else could ever
// unlock it, or narrow one that everyone can see (#2008). A test for null
// passes on an instance that was built without the column, so whoever checks a
// play loads the whole row.
const leftWithoutRecorder = {
  recordedById: null,
  AND: [awayFromHouseholds, awayFromEvents],
} satisfies Prisma.PlayWhereInput;

// The acting user played or ran the play, and accepted being on it. Someone who
// only watched doesn't count, whether or not they accepted (#2008).
const acceptedByActingUser = {
  players: { some: { userId: '{{ user.id }}', accepted: true, role: { in: ['Player', 'GameMaster'] } } },
} satisfies Prisma.PlayWhereInput;

// The play was played or run by someone `user` matches, who accepted being on
// it: whose friends its reach admits (#2008). Not whoever recorded it, who may
// be shop staff noting down other people's night, and not someone who only
// watched. The three tests sit in one `some`, so they are all of one person.
const playedBy = (user: Prisma.UserWhereInput) =>
  ({
    players: { some: { accepted: true, role: { in: ['Player', 'GameMaster'] }, user: { is: user } } },
  }) satisfies Prisma.PlayWhereInput;

// The acting user has a place on the play: in any role, accepted or not.
const actingUserOnPlay = {
  players: { some: { userId: '{{ user.id }}' } },
} satisfies Prisma.PlayWhereInput;

// Each of the next group is what one play permission tests, and what the play
// note permission of the same name tests of the note's play (#2011). So a note
// shared with the people on a play, or with everyone who sees it, is read and
// removed by whom the play's own rules say.
const recordedByActingUser = {
  recordedById: '{{ user.id }}',
} satisfies Prisma.PlayWhereInput;

const recordedOrPlayedByActingUser = {
  OR: [recordedByActingUser, actingUserOnPlay],
} satisfies Prisma.PlayWhereInput;

const playReachingFriend = {
  audienceLimited: false,
  reach: reachAdmittingFriends,
  ...playedBy(acceptedFriendOfActingUser),
} satisfies Prisma.PlayWhereInput;

// The reach test comes first in the `AND`, for the cost
// `friendOfFriendOfActingUser` explains. Through the players it matters more:
// a page took 139 ms with 3,000 plays at this reach among 30,000 (#2008).
const playReachingFriendOfFriend = {
  audienceLimited: false,
  AND: [{ reach: 'FriendsOfFriends' }, playedBy(friendOfFriendOfActingUser)],
} satisfies Prisma.PlayWhereInput;

const playReachingExtendedNetwork = {
  audienceLimited: false,
  AND: [{ reach: 'ExtendedNetwork' }, playedBy(withinExtendedNetworkOfActingUser)],
} satisfies Prisma.PlayWhereInput;

const publicPlay = {
  audienceLimited: false,
  reach: 'Public',
} satisfies Prisma.PlayWhereInput;

const openPlayAtEvent = {
  audienceLimited: false,
  ...playedAtEvent,
} satisfies Prisma.PlayWhereInput;

const chosenEditorAtEvent = {
  ...playNowAtEvent,
  ...chosenEditor,
} satisfies Prisma.PlayWhereInput;

const householdPlay = {
  householdId: '{{ householdId }}',
} satisfies Prisma.PlayWhereInput;

const openHouseholdPlay = {
  ...householdPlay,
  audienceLimited: false,
} satisfies Prisma.PlayWhereInput;

// Who runs the event controls the access of a play that was only ever there, and
// of one that came from elsewhere once its recorder is gone (#2008).
const accessHeldByEvent = {
  OR: [playedOnlyAtEvent, { recordedById: null, ...playNowAtEvent }],
} satisfies Prisma.PlayWhereInput;

const accessLeftToAcceptedPlayers = {
  ...acceptedByActingUser,
  ...leftWithoutRecorder,
} satisfies Prisma.PlayWhereInput;

// A note its author shared with the people on the play, or more widely (#2011).
// Each pairs with a test of the play, because deleting the play leaves the level
// as it was. Typed and module-private as the play fragments are.
const sharedWithPeople = {
  sharing: { in: ['People', 'Audience'] },
} satisfies Prisma.PlayNoteWhereInput;

const sharedWithAudience = {
  sharing: 'Audience',
} satisfies Prisma.PlayNoteWhereInput;

// Shared with the side the acting user is on now. The note keeps the side it was
// shared with when its author moves to another, so this asks about the note's
// side and never about the author's (#2011).
const sharedWithSideOfActingUser = {
  sharing: 'Side',
  side: { is: { players: { some: { userId: '{{ user.id }}' } } } },
} satisfies Prisma.PlayNoteWhereInput;

// The levels an author may give a note: any of them while they are on its play,
// their own side alone and not their opponents', and Private always (#2011). It
// holds of the note as it will be, so never put it in a write's `where`:
// `sharingChangeWhere` in `@bge/play` is for that, and says why.
const sharedAsItsAuthorMay = {
  OR: [{ sharing: 'Private' }, { ...sharedWithPeople, play: { is: actingUserOnPlay } }, sharedWithSideOfActingUser],
} satisfies Prisma.PlayNoteWhereInput;

// The columns of a note that decide who reads it, apart from its words, so that
// someone taken off a play goes on editing what they wrote and can't share it
// (#2011). `authorId`, `playId` and `platformGameId` are in no list: a note
// never changes hands or moves to another play.
const PLAY_NOTE_SHARING_FIELDS = ['sharing', 'sideId'] as const satisfies readonly Prisma.PlayNoteScalarFieldEnum[];

// The columns of a play's shared record, which the edit permissions are bound
// to, and the ones that decide who edits and sees it, which only whoever
// controls access changes (#2008). An update check names its field, so an
// editor can't unlock a play or widen its audience. `householdId`,
// `recordedById` and `currentSittingId` are in neither list: they decide whose
// rules a play follows, and no route changes them yet (#478). An editor who
// could set the current sitting to one at an event they host would edit the play
// at any level, a locked one included.
const PLAY_EDIT_FIELDS = [
  'platformGameId',
  'releaseId',
  'sessionNumber',
  'chapter',
  'milestone',
  'context',
  'status',
  'turns',
] as const satisfies readonly Prisma.PlayScalarFieldEnum[];

const PLAY_ACCESS_FIELDS = [
  'editing',
  'audienceLimited',
  'reach',
] as const satisfies readonly Prisma.PlayScalarFieldEnum[];

/**
 * The complete seeded permission catalog — the manifest of every permission
 * this code version expects to exist. Data, not behavior: the reconciler (#235) writes
 * it, the ability-factory specs import its real condition objects instead of
 * mirroring them (#155), and the validators (#234) and reconciler (#235) take
 * it as input.
 *
 * Every entry is written through `permission()`, which checks its
 * `conditions` paths and `fields` against the Prisma types of its own
 * `subject` as this file compiles (#234), and keeps `subject` and `slug`
 * literal so slugs stay a literal union (`PermissionSlug`) for downstream
 * consumers. The array's element type is what the builder returns, so an
 * entry written as a plain literal — and so never checked against its
 * subject — does not compile; a spread of a built entry with a member
 * overridden keeps that type and is a review matter (see
 * `DefinedPermission`). Consumers still read the array as
 * `readonly PermissionSeedDefinition[]`.
 */
export const PERMISSION_CATALOG = [
  // --- Global Admin/Owner ---
  permission({
    action: Action.manage,
    subject: 'all',
    slug: 'manage:all',
    riskLevel: RiskLevel.Critical,
    reason: 'Unrestricted access for Owner',
  }),
  permission({
    action: Action.read,
    subject: 'all',
    slug: 'read:public_content',
    riskLevel: RiskLevel.Low,
    reason: 'View public content',
  }),

  // --- Server staff administration ---
  //
  // Deliberately UNTEMPLATED, and the only permissions in the catalog that
  // are so on purpose for a reason other than the subject being install-wide.
  // A global role arrives through the `roles` pass, which supplies neither
  // `householdId` nor `eventId`, so a household-scoped condition would render
  // to a clause matching nothing and the grant would be inert — which is what
  // every staff grant here replaces (#244).
  //
  // Untemplated is not the same as unconditioned. Restore carries a STATIC
  // condition, one that references no variable and so renders the same in
  // every pass, because without it the grant would be an `update` on every
  // live household too (see its entry).
  //
  // A floor, not a mirror of what staff nominally held before: administer any
  // roster, soft-delete any household and restore it, and remove a game
  // session. Staff have no business casting votes or building game lists on an
  // attendee's behalf, so the event sub-resource grants that used to reach
  // Admin inertly are simply gone rather than reissued in this shape.
  //
  // Transferring ownership of a household is NOT here, and the omission is
  // deliberate. `transferOwnership` refuses any actor who is not an owning
  // member of the household in question — a membership count outside the
  // transaction, then an owner-set check inside it — and the operation it
  // performs is a swap that demotes the ACTOR, which has no meaning for a
  // non-member. `updateMemberRole` cannot stand in either: `HouseholdOwner` is
  // excluded from `ASSIGNABLE_HOUSEHOLD_ROLES` precisely so every owner
  // transition goes through that one flow (#158). So no route grants it, a
  // slug saying otherwise would be the decorative kind this issue deletes, and
  // giving staff a real remedy for an abandoned household is a service change
  // rather than a catalog one.
  //
  // Every one of these is a WRITE, and that is not an accident of the list.
  // `read:public_content` is a `read` on 'all', so both staff roles already
  // read every subject in the catalog; a `read:household:administer` beside it
  // would change nothing, and a grant that changes nothing is the decorative
  // kind this issue exists to remove. Whether staff reads should be that wide
  // is #364, #365 and #419's question — #419 settles that its routes grant
  // nothing new — and if that wildcard is ever narrowed, the read variants
  // belong here then and not before.
  //
  // Keep these staff-only or templated. An unconditioned permission held only
  // by global roles passes the fail-open guard, which flags scoped holders;
  // granting one to a household or event role without a template fails the
  // guard at once, and that is the intended tripwire.

  // `manage`, not `read`, and not by preference: the roster writes staff need
  // are scoped with `getCurrentResourceConditions(HouseholdMember, manage)`
  // (`household-member.service.ts`). A `read` grant answers that query with
  // `{ OR: [] }` — deny-all — so a read-only roster grant would pass the route
  // guard and then fail the write with a 404. CASL `manage` matches every
  // action, so this covers reading the roster too; seeding a separate
  // `read:household_member:administer` beside it would be the kind of
  // decorative grant this issue exists to remove.
  //
  // It is wider than "read any roster, change a member's role" strictly needs —
  // there is no scope coordinate to condition on, so the catalog cannot express
  // "manage, but only for a role change". Narrowing it means changing what the
  // service scopes by, which is a service change, not a catalog one.
  permission({
    action: Action.manage,
    subject: ResourceType.HouseholdMember,
    slug: 'manage:household_member:administer',
    riskLevel: RiskLevel.Critical,
    reason: 'Administer any household roster as server staff',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Household,
    slug: 'delete:household:administer',
    riskLevel: RiskLevel.Critical,
    reason: 'Soft-delete any household as server staff',
  }),
  // The undo of the grant above, and of an owner's delete once their own
  // recovery window has passed (#175). `restoreHousehold` scopes its write by
  // the actor's `update` rules on Household, and so does `updateHousehold`.
  // Unconditioned, this would therefore be an `update` on EVERY household,
  // live ones included: Admin could rename any household or change who may
  // see it, which this floor leaves out. The condition references no variable,
  // so it renders in the `roles` pass, and it can never match a row the live
  // filter on every edit path also matches. Declared in the unconditioned
  // staff-grant ledger all the same, because it reaches every deleted
  // household on the install.
  permission({
    action: Action.update,
    subject: ResourceType.Household,
    conditions: { deletedAt: { not: null } },
    slug: 'update:household:restore:administer',
    riskLevel: RiskLevel.Critical,
    reason: 'Restore any soft-deleted household as server staff',
  }),
  // The three floor entries with no route behind them YET, and the distinction
  // from the transfer-ownership slug above matters: nothing in the tree checks
  // `ResourceType.Play`, `ResourceType.PlayLogEntry` or `ResourceType.PlayNote`,
  // so these grants are unreachable rather than refused. The other play
  // permissions are unreachable for the same reason: the play routes (#478,
  // #2123) are unbuilt, not broken. Seeded now so the moderation half exists
  // when they land; if they are cut, these lines go with the rest of the family.
  permission({
    action: Action.delete,
    subject: ResourceType.Play,
    slug: 'delete:play:moderate',
    riskLevel: RiskLevel.Critical,
    reason: 'Delete any play as moderator',
  }),
  // Staff can delete a play and can't edit one, and removing an entry from a
  // play's log is an edit. So it is a permission of its own, for what a
  // moderator has to take down without taking the play down with it (#2010).
  // Whoever can edit the play removes entries under its edit permissions.
  permission({
    action: Action.delete,
    subject: ResourceType.PlayLogEntry,
    slug: 'delete:play_log_entry:moderate',
    riskLevel: RiskLevel.Critical,
    reason: "Remove an entry from any play's log as moderator",
  }),
  // Any shared note, a side's included, whoever can edit the play. It needs no
  // condition to stop at a private one: `AbilityFactory` denies those to
  // everyone but their author, after every grant (#2011).
  permission({
    action: Action.delete,
    subject: ResourceType.PlayNote,
    slug: 'delete:play_note:moderate',
    riskLevel: RiskLevel.Critical,
    reason: 'Delete any shared play note as moderator',
  }),

  // --- App Level / User ---
  //
  // A profile has a reach, split like the Game family: your own, whatever its
  // reach, a friend's that reaches their friends, a friend of a friend's that
  // reaches friends of friends (#496), one in your extended network that
  // reaches it (#497), and everyone's `Public` ones. The unconditioned read
  // these replace served every profile to every user, whatever its owner chose
  // (#495). User search composes this read, so a profile is found only where
  // it can be read. The reads of other users' profiles rate `Medium`, as
  // `read:user:searchable` does: they are other users' personal details, such
  // as accessibility needs, that their owners chose to show. They also leave
  // out a banned user's profile, as user search leaves them out; the user's
  // own read, staff and the Owner still reach it. What else a ban hides is #887
  // (#840).
  // TODO: consider the ability to block other users from viewing your profile, etc.
  permission({
    action: Action.read,
    subject: ResourceType.UserProfile,
    conditions: { userId: '{{ user.id }}' },
    slug: 'read:user:profile:own',
    riskLevel: RiskLevel.Low,
    reason: 'View your own profile',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.UserProfile,
    conditions: { reach: reachAdmittingFriends, user: { is: { AND: [unbannedUser, acceptedFriendOfActingUser] } } },
    slug: 'read:user:profile:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View a friend's profile that reaches their friends",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.UserProfile,
    conditions: {
      AND: [{ reach: 'FriendsOfFriends' }, { user: { is: { AND: [unbannedUser, friendOfFriendOfActingUser] } } }],
    },
    slug: 'read:user:profile:friends-of-friends',
    riskLevel: RiskLevel.Medium,
    reason: "View a friend of a friend's profile that reaches friends of friends",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.UserProfile,
    conditions: {
      AND: [{ reach: 'ExtendedNetwork' }, { user: { is: { AND: [unbannedUser, withinExtendedNetworkOfActingUser] } } }],
    },
    slug: 'read:user:profile:extended-network',
    riskLevel: RiskLevel.Medium,
    reason: 'View a profile in your extended network that reaches it',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.UserProfile,
    conditions: { reach: 'Public', user: { is: unbannedUser } },
    slug: 'read:user:profile:public',
    riskLevel: RiskLevel.Medium,
    reason: 'View public user profiles',
  }),
  // The ceiling user search composes against. `banned: false` matches the
  // search's own filter, and `profile` is an optional relation, so its clause
  // takes the operator form the in-memory matcher accepts. `fields` is the
  // columns search serves: no route checks `read User` yet, and without them a
  // later one that served `email` would serve it to every user on this grant.
  // `image`, the sign-in provider's picture, isn't among them: the avatar is
  // the profile's (#695).
  permission({
    action: Action.read,
    subject: ResourceType.User,
    conditions: { banned: false, profile: { is: { isSearchable: true } } },
    fields: ['id', 'username', 'firstName', 'lastName'],
    slug: 'read:user:searchable',
    riskLevel: RiskLevel.Medium,
    reason: 'Find other users who have made their profile searchable',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.UserProfile,
    conditions: { userId: '{{ user.id }}' },
    slug: 'update:user:profile:own',
    riskLevel: RiskLevel.Low,
    reason: 'Update own profile',
  }),

  // --- Home layouts ---
  // A user's own home layout: which home sections their home page shows, and
  // in what order. Each slug binds the row to `user.id`, as
  // `read:user:profile:own` does, so no grant reaches another user's layout.
  // Removing it is going back to the default home layout (#1830).
  permission({
    action: Action.read,
    subject: ResourceType.UserHomeLayout,
    conditions: { userId: '{{ user.id }}' },
    slug: 'read:home_layout:own',
    riskLevel: RiskLevel.Low,
    reason: 'See your own home layout',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.UserHomeLayout,
    conditions: { userId: '{{ user.id }}' },
    slug: 'update:home_layout:own',
    riskLevel: RiskLevel.Low,
    reason: 'Change your own home layout',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.UserHomeLayout,
    conditions: { userId: '{{ user.id }}' },
    slug: 'delete:home_layout:own',
    riskLevel: RiskLevel.Low,
    reason: 'Go back to the default home layout',
  }),

  // --- User settings ---
  // A user's own settings. They sit apart from `UserProfile`, which others may
  // read, and each slug binds the row to `user.id`, so neither slug reaches
  // another user's settings (#725).
  permission({
    action: Action.read,
    subject: ResourceType.UserPreferences,
    conditions: { userId: '{{ user.id }}' },
    slug: 'read:user_settings:own',
    riskLevel: RiskLevel.Low,
    reason: 'See your own settings',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.UserPreferences,
    conditions: { userId: '{{ user.id }}' },
    slug: 'update:user_settings:own',
    riskLevel: RiskLevel.Low,
    reason: 'Change your own settings',
  }),

  // --- Friendships ---
  // Self-management: the acting user is a participant (requester or addressee).
  permission({
    action: Action.create,
    subject: ResourceType.Friendship,
    conditions: { requesterId: '{{ user.id }}' },
    slug: 'create:friendship',
    riskLevel: RiskLevel.Low,
    reason: 'Send a friend request',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Friendship,
    conditions: { OR: [{ requesterId: '{{ user.id }}' }, { addresseeId: '{{ user.id }}' }] },
    slug: 'read:friendships:own',
    riskLevel: RiskLevel.Low,
    reason: 'View your own friendships and requests',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Friendship,
    conditions: { OR: [{ requesterId: '{{ user.id }}' }, { addresseeId: '{{ user.id }}' }] },
    slug: 'update:friendship:own',
    riskLevel: RiskLevel.Low,
    reason: 'Respond to, withdraw, or block a friendship you are part of',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Friendship,
    conditions: { OR: [{ requesterId: '{{ user.id }}' }, { addresseeId: '{{ user.id }}' }] },
    slug: 'delete:friendship:own',
    riskLevel: RiskLevel.Low,
    reason: 'Remove a friendship you are part of',
  }),
  // --- Upstream accounts ---
  // A user manages only their own upstream accounts (#935); staff read them
  // through `read:public_content`, their read on every type.
  permission({
    action: Action.create,
    subject: ResourceType.UpstreamAccount,
    conditions: { userId: '{{ user.id }}' },
    slug: 'create:upstream_account:own',
    riskLevel: RiskLevel.Low,
    reason: 'Link your own upstream account',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.UpstreamAccount,
    conditions: { userId: '{{ user.id }}' },
    slug: 'read:upstream_account:own',
    riskLevel: RiskLevel.Low,
    reason: 'View your own upstream accounts',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.UpstreamAccount,
    conditions: { userId: '{{ user.id }}' },
    slug: 'delete:upstream_account:own',
    riskLevel: RiskLevel.Low,
    reason: 'Unlink your own upstream account',
  }),
  // Friends reach: read what a friend's reach admits their friends to. The
  // ladder reads upwards, so `Public` admits a friend as `Friends` does (#495).
  permission({
    action: Action.read,
    subject: ResourceType.Event,
    conditions: { reach: reachAdmittingFriends, createdBy: { is: acceptedFriendOfActingUser } },
    slug: 'read:event:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View a friend's events that reach their friends",
  }),
  // Friends-of-friends reach: read what reaches a friend of a friend, unless a
  // block stands between them and the owner (#496). Each of these adds to its
  // friends rule, which keeps serving direct friends, and leaves `Public` to
  // the public rule. Shaped as `friendOfFriendOfActingUser` explains.
  permission({
    action: Action.read,
    subject: ResourceType.Event,
    conditions: { AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: friendOfFriendOfActingUser } }] },
    slug: 'read:event:friends-of-friends',
    riskLevel: RiskLevel.Medium,
    reason: "View a friend of a friend's events that reach friends of friends",
  }),
  // Extended network reach: read what reaches someone up to three friendship
  // steps from the owner, unless a block stands between them (#497). Each of
  // these adds to its friends-of-friends permission and leaves `Public` to the
  // public permission. Shaped as `withinExtendedNetworkOfActingUser` explains.
  permission({
    action: Action.read,
    subject: ResourceType.Event,
    conditions: { AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: withinExtendedNetworkOfActingUser } }] },
    slug: 'read:event:extended-network',
    riskLevel: RiskLevel.Medium,
    reason: 'View an event in your extended network that reaches it',
  }),
  // Public reach: every signed-in user on the server reads a `Public` event,
  // its dates and its policy, capacity included. No attendee read comes with
  // it, as none comes with the friends rules, so who attends stays with the
  // attendees and the event's household. `User` holds these and an anonymous
  // user doesn't: anyone can open an anonymous session (#489), so a grant there
  // would be signed-out access, which is a server setting of its own (#813).
  permission({
    action: Action.read,
    subject: ResourceType.Event,
    conditions: { reach: 'Public' },
    slug: 'read:event:public',
    riskLevel: RiskLevel.Medium,
    reason: 'View public events',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Household,
    conditions: { reach: reachAdmittingFriends, members: { some: { user: { is: acceptedFriendOfActingUser } } } },
    slug: 'read:households:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View a friend's households that reach their friends",
  }),

  // --- Games ---
  //
  // Split like the GameCollection family: the bare slug is the creator's own
  // rows, `:friends` is a friend's games that reach their friends,
  // `:friends-of-friends` and `:extended-network` are the wider rungs' (#496,
  // #497), and `:public` is everyone else's view. A game carries a reach its creator
  // chooses, and `User` is held by every signed-in actor, so an unconditioned
  // read here would hand every private game to everyone (#472). `:shared` is
  // the games their owners shared with the acting user, on top of each game's
  // reach (#810).
  // `:public` is static — no render variable — so a plugin can hold it; the
  // rest bind `user.id`, which is outside a plugin's render context.
  // Staff read everything through `read:public_content`.
  permission({
    action: Action.read,
    subject: ResourceType.Game,
    conditions: { deletedAt: null, createdById: '{{ user.id }}' },
    slug: 'read:game',
    riskLevel: RiskLevel.Low,
    reason: 'View the games you created',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Game,
    conditions: { deletedAt: null, reach: 'Public' },
    slug: 'read:game:public',
    riskLevel: RiskLevel.Low,
    reason: 'View public games',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Game,
    conditions: { deletedAt: null, reach: reachAdmittingFriends, createdBy: { is: acceptedFriendOfActingUser } },
    slug: 'read:game:friends',
    riskLevel: RiskLevel.Low,
    reason: "View a friend's games that reach their friends",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Game,
    conditions: {
      deletedAt: null,
      AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: friendOfFriendOfActingUser } }],
    },
    slug: 'read:game:friends-of-friends',
    riskLevel: RiskLevel.Low,
    reason: "View a friend of a friend's games that reach friends of friends",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Game,
    conditions: {
      deletedAt: null,
      AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: withinExtendedNetworkOfActingUser } }],
    },
    slug: 'read:game:extended-network',
    riskLevel: RiskLevel.Low,
    reason: 'View a game in your extended network that reaches it',
  }),
  // A share waiting for approval grants nothing, and a block between the
  // game's owner and a named recipient vetoes the user share (#810). Shaped
  // as `gameSharedWithActingUser` explains.
  permission({
    action: Action.read,
    subject: ResourceType.Game,
    conditions: { deletedAt: null, ...gameSharedWithActingUser },
    slug: 'read:game:shared',
    riskLevel: RiskLevel.Low,
    reason: 'View the games shared with you or with a household you belong to',
  }),
  // Import jobs only (#479), of games and of products (#1576). An import job
  // describes public content, so every user may watch every import, as the
  // import status route and the import webhooks already let them. Other job
  // types are unreadable until the catalog says otherwise, so a type whose
  // payload is private cannot reach a reader by being added to the enum.
  permission({
    action: Action.read,
    subject: ResourceType.Job,
    conditions: { type: { in: ['GameImport', 'ProductImport'] } },
    slug: 'read:job',
    riskLevel: RiskLevel.Medium,
    reason: 'View import job status',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.Game,
    slug: 'create:game',
    riskLevel: RiskLevel.Low,
    reason: 'Create games',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Game,
    slug: 'update:game',
    riskLevel: RiskLevel.High,
    reason: 'Update games',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Game,
    slug: 'delete:game',
    riskLevel: RiskLevel.High,
    reason: 'Delete games',
  }),

  permission({
    action: Action.update,
    subject: ResourceType.Game,
    slug: 'update:game:own',
    riskLevel: RiskLevel.Low,
    reason: 'Update own games',
    conditions: { createdById: '{{ user.id }}' },
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Game,
    slug: 'delete:game:own',
    riskLevel: RiskLevel.Low,
    reason: 'Delete own games',
    conditions: { createdById: '{{ user.id }}' },
  }),

  // --- Game Shares ---
  //
  // A game's owner shows it to one named user or one household, on top of its
  // reach (#810). A share is in effect once `approvedAt` is set, and only then
  // does `read:game:shared` admit anyone through it. Every create names the
  // game as a live one the acting user created.
  //
  // The grants `User` holds rate `Low`: each acts on the actor's own game, or
  // a share they made, toward someone they chose. The household ones rate
  // `Medium`: a household share shows the game to the whole roster, and the
  // household owner's and admin's grants act on shares other members made.
  //
  // A share to a named user. It names no household, so no household's member
  // share policy has a say in it.
  permission({
    action: Action.create,
    subject: ResourceType.GameShare,
    conditions: { householdId: null, game: { is: liveGameOfActingUser } },
    slug: 'create:game_share',
    riskLevel: RiskLevel.Low,
    reason: 'Share a game you created with another user',
  }),
  // A game's owner lists its shares, to users and households alike, waiting
  // ones included.
  permission({
    action: Action.read,
    subject: ResourceType.GameShare,
    conditions: { game: { is: { createdById: '{{ user.id }}' } } },
    slug: 'read:game_share:own',
    riskLevel: RiskLevel.Low,
    reason: 'View the shares of the games you created',
  }),
  // The sharer removes a share they made, to a user or to a household.
  permission({
    action: Action.delete,
    subject: ResourceType.GameShare,
    conditions: { sharedById: '{{ user.id }}' },
    slug: 'delete:game_share',
    riskLevel: RiskLevel.Low,
    reason: 'Remove a share you made',
  }),
  // A household owner or admin shares a game they created into the household
  // directly, whatever its member share policy, as they always invite
  // directly. The instance must carry the household's members with their
  // roles, or the role clause denies it.
  permission({
    action: Action.create,
    subject: ResourceType.GameShare,
    conditions: {
      householdId: '{{ householdId }}',
      game: { is: liveGameOfActingUser },
      household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
    },
    slug: 'create:game_share:household',
    riskLevel: RiskLevel.Medium,
    reason: 'Share a game you created with your household',
  }),
  // A member shares under the household's own policy, as two permissions the
  // service asks about in turn, as a member's invite does (#166): first
  // whether the share may take effect at once, then whether it may wait for
  // approval. Whichever passes decides `approvedAt`; the client never says.
  // Under `Off` neither does. The instance carries the household's settings
  // beside its roster.
  //
  // Which household role shares how, under each policy, is the table in
  // `libs/api/household/README.md`.
  permission({
    action: Action.create,
    subject: ResourceType.GameShare,
    conditions: memberShareUnder('Direct'),
    slug: 'create:game_share:household:member-direct',
    riskLevel: RiskLevel.Medium,
    reason: 'Share a game you created with your household, when its members may share directly',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.GameShare,
    conditions: { ...memberShareUnder('NeedsApproval'), approvedAt: null },
    slug: 'create:game_share:household:member-approval',
    riskLevel: RiskLevel.Medium,
    reason: "Share a game you created with your household for an owner's or admin's approval",
  }),
  // A household's shares, waiting and in effect, are its owners' and admins'
  // to list, as its invites are. A member lists the shares of the games they
  // created through `read:game_share:own`.
  permission({
    action: Action.read,
    subject: ResourceType.GameShare,
    conditions: {
      householdId: '{{ householdId }}',
      household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
    },
    slug: 'read:game_share:household',
    riskLevel: RiskLevel.Medium,
    reason: "View a household's game shares",
  }),
  // Approving puts a member's waiting share in effect. The audience is the
  // list's. A type-only check passes any household's owner or admin, so the
  // route asks about a share of THIS household. Bound to `approvedAt`, the
  // column only an approval writes, as `update:household_invite:approve` is
  // bound to its own, and the approve route asks about that column.
  permission({
    action: Action.update,
    subject: ResourceType.GameShare,
    fields: ['approvedAt'],
    conditions: {
      householdId: '{{ householdId }}',
      household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
    },
    slug: 'update:game_share:approve',
    riskLevel: RiskLevel.Medium,
    reason: "Approve a member's game share to the household",
  }),
  // A household owner or admin removes a share from the household, whoever
  // made it, waiting or in effect.
  permission({
    action: Action.delete,
    subject: ResourceType.GameShare,
    conditions: {
      householdId: '{{ householdId }}',
      household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
    },
    slug: 'delete:game_share:household',
    riskLevel: RiskLevel.Medium,
    reason: 'Remove a game share from the household',
  }),

  // --- Products ---
  //
  // Game's ladder, without `:shared`: products have no shares yet (#1571,
  // #2038). A version carries its parent's reach and creator, so these rules
  // need no version clause. Staff read everything through
  // `read:public_content`, and that read tests no `deletedAt`, so a route that
  // reads a product by id tests it itself.
  permission({
    action: Action.read,
    subject: ResourceType.Product,
    conditions: { deletedAt: null, createdById: '{{ user.id }}' },
    slug: 'read:product',
    riskLevel: RiskLevel.Low,
    reason: 'View the products you created',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Product,
    conditions: { deletedAt: null, reach: 'Public' },
    slug: 'read:product:public',
    riskLevel: RiskLevel.Low,
    reason: 'View public products',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Product,
    conditions: { deletedAt: null, reach: reachAdmittingFriends, createdBy: { is: acceptedFriendOfActingUser } },
    slug: 'read:product:friends',
    riskLevel: RiskLevel.Low,
    reason: "View a friend's products that reach their friends",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Product,
    conditions: {
      deletedAt: null,
      AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: friendOfFriendOfActingUser } }],
    },
    slug: 'read:product:friends-of-friends',
    riskLevel: RiskLevel.Low,
    reason: "View a friend of a friend's products that reach friends of friends",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Product,
    conditions: {
      deletedAt: null,
      AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: withinExtendedNetworkOfActingUser } }],
    },
    slug: 'read:product:extended-network',
    riskLevel: RiskLevel.Low,
    reason: 'View a product in your extended network that reaches it',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.Product,
    slug: 'create:product',
    riskLevel: RiskLevel.Low,
    reason: 'Create products',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Product,
    slug: 'update:product',
    riskLevel: RiskLevel.High,
    reason: 'Update products',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Product,
    slug: 'delete:product',
    riskLevel: RiskLevel.High,
    reason: 'Delete products',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Product,
    conditions: { deletedAt: null, createdById: '{{ user.id }}' },
    slug: 'update:product:own',
    riskLevel: RiskLevel.Low,
    reason: 'Update own products',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Product,
    conditions: { deletedAt: null, createdById: '{{ user.id }}' },
    slug: 'delete:product:own',
    riskLevel: RiskLevel.Low,
    reason: 'Delete own products',
  }),

  // --- PlatformGame ---
  permission({
    action: Action.read,
    subject: ResourceType.PlatformGame,
    slug: 'read:platform_game',
    riskLevel: RiskLevel.Low,
    reason: 'View platform-specific game entries',
  }),
  // The anonymous user's copy, through the game's reach: `AnonymousUser` may
  // hold no unconditioned grant, and a platform game has no reach of its own
  // (#1076).
  permission({
    action: Action.read,
    subject: ResourceType.PlatformGame,
    conditions: { game: { is: { deletedAt: null, reach: 'Public' } } },
    slug: 'read:platform_game:public',
    riskLevel: RiskLevel.Low,
    reason: 'View the platform games of public games',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.PlatformGame,
    slug: 'create:platform_game',
    riskLevel: RiskLevel.Medium,
    reason: 'Create a platform-specific game entry (import pipelines)',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.PlatformGame,
    slug: 'update:platform_game',
    riskLevel: RiskLevel.Medium,
    reason: 'Update platform-specific game capabilities or overrides',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.PlatformGame,
    slug: 'delete:platform_game',
    riskLevel: RiskLevel.Medium,
    reason: 'Remove a platform-specific game entry',
  }),

  // --- Platform ---
  permission({
    action: Action.read,
    subject: ResourceType.Platform,
    slug: 'read:platform',
    riskLevel: RiskLevel.Low,
    reason: 'View platforms',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.Platform,
    slug: 'create:platform',
    riskLevel: RiskLevel.Medium,
    reason: 'Create platforms',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Platform,
    slug: 'update:platform',
    riskLevel: RiskLevel.Medium,
    reason: 'Update platforms',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Platform,
    slug: 'delete:platform',
    riskLevel: RiskLevel.Medium,
    reason: 'Delete platforms',
  }),

  // --- Store ---
  // Unconditioned because a store is server-wide reference data, with no
  // household or event to bind to. No read slug: the store list is open to
  // anyone, signed in or not. No delete slug: a store is retired, never
  // deleted, so a copy that names one keeps it (#933).
  permission({
    action: Action.create,
    subject: ResourceType.Store,
    slug: 'create:store',
    riskLevel: RiskLevel.Medium,
    reason: 'Add stores',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Store,
    slug: 'update:store',
    riskLevel: RiskLevel.Medium,
    reason: 'Rename, retire and bring back stores',
  }),

  // ─── EventOccurrence ────────────────────────────────
  //
  // Event sub-resource grants bind to the coordinate the pass rendering them
  // supplies. An event role renders with `{{ eventId }}`, so an event-bound
  // grant names the row's event: the scalar `eventId` where the subject
  // carries one, a relation traversal where it does not. Left unconditioned,
  // these grants reached every row in the install for anyone holding any
  // event or household role (#432).
  //
  // A household role renders with `{{ householdId }}` and never `{{ eventId }}`,
  // so it holds a `:household` variant of each operation instead, bound
  // through the event's household; an event with no household is out of every
  // household role's reach (#436). The event-bound original stays with the
  // event roles.
  //
  // These grants write relation traversals in Prisma's operator form (`is`,
  // `some`), not the `{ relation: { field } }` shorthand. Prisma accepts both in a
  // query, but the in-memory matcher behind `ability.can(action, subject(...))`
  // accepts only the operator form and throws on the shorthand — and the
  // create paths run exactly that check. A create has no row for a query
  // filter to bind, and `@CheckPolicies` judges a create by type alone, so
  // the service checks a subject built from the request and its parent row
  // before writing.
  permission({
    action: Action.read,
    subject: ResourceType.EventOccurrence,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'read:event_occurrence',
    riskLevel: RiskLevel.Medium,
    reason: 'View event occurrences',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventOccurrence,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'read:event_occurrence:household',
    riskLevel: RiskLevel.Medium,
    reason: "View the occurrences of your household's events",
  }),
  // A friend who reads the event reads its dates too. Without them the event
  // has no date. Bound to the event as `read:event:friends` binds it, in the
  // operator form the matcher needs, and rated as it is.
  permission({
    action: Action.read,
    subject: ResourceType.EventOccurrence,
    conditions: { event: { is: { reach: reachAdmittingFriends, createdBy: { is: acceptedFriendOfActingUser } } } },
    slug: 'read:event_occurrence:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View the occurrences of a friend's events that reach their friends",
  }),
  // Bound and rated as `read:event:friends-of-friends` is.
  permission({
    action: Action.read,
    subject: ResourceType.EventOccurrence,
    conditions: {
      event: { is: { AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: friendOfFriendOfActingUser } }] } },
    },
    slug: 'read:event_occurrence:friends-of-friends',
    riskLevel: RiskLevel.Medium,
    reason: "View the occurrences of a friend of a friend's events that reach friends of friends",
  }),
  // Bound and rated as `read:event:extended-network` is.
  permission({
    action: Action.read,
    subject: ResourceType.EventOccurrence,
    conditions: {
      event: { is: { AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: withinExtendedNetworkOfActingUser } }] } },
    },
    slug: 'read:event_occurrence:extended-network',
    riskLevel: RiskLevel.Medium,
    reason: 'View the occurrences of an event in your extended network that reaches it',
  }),
  // Bound and rated as `read:event:public` is.
  permission({
    action: Action.read,
    subject: ResourceType.EventOccurrence,
    conditions: { event: { is: { reach: 'Public' } } },
    slug: 'read:event_occurrence:public',
    riskLevel: RiskLevel.Medium,
    reason: 'View the occurrences of public events',
  }),
  // Bound and rated as `read:event:invitee` is. Without it an invitee reads
  // an event with no dates (#742).
  permission({
    action: Action.read,
    subject: ResourceType.EventOccurrence,
    conditions: { event: { is: openInviteToActingUser } },
    slug: 'read:event_occurrence:invitee',
    riskLevel: RiskLevel.Low,
    reason: 'View the occurrences of an event you are invited to',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.EventOccurrence,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'create:event_occurrence',
    riskLevel: RiskLevel.Medium,
    reason: 'Add occurrences to an event',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.EventOccurrence,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'create:event_occurrence:household',
    riskLevel: RiskLevel.Medium,
    reason: "Add occurrences to your household's events",
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventOccurrence,
    fields: OCCURRENCE_EDIT_FIELDS,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_occurrence',
    riskLevel: RiskLevel.Medium,
    reason: 'Update occurrence details (label, date, location)',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventOccurrence,
    fields: OCCURRENCE_EDIT_FIELDS,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'update:event_occurrence:household',
    riskLevel: RiskLevel.Medium,
    reason: "Update occurrence details on your household's events",
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.EventOccurrence,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'delete:event_occurrence',
    riskLevel: RiskLevel.Medium,
    reason: 'Remove an occurrence from an event',
  }),
  // No household variant removes an occurrence. A household's owners and
  // admins cancel one; removing it is for the event's own roles, and an owner
  // or admin who doesn't host asks its host instead (#168, #681).

  // #979. Each status change writes its own timestamp column, and each route's
  // check names that column, since `status` is in all three lists and can't
  // tell them apart. The edit permissions' `fields` leave these columns out, so
  // an event organizer edits a date but can't confirm, decline or cancel it, and
  // an event moderator, who holds only the cancel, cancels but can't confirm or
  // decline. Which status each change may start from is the service's to
  // decide, not a condition's.
  permission({
    action: Action.update,
    subject: ResourceType.EventOccurrence,
    fields: ['status', 'confirmedAt'],
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_occurrence:confirm',
    riskLevel: RiskLevel.Medium,
    reason: 'Confirm a proposed occurrence (Proposed → Confirmed)',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventOccurrence,
    fields: ['status', 'confirmedAt'],
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'update:event_occurrence:confirm:household',
    riskLevel: RiskLevel.Medium,
    reason: "Confirm a proposed occurrence on your household's events",
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventOccurrence,
    fields: ['status', 'declinedAt'],
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_occurrence:decline',
    riskLevel: RiskLevel.Medium,
    reason: 'Decline a proposed occurrence (Proposed → Declined)',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventOccurrence,
    fields: ['status', 'declinedAt'],
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'update:event_occurrence:decline:household',
    riskLevel: RiskLevel.Medium,
    reason: "Decline a proposed occurrence on your household's events",
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventOccurrence,
    fields: ['status', 'cancelledAt', 'cancelledById', 'cancelReason'],
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_occurrence:cancel',
    riskLevel: RiskLevel.Medium,
    reason: 'Cancel a confirmed occurrence (Confirmed → Cancelled)',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventOccurrence,
    fields: ['status', 'cancelledAt', 'cancelledById', 'cancelReason'],
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'update:event_occurrence:cancel:household',
    riskLevel: RiskLevel.Medium,
    reason: "Cancel a confirmed occurrence on your household's events",
  }),
  // #1747. Opening, ending and reopening a date run the night, so one
  // permission covers all three, and the hosts hold it: the host, co-hosts and
  // organizers. Event moderators keep to the chat, so they don't, though they
  // edit and cancel dates. It is bound to the columns the three write, which
  // no edit or status permission lists, and `status` isn't among them, so
  // neither kind passes the routes' checks. There is no household variant: a
  // household's owners and admins gain nothing on the night (#1746 §6.1).
  permission({
    action: Action.update,
    subject: ResourceType.EventOccurrence,
    fields: ['openedAt', 'openedById', 'endedAt', 'endedById', 'reopenedAt', 'reopenedById'],
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_occurrence:open',
    riskLevel: RiskLevel.Medium,
    reason: 'Open, end and reopen a date of an event',
  }),

  // ─── EventCheckIn ───────────────────────────────────
  //
  // A check-in to a date (#1748). Every attending role checks itself in, on
  // its own attendee row in the event the role was rendered for, as a vote
  // is held: bound to the user alone, a role held in one event checked its
  // holder in to a date of any other event they attend (#432, #458). It binds
  // the date to that event too, so the rule itself refuses an attendee row of
  // one event checking in to another event's date. The hosts (host, co-hosts
  // and organizers) check in anyone on the list and undo any check-in. When a
  // check-in is allowed (the date's state, the attendee's RSVP) is the
  // check-in path's, within these grants.
  //
  // Check-ins are read as widely as the attendee list and no wider (#1746):
  // the event read goes to every role that reads the attendees through
  // `read:event_attendee` or `manage:event_attendee`, and the household read
  // to every role that reads them through either `:household` variant, so a
  // household owner and admin, who manage the attendees, read check-ins too.
  // The type isn't attendance-only, since household members read it.
  permission({
    action: Action.create,
    subject: ResourceType.EventCheckIn,
    conditions: {
      attendee: { is: actingUserAttendeeInEvent },
      occurrence: { is: { eventId: '{{ eventId }}' } },
    },
    slug: 'create:event_check_in:self',
    riskLevel: RiskLevel.Low,
    reason: 'Check yourself in to a date of an event you attend',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.EventCheckIn,
    conditions: { occurrence: { is: { eventId: '{{ eventId }}' } } },
    slug: 'create:event_check_in',
    riskLevel: RiskLevel.Medium,
    reason: 'Check in anyone on the attendee list to a date of an event',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.EventCheckIn,
    conditions: { occurrence: { is: { eventId: '{{ eventId }}' } } },
    slug: 'delete:event_check_in',
    riskLevel: RiskLevel.Medium,
    reason: 'Undo a check-in to a date of an event',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventCheckIn,
    conditions: { occurrence: { is: { eventId: '{{ eventId }}' } } },
    slug: 'read:event_check_in',
    riskLevel: RiskLevel.Medium,
    reason: 'View who was checked in to the dates of an event',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventCheckIn,
    conditions: { occurrence: { is: { event: { is: { householdId: '{{ householdId }}' } } } } },
    slug: 'read:event_check_in:household',
    riskLevel: RiskLevel.Medium,
    reason: "View who was checked in to the dates of your household's events",
  }),

  // ─── EventAvailabilityVote ──────────────────────────
  permission({
    action: Action.read,
    subject: ResourceType.EventAvailabilityVote,
    conditions: { occurrence: { is: { eventId: '{{ eventId }}' } } },
    slug: 'read:event_availability_vote',
    riskLevel: RiskLevel.Medium,
    reason: 'View availability votes and summary',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventAvailabilityVote,
    conditions: { occurrence: { is: { event: { is: { householdId: '{{ householdId }}' } } } } },
    slug: 'read:event_availability_vote:household',
    riskLevel: RiskLevel.Medium,
    reason: "View availability votes on your household's events",
  }),
  // Both vote grants are held on the voter's own attendee row in this event,
  // and each is checked against the vote about to be written. Bound to the
  // voter alone, the grant from an event where the actor votes passed their
  // vote in one where their role casts none.
  permission({
    action: Action.create,
    subject: ResourceType.EventAvailabilityVote,
    conditions: { attendee: { is: actingUserAttendeeInEvent } },
    slug: 'create:event_availability_vote',
    riskLevel: RiskLevel.Low,
    reason: 'Submit or update your availability vote on a proposed occurrence',
  }),

  // ─── EventAttendee ──────────────────────────────────
  permission({
    action: Action.read,
    subject: ResourceType.EventAttendee,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'read:event_attendee',
    riskLevel: RiskLevel.Medium,
    reason: 'View event attendees',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventAttendee,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'read:event_attendee:household',
    riskLevel: RiskLevel.Medium,
    reason: "View the attendees of your household's events",
  }),
  // Held on the actor's own attendee row in this event, as the votes are.
  // Bound to the user alone, the grant from one event where the actor RSVPs
  // passed their RSVP in any other, whatever their role there.
  permission({
    action: Action.update,
    subject: ResourceType.EventAttendee,
    fields: ['status', 'notes'],
    conditions: actingUserAttendeeInEvent,
    slug: 'update:event_attendee:status:self',
    riskLevel: RiskLevel.Low,
    reason: 'Update own RSVP status',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventAttendee,
    fields: ['status', 'notes'],
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_attendee:status',
    riskLevel: RiskLevel.Medium,
    reason: 'Update any attendee status within an event (host-managed)',
  }),

  // ─── EventGameNomination ────────────────────────────
  permission({
    action: Action.read,
    subject: ResourceType.EventGameNomination,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'read:event_game_nomination',
    riskLevel: RiskLevel.Medium,
    reason: 'View game nominations',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventGameNomination,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'read:event_game_nomination:household',
    riskLevel: RiskLevel.Medium,
    reason: "View game nominations on your household's events",
  }),
  permission({
    action: Action.create,
    subject: ResourceType.EventGameNomination,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'create:event_game_nomination',
    riskLevel: RiskLevel.Low,
    reason: 'Nominate a game for the event',
  }),
  // The nominator is the actor's own attendee row in this event, for the
  // reason `update:event_attendee:status:self` gives.
  permission({
    action: Action.update,
    subject: ResourceType.EventGameNomination,
    conditions: { nominatedBy: { is: actingUserAttendeeInEvent } },
    slug: 'update:event_game_nomination:withdraw',
    riskLevel: RiskLevel.Low,
    reason: 'Withdraw your own nomination',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventGameNomination,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_game_nomination:resolve',
    riskLevel: RiskLevel.Medium,
    reason: 'Resolve a nomination (tally votes)',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventGameNomination,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'update:event_game_nomination:resolve:household',
    riskLevel: RiskLevel.Medium,
    reason: "Resolve a nomination on your household's events",
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventGameNomination,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_game_nomination:approve',
    riskLevel: RiskLevel.Medium,
    reason: 'Approve a nomination (HostApproval mode)',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventGameNomination,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_game_nomination:reject',
    riskLevel: RiskLevel.Medium,
    reason: 'Reject a nomination (HostApproval mode)',
  }),

  // ─── EventGameVote ──────────────────────────────────
  permission({
    action: Action.read,
    subject: ResourceType.EventGameVote,
    conditions: { nomination: { is: { eventId: '{{ eventId }}' } } },
    slug: 'read:event_game_vote',
    riskLevel: RiskLevel.Medium,
    reason: 'View game nomination votes',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventGameVote,
    conditions: { nomination: { is: { event: { is: { householdId: '{{ householdId }}' } } } } },
    slug: 'read:event_game_vote:household',
    riskLevel: RiskLevel.Medium,
    reason: "View game nomination votes on your household's events",
  }),
  permission({
    action: Action.create,
    subject: ResourceType.EventGameVote,
    conditions: { attendee: { is: actingUserAttendeeInEvent } },
    slug: 'create:event_game_vote',
    riskLevel: RiskLevel.Low,
    reason: 'Cast or update your vote on a nomination',
  }),

  // ─── EventGame ──────────────────────────────────────
  // Both parents are named in every grant; `eventGameInEvent` and
  // `eventGameInHousehold` at the top of the file say why.
  permission({
    action: Action.read,
    subject: ResourceType.EventGame,
    conditions: eventGameInEvent,
    slug: 'read:event_game',
    riskLevel: RiskLevel.Low,
    reason: 'View the event game lineup',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventGame,
    conditions: eventGameInHousehold,
    slug: 'read:event_game:household',
    riskLevel: RiskLevel.Low,
    reason: "View the game lineup of your household's events",
  }),
  permission({
    action: Action.create,
    subject: ResourceType.EventGame,
    conditions: eventGameInEvent,
    slug: 'create:event_game',
    riskLevel: RiskLevel.Medium,
    reason: 'Directly add a game to the event lineup',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.EventGame,
    conditions: eventGameInHousehold,
    slug: 'create:event_game:household',
    riskLevel: RiskLevel.Medium,
    reason: "Directly add a game to the lineup of your household's events",
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.EventGame,
    conditions: eventGameInEvent,
    slug: 'delete:event_game',
    riskLevel: RiskLevel.Medium,
    reason: 'Remove a game from the event lineup',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.EventGame,
    conditions: eventGameInHousehold,
    slug: 'delete:event_game:household',
    riskLevel: RiskLevel.Medium,
    reason: "Remove a game from the lineup of your household's events",
  }),

  // ─── EventAttendeeGameList ──────────────────────────
  permission({
    action: Action.read,
    subject: ResourceType.EventAttendeeGameList,
    conditions: { attendee: { is: { eventId: '{{ eventId }}' } } },
    slug: 'read:attendee_game_list',
    riskLevel: RiskLevel.Medium,
    reason: "View an attendee's available game list",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventAttendeeGameList,
    conditions: { attendee: { is: { event: { is: { householdId: '{{ householdId }}' } } } } },
    slug: 'read:attendee_game_list:household',
    riskLevel: RiskLevel.Medium,
    reason: "View the available game lists of your household's events",
  }),
  // The own-list pair is held on the actor's own attendee row in this event,
  // in operator form: the game-list create path checks
  // `create:attendee_game_list` against an instance (a participant may add to
  // their own list, a manager to any list in the event), and the matcher
  // throws on the shorthand this pair used to carry. The delete mirrors the
  // create so the pair reads alike.
  permission({
    action: Action.create,
    subject: ResourceType.EventAttendeeGameList,
    conditions: { attendee: { is: actingUserAttendeeInEvent } },
    slug: 'create:attendee_game_list',
    riskLevel: RiskLevel.Low,
    reason: 'Add a game to your own available game list',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.EventAttendeeGameList,
    conditions: { attendee: { is: actingUserAttendeeInEvent } },
    slug: 'delete:attendee_game_list',
    riskLevel: RiskLevel.Low,
    reason: 'Remove a game from your own available game list',
  }),
  permission({
    action: Action.manage,
    subject: ResourceType.EventAttendeeGameList,
    conditions: { attendee: { is: { eventId: '{{ eventId }}' } } },
    slug: 'manage:attendee_game_list',
    riskLevel: RiskLevel.Medium,
    reason: "Manage any attendee's available game list",
  }),
  permission({
    action: Action.manage,
    subject: ResourceType.EventAttendeeGameList,
    conditions: { attendee: { is: { event: { is: { householdId: '{{ householdId }}' } } } } },
    slug: 'manage:attendee_game_list:household',
    riskLevel: RiskLevel.Medium,
    reason: "Manage any attendee's available game list on your household's events",
  }),

  // ─── EventPolicy ────────────────────────────────────
  permission({
    action: Action.read,
    subject: ResourceType.EventPolicy,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'read:event_policy',
    riskLevel: RiskLevel.Low,
    reason: 'View event policy configuration',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.EventPolicy,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'read:event_policy:household',
    riskLevel: RiskLevel.Low,
    reason: "View the policy configuration of your household's events",
  }),
  // The event's own rules, for a friend who reads the event. Bound and rated
  // as `read:event:friends` is.
  permission({
    action: Action.read,
    subject: ResourceType.EventPolicy,
    conditions: { event: { is: { reach: reachAdmittingFriends, createdBy: { is: acceptedFriendOfActingUser } } } },
    slug: 'read:event_policy:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View the policy configuration of a friend's events that reach their friends",
  }),
  // Bound and rated as `read:event:friends-of-friends` is.
  permission({
    action: Action.read,
    subject: ResourceType.EventPolicy,
    conditions: {
      event: { is: { AND: [{ reach: 'FriendsOfFriends' }, { createdBy: { is: friendOfFriendOfActingUser } }] } },
    },
    slug: 'read:event_policy:friends-of-friends',
    riskLevel: RiskLevel.Medium,
    reason: "View the policy configuration of a friend of a friend's events that reach friends of friends",
  }),
  // Bound and rated as `read:event:extended-network` is.
  permission({
    action: Action.read,
    subject: ResourceType.EventPolicy,
    conditions: {
      event: { is: { AND: [{ reach: 'ExtendedNetwork' }, { createdBy: { is: withinExtendedNetworkOfActingUser } }] } },
    },
    slug: 'read:event_policy:extended-network',
    riskLevel: RiskLevel.Medium,
    reason: 'View the policy configuration of an event in your extended network that reaches it',
  }),
  // Bound and rated as `read:event:public` is.
  permission({
    action: Action.read,
    subject: ResourceType.EventPolicy,
    conditions: { event: { is: { reach: 'Public' } } },
    slug: 'read:event_policy:public',
    riskLevel: RiskLevel.Medium,
    reason: 'View the policy configuration of public events',
  }),
  // Bound and rated as `read:event:invitee` is (#742).
  permission({
    action: Action.read,
    subject: ResourceType.EventPolicy,
    conditions: { event: { is: openInviteToActingUser } },
    slug: 'read:event_policy:invitee',
    riskLevel: RiskLevel.Low,
    reason: 'View the policy configuration of an event you are invited to',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventPolicy,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_policy',
    riskLevel: RiskLevel.Medium,
    reason: 'Update event policy configuration',
  }),
  // Bound to its column, so it lets an organizer change this setting and no
  // other. That holds only because the policy routes check every field a patch
  // sends: a check that names no field passes on any field-bound rule (#2008).
  permission({
    action: Action.update,
    subject: ResourceType.EventPolicy,
    fields: ['playEditing'],
    conditions: { eventId: '{{ eventId }}' },
    slug: 'update:event_policy:play_editing',
    riskLevel: RiskLevel.Medium,
    reason: 'Set who edits the plays recorded at an event',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventPolicy,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'update:event_policy:household',
    riskLevel: RiskLevel.Medium,
    reason: "Update the policy configuration of your household's events",
  }),

  // ─── EventChatMessage ───────────────────────────────
  //
  // An event's chat is its attendees' (#1543). These grants are the
  // attendance ceiling: every event role reads the chat, posts to it, and
  // edits and deletes its own messages, each bound to the event attended.
  // The chat's access check (`chatAccess`) reads them from the attendee's
  // event role, live: the read to read, the create to post, and the delete
  // of anyone's message to moderate. Taking one from a role takes it from
  // that role's attendees. Within that ceiling, whether an attendee may read
  // or post right now (a spectator posting, an RSVP level the event's policy
  // asks for, the chat switched off) is the event's policy (#1544).
  //
  // None has a `:household` variant, and none ever will: a household role
  // never reaches an event's chat, and neither does a server role. The type is
  // attendance-only (`ATTENDANCE_ONLY_RESOURCE_TYPES`), so the ability factory
  // denies it to every pass but the event roles'.
  permission({
    action: Action.read,
    subject: ResourceType.EventChatMessage,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'read:event_chat_message',
    riskLevel: RiskLevel.Medium,
    reason: "Read an event's chat as one of its attendees",
  }),
  permission({
    action: Action.create,
    subject: ResourceType.EventChatMessage,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'create:event_chat_message',
    riskLevel: RiskLevel.Low,
    reason: "Post in an event's chat as one of its attendees",
  }),
  permission({
    action: Action.update,
    subject: ResourceType.EventChatMessage,
    conditions: { eventId: '{{ eventId }}', authorId: '{{ user.id }}' },
    slug: 'update:event_chat_message:own',
    riskLevel: RiskLevel.Low,
    reason: "Edit your own chat messages in an event's chat",
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.EventChatMessage,
    conditions: { eventId: '{{ eventId }}', authorId: '{{ user.id }}' },
    slug: 'delete:event_chat_message:own',
    riskLevel: RiskLevel.Low,
    reason: "Delete your own chat messages in an event's chat",
  }),
  // The host, co-host and event moderator remove anyone's message in the
  // event's chat. Holding it is what moderating the chat means to the
  // access check: always reading and posting, the chat off included, and no
  // host mute stopping them.
  permission({
    action: Action.delete,
    subject: ResourceType.EventChatMessage,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'delete:event_chat_message',
    riskLevel: RiskLevel.Medium,
    reason: 'Delete any chat message in the chat of an event you host or moderate',
  }),

  // Game Collection
  //
  // Read access is a union of scoped grants (CASL `can` rules on the same
  // action+subject OR together): own rows (tombstones included, for the
  // "previously owned" view), household-shared, friend-shared, and public.
  // The shared scopes never expose tombstoned rows.
  //
  // NOTE: `read:game_collection` was previously unconditioned — any holder
  // (household/event roles included) could read EVERY user's collection.
  // It is now own-rows-only by design. Household/event surfaces read member
  // collections through their own queries (household game view, attendee
  // game lists), not through this grant, and cross-user API reads flow
  // through the :household/:friends/:public scopes on the base User role.
  // Moderators keep full read via `read:public_content` (subject 'all'). That
  // used to read `manage:content:moderate`, which was a `manage` on 'all' and
  // so conferred full WRITE here too; #244 retired it, and the surviving
  // wildcard is read-only — which is all this narrowing ever relied on.
  permission({
    action: Action.read,
    subject: ResourceType.GameCollection,
    conditions: { userId: '{{ user.id }}' },
    slug: 'read:game_collection',
    riskLevel: RiskLevel.Low,
    reason: 'View your own game collection',
  }),
  // Row visible when the owner shares a household with the acting user, the
  // owner's membership in that household has `collectionSharing`, and the row is
  // not excluded from a household the acting user belongs to. Its reach is
  // not read: a household shares its members' games, and the reach says who
  // beyond the owner's households sees the row. A member keeps an entry from
  // a household by excluding it, or all of them with `collectionSharing` (#495).
  // The shared household must be live: a deleted one keeps its member rows
  // until it is purged, so membership alone would still match it.
  //
  // Known approximation: `collectionSharing` and the ExcludedGame check cannot be
  // correlated to the *same* shared household from inside this flat Prisma
  // clause — when owner and viewer share 2+ households with differing
  // exclusions/flags, an exclusion in any shared household hides the row.
  permission({
    action: Action.read,
    subject: ResourceType.GameCollection,
    conditions: {
      deletedAt: null,
      user: {
        is: {
          householdMember: {
            some: {
              collectionSharing: true,
              household: { is: liveHouseholdOf('{{ user.id }}') },
            },
          },
        },
      },
      excludedFromHouseholds: {
        none: {
          householdMember: { is: { household: { is: { members: { some: { userId: '{{ user.id }}' } } } } } },
        },
      },
    },
    slug: 'read:game_collection:household',
    riskLevel: RiskLevel.Medium,
    reason: 'View collections shared with your household',
  }),
  // An entry reaches the owner's accepted friends at every rung from
  // `Friends` up, friends of friends at `FriendsOfFriends` (#496), and the
  // owner's extended network at `ExtendedNetwork` (#497), each only while the
  // owner's preferences show the collection to friends. A `Public` entry
  // reaches everyone through the public permission.
  permission({
    action: Action.read,
    subject: ResourceType.GameCollection,
    conditions: {
      deletedAt: null,
      reach: reachAdmittingFriends,
      user: { is: { AND: [showsCollectionToFriends, acceptedFriendOfActingUser] } },
    },
    slug: 'read:game_collection:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View your friends' collections",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.GameCollection,
    conditions: {
      deletedAt: null,
      AND: [
        { reach: 'FriendsOfFriends' },
        { user: { is: { AND: [showsCollectionToFriends, friendOfFriendOfActingUser] } } },
      ],
    },
    slug: 'read:game_collection:friends-of-friends',
    riskLevel: RiskLevel.Medium,
    reason: "View a friend of a friend's collections that reach friends of friends",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.GameCollection,
    conditions: {
      deletedAt: null,
      AND: [
        { reach: 'ExtendedNetwork' },
        { user: { is: { AND: [showsCollectionToFriends, withinExtendedNetworkOfActingUser] } } },
      ],
    },
    slug: 'read:game_collection:extended-network',
    riskLevel: RiskLevel.Medium,
    reason: 'View a collection in your extended network that reaches it',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.GameCollection,
    conditions: { deletedAt: null, reach: 'Public' },
    slug: 'read:game_collection:public',
    riskLevel: RiskLevel.Low,
    reason: 'View public collections',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.GameCollection,
    conditions: { userId: '{{ user.id }}' },
    slug: 'create:game_collection',
    riskLevel: RiskLevel.Low,
    reason: 'Add game to collection',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.GameCollection,
    conditions: { userId: '{{ user.id }}' },
    slug: 'update:game_collection',
    riskLevel: RiskLevel.Low,
    reason: 'Update game in collection',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.GameCollection,
    conditions: { userId: '{{ user.id }}' },
    slug: 'delete:game_collection',
    riskLevel: RiskLevel.Low,
    reason: 'Remove game from collection',
  }),

  // --- List ---
  // A list has its own reach, private by default, and its owner alone writes
  // it. Its entries are read with it. The ladder mirrors the collection's, with
  // two differences on purpose (#1241): no "show my collection to friends"
  // preference arm, because that preference is about the collection and a list
  // says who may read it through its own reach; and no household rule, because
  // a household's lists are a separate feature, and nothing here lets a
  // household member read a list. Lists hard-delete, so no rule tests
  // `deletedAt`. The public rule carries no block veto, as the collection's
  // doesn't; if #988 locks one, this rule takes it.
  permission({
    action: Action.read,
    subject: ResourceType.List,
    conditions: { userId: '{{ user.id }}' },
    slug: 'read:list',
    riskLevel: RiskLevel.Low,
    reason: 'View your own lists',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.List,
    conditions: { reach: reachAdmittingFriends, user: { is: acceptedFriendOfActingUser } },
    slug: 'read:list:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View your friends' lists",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.List,
    conditions: { AND: [{ reach: 'FriendsOfFriends' }, { user: { is: friendOfFriendOfActingUser } }] },
    slug: 'read:list:friends-of-friends',
    riskLevel: RiskLevel.Medium,
    reason: "View a friend of a friend's lists that reach friends of friends",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.List,
    conditions: { AND: [{ reach: 'ExtendedNetwork' }, { user: { is: withinExtendedNetworkOfActingUser } }] },
    slug: 'read:list:extended-network',
    riskLevel: RiskLevel.Medium,
    reason: 'View a list in your extended network that reaches it',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.List,
    conditions: { reach: 'Public' },
    slug: 'read:list:public',
    riskLevel: RiskLevel.Low,
    reason: 'View public lists',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.List,
    conditions: { userId: '{{ user.id }}' },
    slug: 'create:list',
    riskLevel: RiskLevel.Low,
    reason: 'Create a list',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.List,
    conditions: { userId: '{{ user.id }}' },
    slug: 'update:list',
    riskLevel: RiskLevel.Low,
    reason: 'Update your lists and their entries',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.List,
    conditions: { userId: '{{ user.id }}' },
    slug: 'delete:list',
    riskLevel: RiskLevel.Low,
    reason: 'Delete your lists',
  }),

  // --- DataGateway ---
  permission({
    action: Action.read,
    subject: ResourceType.DataGateway,
    slug: 'read:data_gateway',
    riskLevel: RiskLevel.High,
    reason: 'View DataGateway connections',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.DataGateway,
    slug: 'create:data_gateway',
    riskLevel: RiskLevel.High,
    reason: 'Create DataGateway connections',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.DataGateway,
    slug: 'update:data_gateway',
    riskLevel: RiskLevel.High,
    reason: 'Update DataGateway connections',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.DataGateway,
    slug: 'delete:data_gateway',
    riskLevel: RiskLevel.High,
    reason: 'Delete DataGateway connections',
  }),

  // --- DataGatewaySearch ---
  //
  // Asking the DataGateways sends a game search's query upstream on the
  // server's credentials, so it is a grant of its own, not a part of reading
  // games: an anonymous user searches the game catalog and never asks
  // them (#1076). `DataGatewaySearch` has no table, so the grant takes no
  // conditions and is checked by type alone. `Medium` for that outbound call.
  //
  // The slug spells out its subject, as `read:user:profile:*` does on
  // `UserProfile`, and the subject stays apart from `DataGateway`: a read on
  // `DataGateway` with no conditions would also pass the admin DataGateway
  // routes. Listing a base game's expansions asks under it too (#1067).
  permission({
    action: Action.read,
    subject: ResourceType.DataGatewaySearch,
    slug: 'read:data_gateway:search',
    riskLevel: RiskLevel.Medium,
    reason: "Ask the DataGateways for games, during a game search or for a base game's expansions",
  }),

  // --- Households ---
  //
  // `Low`, though it takes `reach` as `update:household` does. A new
  // household's roster is its founder alone, so the reach this write sets
  // covers only the actor's own data, and anyone who joins later joins into
  // it. `update:household` changes the reach over members already on the
  // roster, which is why that write rates `Medium`.
  permission({
    action: Action.create,
    subject: ResourceType.Household,
    slug: 'create:household',
    riskLevel: RiskLevel.Low,
    reason: 'Create a household',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Household,
    conditions: {
      members: { some: { userId: '{{ user.id }}' } },
    },
    slug: 'read:households',
    riskLevel: RiskLevel.Low,
    reason: 'View households',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Household,
    conditions: {
      id: '{{ householdId }}',
    },
    slug: 'read:household',
    riskLevel: RiskLevel.Low,
    reason: 'View household details',
  }),

  // Owner/Admin only, matching `manage:household_member`.
  //
  // The prior condition asked only for membership. That was never as bad as
  // the removed TODO claimed ("any member could update the household") —
  // the slug is assigned exclusively to HouseholdOwner/HouseholdAdmin, and
  // `{{ householdId }}` renders per membership, so a plain member never
  // received the rule at all. The defect was that the condition depended on
  // the assignment list for its entire security value: grant the slug one
  // role wider and it silently becomes membership-only. The role clause
  // makes the constraint self-describing (#160).
  //
  // `Medium`, not `Low`, because this write sets `reach` over a roster
  // that already holds other members. It decides who outside the household
  // can read it and see each of them on it (`read:households:friends`,
  // `read:household_member:friends`, both `Medium`). The rubric's `Low` is
  // for writes to the actor's own resources, and this reach covers other
  // users. The rating follows the field, not the slug: if `reach` moves
  // into a settings write (#231), that write takes this rating, and the rule
  // that makes `Public` a live reach for households, which waits on #231
  // (#495), is the point to re-rate it.
  permission({
    action: Action.update,
    subject: ResourceType.Household,
    conditions: {
      id: '{{ householdId }}',
      members: { some: ownerOrAdminMembershipOfActingUser },
    },
    slug: 'update:household',
    riskLevel: RiskLevel.Medium,
    reason: 'Update a household',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Household,
    conditions: {
      id: '{{ householdId }}',
      members: {
        some: {
          userId: '{{ user.id }}',
          role: { is: { role: { is: { name: 'HouseholdOwner' } } } },
        },
      },
    },
    slug: 'delete:household',
    riskLevel: RiskLevel.Medium,
    reason: 'Delete a household',
  }),
  // Held by NO role (#175). An owner's delete grants it to each of the
  // household's owners as a `UserPermission` pinned to that household, with an
  // expiry, and the restore revokes every one of them. The factory renders a
  // pinned grant as `{ ...conditions, id }`, so this reaches one household for
  // one window.
  //
  // Conditioned on the tombstone for the same reason as the staff variant,
  // and for one of its own: a grant that outlived its restore, say because
  // its holder left the household inside the window, would otherwise be a
  // live edit right on a household they no longer belong to.
  //
  // `Medium`, like `delete:household`, the operation it undoes.
  permission({
    action: Action.update,
    subject: ResourceType.Household,
    conditions: { deletedAt: { not: null } },
    slug: 'update:household:restore',
    riskLevel: RiskLevel.Medium,
    reason: 'Restore a household you deleted, within the recovery window',
  }),
  permission({
    action: Action.manage,
    subject: ResourceType.HouseholdMember,
    conditions: {
      householdId: '{{ householdId }}',
      // The `{{ householdId }}` pin already scopes to households where the
      // actor holds the granting role; the roster clause is what the re-check
      // under the household lock decides on (#168). The relation path must go
      // through `household` — HouseholdMember has no `members` field.
      household: { is: { members: { some: ownerMembershipOfActingUser } } },
    },
    slug: 'manage:household_member',
    riskLevel: RiskLevel.High,
    reason: 'Manage household members',
  }),
  // The household admin's copy, stopping at the member role (#168). Only a
  // household owner acts on the household admin role, so one household admin
  // can't promote another, or demote or remove the rest. The target's role is
  // read off the row, so the role change asks again about the role it gives;
  // a household admin's own row is outside it, and they leave through the
  // leave grant below.
  permission({
    action: Action.manage,
    subject: ResourceType.HouseholdMember,
    conditions: {
      householdId: '{{ householdId }}',
      role: { is: { role: { is: { name: memberOrGuestRoleName } } } },
      household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
    },
    slug: 'manage:household_member:as-admin',
    riskLevel: RiskLevel.High,
    reason: "Change the role of, or remove, your household's members and guests",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.HouseholdMember,
    conditions: { householdId: '{{ householdId }}' },
    slug: 'read:household_member',
    riskLevel: RiskLevel.Low,
    reason: 'View the member roster of a household you belong to',
  }),
  // Roster readability follows household readability: this rule mirrors
  // read:households:friends, so a friend who may read a household reads its
  // roster too. The household reads take their roster under this ceiling
  // rather than embedding it (#1837).
  permission({
    action: Action.read,
    subject: ResourceType.HouseholdMember,
    conditions: {
      household: {
        is: { reach: reachAdmittingFriends, members: { some: { user: { is: acceptedFriendOfActingUser } } } },
      },
    },
    slug: 'read:household_member:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View the member roster of a friend's household that reaches their friends",
  }),
  // Self-scoped by conditions: the `userId` pin means every household role
  // can hold this grant without conferring removal power over anyone else.
  // The service additionally pins `userId` in its `where` because CASL
  // `manage` implies `delete` — an Owner/Admin's delete conditions cover the
  // whole roster, and "leave" must mean the acting user's own row.
  permission({
    action: Action.delete,
    subject: ResourceType.HouseholdMember,
    conditions: {
      userId: '{{ user.id }}',
      householdId: '{{ householdId }}',
    },
    slug: 'delete:household_member:leave',
    riskLevel: RiskLevel.Low,
    reason: 'Leave a household you belong to',
  }),
  // A member's own say over what the household gets of their collection:
  // their collection sharing and their excluded games (#170). One slug
  // covers both, since each is an update of the acting user's own membership
  // and CASL can't tell two grants of one action on one subject apart. Self-
  // scoped by conditions like the leave grant above, so every household role
  // holds it, and the service pins `userId` in its `where` for the same reason:
  // an Owner/Admin's `manage` implies `update` on the whole roster.
  permission({
    action: Action.update,
    subject: ResourceType.HouseholdMember,
    conditions: {
      userId: '{{ user.id }}',
      householdId: '{{ householdId }}',
    },
    slug: 'update:household_member:own',
    riskLevel: RiskLevel.Low,
    reason: 'Change how you share your games with a household you belong to',
  }),
  // Household bans (#782), held by household owners and admins alike. A ban
  // of a current member removes them, and the service asks about removing
  // them through the actor's `manage` scope on the member, which keeps a household
  // admin to the member and guest roles (#168). The ban row itself carries no
  // role for a copy limited to admins to read.
  //
  // `create` is `High`: it removes a member and keeps someone out of the
  // household for good. Lifting one is `Medium`, since it reopens the household
  // to invites; changing the reason touches only text its owners and admins read.
  permission({
    action: Action.read,
    subject: ResourceType.HouseholdBan,
    conditions: ownerOrAdminHouseholdBan,
    slug: 'read:household_ban',
    riskLevel: RiskLevel.Low,
    reason: "See your household's bans",
  }),
  permission({
    action: Action.create,
    subject: ResourceType.HouseholdBan,
    conditions: ownerOrAdminHouseholdBan,
    slug: 'create:household_ban',
    riskLevel: RiskLevel.High,
    reason: 'Ban someone from your household',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.HouseholdBan,
    conditions: ownerOrAdminHouseholdBan,
    slug: 'update:household_ban',
    riskLevel: RiskLevel.Low,
    reason: 'Change the reason for a ban from your household',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.HouseholdBan,
    conditions: ownerOrAdminHouseholdBan,
    slug: 'delete:household_ban',
    riskLevel: RiskLevel.Medium,
    reason: 'Lift a ban from your household',
  }),
  // No permission creates a HouseholdRole row. Adding a member writes its role
  // row in the same transaction (`addMemberWithin`), and no route asks
  // `create` on the type (#168).
  //
  // The Owner-only gate for transfer-ownership (#158).
  //
  // Subject is HouseholdRole rather than Household on purpose. A transfer IS
  // two HouseholdRole writes, and more practically: Household + `update` can
  // never express "Owner only", because `update:household` is held by
  // HouseholdAdmin too and `accessibleBy` UNIONS every matching rule for an
  // (action, subject) pair — a narrower rule widens the OR, it cannot
  // restrict it. HouseholdRole carries no other `update`/`manage` grant, so
  // `can(update, HouseholdRole)` is exactly "is an owner of some household".
  //
  // INVARIANT: `update`/`manage` on HouseholdRole must never be granted to
  // HouseholdAdmin — see `HOUSEHOLD_OWNER_ONLY` in role-permission.catalog.ts,
  // which withholds this slug from the derived HouseholdAdmin list. #234's
  // walker is where this becomes machine-checked.
  permission({
    action: Action.update,
    subject: ResourceType.HouseholdRole,
    conditions: {
      // HouseholdRole carries neither `householdId` nor `members`, so the
      // household is reachable only through the 1:1 member row.
      householdMember: {
        is: {
          household: {
            is: {
              id: '{{ householdId }}',
              members: {
                some: {
                  userId: '{{ user.id }}',
                  role: { is: { role: { is: { name: 'HouseholdOwner' } } } },
                },
              },
            },
          },
        },
      },
    },
    slug: 'update:household_role:transfer-ownership',
    riskLevel: RiskLevel.High,
    reason: 'Transfer household ownership to another member',
  }),

  // A household owner's, with the role clause in the condition for the same
  // reason as `update:household`. A household admin holds the copy below,
  // which stops at the member role (#168).
  //
  // The conditions bind only a check against an invite instance, so a route
  // gate cannot stop at the type: `Invite` also carries event invites, and a
  // type-only `can(create, Invite)` passes for any holder of
  // `create:event_invite`, down to EventParticipant. The instance must carry
  // the household's members with their roles, or the role clause denies it.
  //
  // A household owner or admin always invites directly, whatever the
  // household's member invite policy.
  permission({
    action: Action.create,
    subject: ResourceType.Invite,
    conditions: {
      householdId: '{{ householdId }}',
      household: { is: { members: { some: ownerMembershipOfActingUser } } },
    },
    slug: 'create:household_invite',
    riskLevel: RiskLevel.Medium,
    reason: 'Invite to household',
  }),
  // The household admin's copy, offering the member or guest role only: only
  // a household owner invites someone as a household admin (#168).
  permission({
    action: Action.create,
    subject: ResourceType.Invite,
    conditions: {
      householdId: '{{ householdId }}',
      role: { is: { name: memberOrGuestRoleName } },
      household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
    },
    slug: 'create:household_invite:as-admin',
    riskLevel: RiskLevel.Medium,
    reason: 'Invite to your household as a member or guest',
  }),
  // A member invites under the household's own policy (#166), as two
  // permissions the service asks about in turn: first whether the invite may
  // open directly, then whether it may open awaiting approval. Whichever passes
  // decides how it opens; the client never says. Under `Off` neither does.
  // The instance carries the household's settings beside its roster, and the
  // role the invite offers.
  //
  // Which household role invites how, under each policy, is the table in
  // `libs/api/household/README.md` (#168).
  permission({
    action: Action.create,
    subject: ResourceType.Invite,
    conditions: memberInviteUnder('Direct'),
    slug: 'create:household_invite:member-direct',
    riskLevel: RiskLevel.Medium,
    reason: 'Invite to your household, when its members may invite directly',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.Invite,
    conditions: { ...memberInviteUnder('NeedsApproval'), needsApproval: true },
    slug: 'create:household_invite:member-approval',
    riskLevel: RiskLevel.Medium,
    reason: "Invite to your household for an owner's or admin's approval",
  }),
  // The audience that may invite directly is the audience that lists the
  // invites, so the condition is `create:household_invite`'s. A member who
  // invites finds their own invites at `GET /invites/sent` (#751), which reads
  // them as their inviter rather than through this. Without a `read` grant the
  // list's ceiling is empty for everyone below staff: the composer ANDs it in,
  // and an Owner would page through nothing (#162).
  //
  // The household detail embeds no invites (#665): every reader of the
  // household reaches it, a member's friends included, and this is the only
  // grant to read a household's invites below staff. An invite's own inviter
  // and invitee read it without one, at `/invites/sent` and in their inbox.
  permission({
    action: Action.read,
    subject: ResourceType.Invite,
    conditions: {
      householdId: '{{ householdId }}',
      household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
    },
    slug: 'read:household_invite',
    riskLevel: RiskLevel.Low,
    reason: "View a household's invites",
  }),
  // Revoking cancels an invite someone else sent (#164). The audience and the
  // role clause are `create:household_invite`'s, read off an instance for the
  // same reason, so a type-only check passes any household's owner, and the
  // service asks again about THIS household. A household admin holds the
  // copy below (#168).
  //
  // An inviter takes their own invite back by withdrawing it, which needs no
  // grant: it belongs to whoever sent the invite, whatever their role now. The
  // invites lib refuses a revoke by the invite's own inviter, so holding this
  // never lets a sender revoke rather than withdraw.
  //
  // Bound to `status`, the one column a revoke means to change, so a later
  // check for editing an invite's role or message does not pass on it. The
  // revoke route asks about `status`, so the approve permission below, bound to
  // another column, does not pass it.
  permission({
    action: Action.update,
    subject: ResourceType.Invite,
    fields: ['status'],
    conditions: {
      householdId: '{{ householdId }}',
      household: { is: { members: { some: ownerMembershipOfActingUser } } },
    },
    slug: 'update:household_invite:revoke',
    riskLevel: RiskLevel.Medium,
    reason: 'Revoke an invite someone else sent to the household',
  }),
  // The household admin's copy, for an invite offering the member or guest
  // role (#168). Revoking an invite a household owner sent with the household
  // admin role would overturn the owner's decision on that role, which is the
  // owner's alone. The service puts the role the invite offers on the
  // instance it asks about.
  permission({
    action: Action.update,
    subject: ResourceType.Invite,
    fields: ['status'],
    conditions: {
      householdId: '{{ householdId }}',
      role: { is: { name: memberOrGuestRoleName } },
      household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
    },
    slug: 'update:household_invite:revoke:as-admin',
    riskLevel: RiskLevel.Medium,
    reason: 'Revoke an invite someone else sent that offers the member or guest role',
  }),
  // Approving opens a member's invite awaiting approval to its invitee (#166).
  // The audience is revoke's, read off an instance for the same reason. It is
  // a permission of its own, bound to `approvedById`, the column only an
  // approval writes, and the approve route asks about that column: a role that
  // may approve may not revoke on the strength of it, nor the reverse. Every
  // shipped role holds both or neither, but a server admin editing a role
  // (#772), or a household restricting one (#845), can leave it just one.
  //
  // An approver may approve an invite they sent themselves, as a member
  // promoted since: refusing would block nothing, since they could withdraw it
  // and invite directly.
  permission({
    action: Action.update,
    subject: ResourceType.Invite,
    fields: ['approvedById'],
    conditions: {
      householdId: '{{ householdId }}',
      household: { is: { members: { some: ownerOrAdminMembershipOfActingUser } } },
    },
    slug: 'update:household_invite:approve',
    riskLevel: RiskLevel.Medium,
    reason: "Approve a member's invite to the household",
  }),

  // No grant here is a JOIN grant, and joining must not be gated on
  // `can(create, HouseholdMember)`: `manage` implies `create`, so the
  // Owner/Admin of any household (`manage:household_member`) and staff
  // (`manage:household_member:administer`) already pass that check, and
  // neither is the joiner's act. A joiner-held rule cannot be keyed on
  // `{{ householdId }}` either, since that renders only for households the
  // actor already belongs to. A joiner's membership is written by
  // `addMemberWithin` (#276), which makes no CASL check; the caller that
  // reaches it owes the proof of the joiner's own act, an accepted invite
  // (#163) or a join request (#231). An open-join policy, if one ships, needs
  // a grant designed for a non-member (#231).

  // --- Events ---
  //
  // Creating an event is two grants, split on whether the event joins a
  // household (#454). Attaching one shows it, and every attendee's name and
  // avatar, to every member and guest of that household, so it takes a grant
  // bound to the household rather than one every user holds. The `null`
  // condition is what keeps `create:event` from matching a household event,
  // and the matcher reads a missing field as `null`: the create path always
  // puts `householdId` on the subject it checks, `null` included.
  //
  // `create:event` rates `Low`, as `create:household` does. `inviteUserIds`
  // sends each invitee an invite in the same request, and an invitee holds
  // no role and reads no attendee until they accept (#742): they read the
  // event, its dates and its policy through their open invite, as a public
  // reader does. So the write covers the creator's own name and avatar
  // alone. The creator's friends read the event but not its attendees
  // (#560). Public reach for events (#809) leaves it as it is: a public
  // reader sees the event, its dates and its policy, and no attendee (#495).
  //
  // `create:event:household` stays `Medium`: attaching the household shows
  // the event, and every attendee who accepts, to all of its members.
  permission({
    action: Action.create,
    subject: ResourceType.Event,
    conditions: { householdId: null },
    slug: 'create:event',
    riskLevel: RiskLevel.Low,
    reason: 'Create an event outside any household',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.Event,
    conditions: { householdId: '{{ householdId }}' },
    slug: 'create:event:household',
    riskLevel: RiskLevel.Medium,
    reason: 'Create an event in your household',
  }),

  // TODO household specific event permissions? i.e read:household_event etc
  permission({
    action: Action.read,
    subject: ResourceType.Event,
    slug: 'read:event',
    riskLevel: RiskLevel.High,
    reason: 'View any event (moderation/admin)',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Event,
    conditions: {
      id: '{{ eventId }}',
      attendees: { some: { userId: '{{ user.id }}' } },
    },
    slug: 'read:event:participant',
    riskLevel: RiskLevel.Low,
    reason: 'View an event you attend',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Event,
    conditions: { householdId: '{{ householdId }}' },
    slug: 'read:event:participant:household',
    riskLevel: RiskLevel.Low,
    reason: "View your household's events",
  }),

  // `Medium`, both. The PATCH sets `reach`, which decides who outside
  // the event reads it, with its dates and rules (`read:event:friends`,
  // `Medium`). The rating was given, on `update:household`'s reasoning, when
  // that reach also showed each attendee, which is other users' data. Since
  // #560 a friend reads no attendees, so the reach is the event's own; the
  // rating is unchanged here. The household variant is the same write on any
  // of the household's events. Public reach for events (#809) leaves both as
  // they are, for the reason `create:event` gives (#495).
  permission({
    action: Action.update,
    subject: ResourceType.Event,
    conditions: {
      id: '{{ eventId }}',
      attendees: {
        some: {
          userId: '{{ user.id }}',
          role: {
            is: { role: { is: { name: { in: ['EventHost', 'EventCoHost', 'EventOrganizer', 'EventModerator'] } } } },
          },
        },
      },
    },
    fields: EVENT_PATCH_FIELDS,
    slug: 'update:event',
    riskLevel: RiskLevel.Medium,
    reason: 'Update an event',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Event,
    conditions: { householdId: '{{ householdId }}' },
    fields: EVENT_PATCH_FIELDS,
    slug: 'update:event:household',
    riskLevel: RiskLevel.Medium,
    reason: "Update your household's events",
  }),
  // The host deletes the event. Hosting decides rather than authorship (#567):
  // the host deletes it whoever created it, and a creator who no longer hosts
  // it does not (#547). Bound to the event, so the grant reaches only the
  // event whose attendance rendered it, and, as `update:event` does, to the
  // host's role read at the write: removing an attendee deletes their role,
  // so a host removed while a request of theirs is in flight is refused. A
  // household's owners and admins edit and cancel its events, and delete
  // only the ones they host (#168).
  permission({
    action: Action.delete,
    subject: ResourceType.Event,
    conditions: {
      id: '{{ eventId }}',
      attendees: { some: { userId: '{{ user.id }}', role: { is: { role: { is: { name: 'EventHost' } } } } } },
    },
    slug: 'delete:event',
    riskLevel: RiskLevel.Low,
    reason: 'Delete an event you host',
  }),

  // TODO: this needs conditions to validate moderator role and scope
  permission({
    action: Action.delete,
    subject: ResourceType.Event,
    slug: 'delete:event:moderate',
    riskLevel: RiskLevel.High,
    reason: 'Delete any event as moderator',
  }),

  // #795. Cancel and reopen write the event's cancel columns, archive and
  // unarchive its `archivedAt`, and each route's check names that column, so
  // only a grant bound to it passes. The host and co-host do all four on their
  // event, bound to it and to their role read at the write, as `update:event`
  // is. A household's owners and admins cancel and reopen its events, as they
  // can cancel each of its dates (`update:event_occurrence:cancel:household`,
  // whose risk level the household variant takes); archiving stays the host's.
  // Organizers and moderators edit an event but do none of these, since the
  // edit grants' `fields` leave these columns out. Which state each
  // transition may start from is the service's to decide, not a condition's.
  permission({
    action: Action.update,
    subject: ResourceType.Event,
    fields: ['cancelledAt', 'cancelledById', 'cancelReason'],
    conditions: {
      id: '{{ eventId }}',
      attendees: {
        some: {
          userId: '{{ user.id }}',
          role: { is: { role: { is: { name: { in: ['EventHost', 'EventCoHost'] } } } } },
        },
      },
    },
    slug: 'update:event:cancel',
    riskLevel: RiskLevel.Low,
    reason: 'Cancel or reopen an event you host',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Event,
    fields: ['cancelledAt', 'cancelledById', 'cancelReason'],
    conditions: { householdId: '{{ householdId }}' },
    slug: 'update:event:cancel:household',
    riskLevel: RiskLevel.Medium,
    reason: "Cancel or reopen your household's events",
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Event,
    fields: ['archivedAt'],
    conditions: {
      id: '{{ eventId }}',
      attendees: {
        some: {
          userId: '{{ user.id }}',
          role: { is: { role: { is: { name: { in: ['EventHost', 'EventCoHost'] } } } } },
        },
      },
    },
    slug: 'update:event:archive',
    riskLevel: RiskLevel.Low,
    reason: 'Archive or unarchive an event you host',
  }),

  // `Low`, both, as `create:event` is. An invitee holds no role and reads no
  // attendee until they accept (#742): their open invite lets them read the
  // event, its dates and its policy (`read:event:invitee`), as a public
  // reader does, and nobody else's data. Accepting is the invitee's own act,
  // and only then does `read:event:participant` show them the attendees.
  // Public reach for events (#809) leaves them as they are, for the reason
  // `create:event` gives (#495).
  permission({
    action: Action.create,
    subject: ResourceType.Invite,
    conditions: {
      eventId: '{{ eventId }}',
      event: {
        is: {
          attendees: {
            some: {
              userId: '{{ user.id }}',
              role: {
                is: {
                  role: { is: { name: { in: ['EventHost', 'EventCoHost', 'EventOrganizer', 'EventParticipant'] } } },
                },
              },
            },
          },
        },
      },
    },
    slug: 'create:event_invite',
    riskLevel: RiskLevel.Low,
    reason: 'Invite to event',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.Invite,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'create:event_invite:household',
    riskLevel: RiskLevel.Low,
    reason: "Invite to your household's events",
  }),
  // The event's invites, listed for its host and co-host (#742). Whoever
  // invites, an `EventParticipant` included, finds their own invites at
  // `GET /invites/sent`, which reads them as their inviter rather than through
  // this, and an invitee reads theirs in their inbox. Without a `read` grant
  // the list's ceiling is empty for everyone below staff, as the household
  // invite list's would be (#162). `Low`, as `read:household_invite` is.
  permission({
    action: Action.read,
    subject: ResourceType.Invite,
    conditions: inviteToEventActingUserHosts,
    slug: 'read:event_invite',
    riskLevel: RiskLevel.Low,
    reason: 'View the invites to an event you host or co-host',
  }),
  // The household variant, held by the household roles that hold
  // `create:event_invite:household`: a household's owners and admins list the
  // invites to its events whether or not they attend them, as they edit and
  // cancel those events (#168, #742).
  permission({
    action: Action.read,
    subject: ResourceType.Invite,
    conditions: inviteToHouseholdEvent,
    slug: 'read:event_invite:household',
    riskLevel: RiskLevel.Low,
    reason: "View the invites to your household's events",
  }),
  // Revoking cancels an invite someone else sent to the event (#742). The
  // audience is the list's, and the revoke is asked of an instance carrying
  // the event's live roster with its role names (`inviteToEventActingUserHosts`
  // says why), so a host or co-host demoted or removed before the check is
  // refused. A type-only check passes any event's host, and the service asks
  // again about THIS event's roster under the event's lock, as the household
  // revoke does.
  //
  // An inviter takes their own invite back by withdrawing it, which needs no
  // grant. The invites lib refuses a revoke by the invite's own inviter, so
  // holding this never lets an inviter revoke rather than withdraw.
  //
  // Bound to `status`, the one column a revoke means to change, so a later
  // check for editing an invite's role or message does not pass on it.
  // `Medium`, as `update:household_invite:revoke` is.
  permission({
    action: Action.update,
    subject: ResourceType.Invite,
    fields: ['status'],
    conditions: inviteToEventActingUserHosts,
    slug: 'update:event_invite:revoke',
    riskLevel: RiskLevel.Medium,
    reason: 'Revoke an invite someone else sent to an event you host or co-host',
  }),
  // The household variant, held as `read:event_invite:household` is (#742).
  // It follows the actor's household role as their ability was built and reads
  // no household roster, so the lock's second ask does not re-check that role.
  // It is rated as `update:event_invite:revoke` is.
  permission({
    action: Action.update,
    subject: ResourceType.Invite,
    fields: ['status'],
    conditions: inviteToHouseholdEvent,
    slug: 'update:event_invite:revoke:household',
    riskLevel: RiskLevel.Medium,
    reason: "Revoke an invite someone else sent to your household's events",
  }),
  // An invitee reads the event they are invited to, so the client shows the
  // invite on its own event screen, with the event's dates and policy through
  // `read:event_occurrence:invitee` and `read:event_policy:invitee` (#742).
  // Every signed-in user holds it, conditioned on an open invite to them.
  //
  // It shows no attendees. The event read filters its attendee embed through
  // the reader's attendee read (`getEventById` in
  // `libs/api/event/src/lib/event.service.ts`), and an invitee holds none, as
  // a public reader doesn't (#495). They appear, and see who else attends,
  // once they accept.
  //
  // An expired invite the hourly sweep hasn't reached yet still reads as
  // open, so the event stays readable for up to an hour past the invite's
  // expiry. `Low`: it shows the invitee only the event they are invited to.
  permission({
    action: Action.read,
    subject: ResourceType.Event,
    conditions: openInviteToActingUser,
    slug: 'read:event:invitee',
    riskLevel: RiskLevel.Low,
    reason: 'View an event you are invited to',
  }),
  permission({
    action: Action.manage,
    subject: ResourceType.EventAttendee,
    conditions: { eventId: '{{ eventId }}' },
    slug: 'manage:event_attendee',
    riskLevel: RiskLevel.Medium,
    reason: 'Manage event participants',
  }),
  permission({
    action: Action.manage,
    subject: ResourceType.EventAttendee,
    conditions: { event: { is: { householdId: '{{ householdId }}' } } },
    slug: 'manage:event_attendee:household',
    riskLevel: RiskLevel.Medium,
    reason: "Manage the participants of your household's events",
  }),
  // What a host delegates to an organizer or moderator: adding and removing
  // the attendees who attend the event. With `manage` they could appoint
  // co-hosts, organizers and moderators and remove the host, out-ranking the
  // delegation (#539). Those stay with the grants above.
  //
  // The pair rates apart, by the decision at #544's reconcile (#533). The
  // add is `Low`: it places only a person without an account, by name.
  // Every registered user is invited instead, and appears once they
  // accept (#742). An invite offering one of these roles is asked about this
  // grant too, for the row the accept will write. The removal is `Medium`: it
  // deletes another user's attendee row, and their role and game list for
  // the event go with it. Public reach for events (#809) leaves the add
  // `Low`: a public reader reads no attendees (#495).
  permission({
    action: Action.create,
    subject: ResourceType.EventAttendee,
    conditions: attendingRoleInEvent,
    slug: 'create:event_attendee:attending-role',
    riskLevel: RiskLevel.Low,
    reason: 'Add a participant, guest or spectator to an event',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.EventAttendee,
    conditions: attendingRoleInEvent,
    slug: 'delete:event_attendee:attending-role',
    riskLevel: RiskLevel.Medium,
    reason: 'Remove a participant, guest or spectator from an event',
  }),

  // --- Plays ---
  // A role gives only what comes from that role (#2008). `User` holds what a
  // person has on their own plays, and what a play's reach shows them. The event
  // roles hold what attending an event gives, and the household roles what
  // belonging to a household gives. So nothing an event or a household decides
  // reaches someone outside it.
  //
  // Most of them stop at a limited play, which only the people on it see, with
  // whoever looks after it: its recorder, the hosts and organizers of the event
  // it is at, the chosen editors attending that event, and its household's
  // owners and admins.
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: recordedOrPlayedByActingUser,
    slug: 'read:play',
    riskLevel: RiskLevel.Low,
    reason: 'View the plays you recorded or are on',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: playReachingFriend,
    slug: 'read:play:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View your friends' plays",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: playReachingFriendOfFriend,
    slug: 'read:play:friends-of-friends',
    riskLevel: RiskLevel.Medium,
    reason: "View your friends' friends' plays",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: playReachingExtendedNetwork,
    slug: 'read:play:extended-network',
    riskLevel: RiskLevel.Medium,
    reason: 'View the plays of people in your extended network',
  }),
  // `Medium`, as `read:event:public` is: a play names the people on it.
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: publicPlay,
    slug: 'read:play:public',
    riskLevel: RiskLevel.Medium,
    reason: 'View public plays',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: openPlayAtEvent,
    slug: 'read:play:event',
    riskLevel: RiskLevel.Medium,
    reason: 'View the plays at an event you attend',
  }),
  // A limited play, for someone who can edit it without being on it. It reads
  // what `update:play:everyone` lets the same role edit, no more.
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: chosenEditorAtEvent,
    slug: 'read:play:event:chosen',
    riskLevel: RiskLevel.Medium,
    reason: 'View a play you were chosen to edit, at an event you attend',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: playNowAtEvent,
    slug: 'read:play:event:limited',
    riskLevel: RiskLevel.Medium,
    reason: 'View every play at an event you help run, limited ones included',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: openHouseholdPlay,
    slug: 'read:play:household',
    riskLevel: RiskLevel.Medium,
    reason: "View your household's plays",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Play,
    conditions: householdPlay,
    slug: 'read:play:household:limited',
    riskLevel: RiskLevel.Medium,
    reason: "View all of your household's plays, limited ones included",
  }),
  // Each binds whoever recorded it to the acting user, since that person edits
  // the play and chooses who sees it. The first is for a play at no event and in
  // no household, recorded with the sitting that carries its date. At an event
  // or for a household, the permission is that scope's to give. Any one of the
  // three is enough for a check, so a play that names both an event and a
  // household is asked about for each alone (#478).
  permission({
    action: Action.create,
    subject: ResourceType.Play,
    conditions: {
      recordedById: '{{ user.id }}',
      householdId: null,
      currentSitting: { is: { occurrenceId: null } },
    },
    slug: 'create:play:own',
    riskLevel: RiskLevel.Low,
    reason: 'Record a play outside any event or household',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.Play,
    conditions: { recordedById: '{{ user.id }}', ...playNowAtEvent },
    slug: 'create:play',
    riskLevel: RiskLevel.Low,
    reason: 'Create a play',
  }),
  permission({
    action: Action.create,
    subject: ResourceType.Play,
    conditions: { recordedById: '{{ user.id }}', householdId: '{{ householdId }}' },
    slug: 'create:play:household',
    riskLevel: RiskLevel.Low,
    reason: 'Create a play for your household',
  }),
  // At every editing level: who runs the event the play is at now.
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_EDIT_FIELDS,
    conditions: playNowAtEvent,
    slug: 'update:play',
    riskLevel: RiskLevel.Medium,
    reason: 'Edit any play at an event you help run',
  }),
  // The role that records plays without running the event: at Everyone, or when
  // chosen. Everyone stops at a limited play, which they can't see.
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_EDIT_FIELDS,
    conditions: { ...playNowAtEvent, OR: [{ editing: 'Everyone', audienceLimited: false }, chosenEditor] },
    slug: 'update:play:everyone',
    riskLevel: RiskLevel.Medium,
    reason: 'Edit a play at an event you attend, when it is open to everyone or you were chosen to',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_EDIT_FIELDS,
    conditions: recordedByActingUser,
    slug: 'update:play:own',
    riskLevel: RiskLevel.Low,
    reason: 'Edit the plays you recorded',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_EDIT_FIELDS,
    conditions: {
      ...acceptedByActingUser,
      OR: [{ editing: { in: ['Players', 'Everyone'] } }, chosenEditor, leftWithoutRecorder],
    },
    slug: 'update:play:accepted',
    riskLevel: RiskLevel.Medium,
    reason: 'Edit the plays you played and accepted',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_EDIT_FIELDS,
    conditions: householdPlay,
    slug: 'update:play:household',
    riskLevel: RiskLevel.Medium,
    reason: "Update your household's plays",
  }),
  // While a household play is at an event, the event decides who Everyone is.
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_EDIT_FIELDS,
    conditions: {
      householdId: '{{ householdId }}',
      editing: 'Everyone',
      audienceLimited: false,
      ...awayFromEvents,
    },
    slug: 'update:play:household:everyone',
    riskLevel: RiskLevel.Medium,
    reason: "Edit your household's plays that are open to everyone",
  }),
  // Who controls a play's access: its recorder, and who runs the event it was
  // only ever at. A play that began somewhere else keeps its recorder's choice.
  // Its editors may move it to an event of their own, such as a game paused at
  // one house and finished at another, and the move must not hand them its
  // access. Once its recorder is gone, the event it is at now has it. A
  // household's owners and admins edit its plays without controlling this, until
  // its recorder is gone and it is at no event. `Medium`, all four: a change here
  // can show other people's play to more people.
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_ACCESS_FIELDS,
    conditions: accessHeldByEvent,
    slug: 'update:play:access',
    riskLevel: RiskLevel.Medium,
    reason: 'Change who can edit and see a play at an event you help run',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_ACCESS_FIELDS,
    conditions: recordedByActingUser,
    slug: 'update:play:access:own',
    riskLevel: RiskLevel.Medium,
    reason: 'Change who can edit and see the plays you recorded',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_ACCESS_FIELDS,
    conditions: accessLeftToAcceptedPlayers,
    slug: 'update:play:access:accepted',
    riskLevel: RiskLevel.Medium,
    reason: 'Change who can edit and see a play you played and accepted, when nobody else is left to',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Play,
    fields: PLAY_ACCESS_FIELDS,
    conditions: { householdId: '{{ householdId }}', recordedById: null, ...awayFromEvents },
    slug: 'update:play:access:household',
    riskLevel: RiskLevel.Medium,
    reason: "Change who can edit and see your household's plays whose recorder is gone",
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Play,
    conditions: playedOnlyAtEvent,
    slug: 'delete:play',
    riskLevel: RiskLevel.Medium,
    reason: 'Delete a play',
  }),
  // An event moderator's, which stops where `read:play:event` does: they don't
  // see a limited play, so they don't delete one (#2008).
  permission({
    action: Action.delete,
    subject: ResourceType.Play,
    conditions: { audienceLimited: false, ...playedOnlyAtEvent },
    slug: 'delete:play:event',
    riskLevel: RiskLevel.Medium,
    reason: 'Delete a play at an event you moderate, unless it is limited to the people on it',
  }),
  // A deleted household still counts here: it can be restored, and its plays
  // come back with it. The same goes for a sitting at a deleted event, which is
  // still part of that event's record.
  permission({
    action: Action.delete,
    subject: ResourceType.Play,
    conditions: { recordedById: '{{ user.id }}', householdId: null, sittings: { every: { occurrenceId: null } } },
    slug: 'delete:play:own',
    riskLevel: RiskLevel.Low,
    reason: 'Delete a play you recorded outside any event or household',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.Play,
    conditions: householdPlay,
    slug: 'delete:play:household',
    riskLevel: RiskLevel.Medium,
    reason: "Delete your household's plays",
  }),
  // Joining is accepting, and an accepted player edits the play. So it comes
  // from the event or the household and not from `User`: seeing a play through
  // its reach doesn't let a stranger give themselves the right to edit it.
  permission({
    action: Action.create,
    subject: ResourceType.PlayPlayer,
    conditions: { userId: '{{ user.id }}', play: { is: { ...playNowAtEvent, ...takesPlayers } } },
    slug: 'create:play_player:join',
    riskLevel: RiskLevel.Low,
    reason: 'Join a play at an event you attend',
  }),
  // While a household play is at an event, joining it is the event's to give.
  // Otherwise someone who only watches there, or isn't there, would join as a
  // player through their household role and edit the play.
  permission({
    action: Action.create,
    subject: ResourceType.PlayPlayer,
    conditions: {
      userId: '{{ user.id }}',
      play: { is: { householdId: '{{ householdId }}', ...takesPlayers, ...awayFromEvents } },
    },
    slug: 'create:play_player:join:household',
    riskLevel: RiskLevel.Low,
    reason: "Join your household's plays that are not at an event",
  }),
  // Only the actor's own place, and only as someone who watched: a spectator who
  // could take a side would change the play's result.
  permission({
    action: Action.create,
    subject: ResourceType.PlayPlayer,
    conditions: {
      play: { is: { ...playNowAtEvent, ...takesPlayers } },
      role: 'Spectator',
      userId: '{{ user.id }}',
    },
    slug: 'create:play_player:observer:join',
    riskLevel: RiskLevel.Low,
    reason: 'Join a play as a spectator',
  }),

  // --- Play notes ---
  // A note is its author's own words and not part of the shared record, so the
  // editing levels of a play say nothing about it: whoever is on a locked play
  // writes one (#2011). `User` holds what a person has on their own notes, and
  // what their place on a play, or its reach, shows them. The event and
  // household roles hold what each gives, as they do for plays.
  //
  // A level names an audience by the play's own rules. People is whoever reads
  // the play when it is limited to the people on it, and Audience is everyone
  // who reads it. Side is the people on one side, and whoever recorded, hosts or
  // looks after the play is not among them: they may be playing against it.
  //
  // None of these keeps a private note private. `AbilityFactory` does, with a
  // denial after every grant, so no edit to this catalog opens one.
  permission({
    action: Action.create,
    subject: ResourceType.PlayNote,
    conditions: { authorId: '{{ user.id }}', play: { is: actingUserOnPlay }, ...sharedAsItsAuthorMay },
    slug: 'create:play_note',
    riskLevel: RiskLevel.Low,
    reason: 'Write a note on a play you are on',
  }),
  // On the play or off it, and after the play is deleted: a note is its
  // author's to keep.
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { authorId: '{{ user.id }}' },
    slug: 'read:play_note:own',
    riskLevel: RiskLevel.Low,
    reason: 'View the play notes you wrote',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.PlayNote,
    fields: ['text'],
    conditions: { authorId: '{{ user.id }}' },
    slug: 'update:play_note:own',
    riskLevel: RiskLevel.Low,
    reason: 'Edit the text of the play notes you wrote',
  }),
  // Asked only of the note as it will be, and never put in the write's `where`.
  // Asked of the stored note, it refuses an author whose note was shared with a
  // side they have left, or with one that was deleted, and they couldn't take it
  // back.
  permission({
    action: Action.update,
    subject: ResourceType.PlayNote,
    fields: PLAY_NOTE_SHARING_FIELDS,
    conditions: { authorId: '{{ user.id }}', ...sharedAsItsAuthorMay },
    slug: 'update:play_note:sharing',
    riskLevel: RiskLevel.Low,
    reason: 'Change who the play notes you wrote are shared with',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.PlayNote,
    conditions: { authorId: '{{ user.id }}' },
    slug: 'delete:play_note:own',
    riskLevel: RiskLevel.Low,
    reason: 'Delete the play notes you wrote',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: sharedWithSideOfActingUser,
    slug: 'read:play_note:side',
    riskLevel: RiskLevel.Low,
    reason: 'View the play notes shared with the side you are on',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithPeople, play: { is: recordedOrPlayedByActingUser } },
    slug: 'read:play_note:people',
    riskLevel: RiskLevel.Low,
    reason: 'View the notes shared with the people on a play you recorded or are on',
  }),
  // Each of the next four is bound and rated as the play permission of the same
  // name.
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithAudience, play: { is: playReachingFriend } },
    slug: 'read:play_note:friends',
    riskLevel: RiskLevel.Medium,
    reason: "View the notes on your friends' plays that are shared with everyone who sees the play",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithAudience, play: { is: playReachingFriendOfFriend } },
    slug: 'read:play_note:friends-of-friends',
    riskLevel: RiskLevel.Medium,
    reason: "View the notes on your friends' friends' plays that are shared with everyone who sees the play",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithAudience, play: { is: playReachingExtendedNetwork } },
    slug: 'read:play_note:extended-network',
    riskLevel: RiskLevel.Medium,
    reason: 'View the notes on plays in your extended network that are shared with everyone who sees the play',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithAudience, play: { is: publicPlay } },
    slug: 'read:play_note:public',
    riskLevel: RiskLevel.Medium,
    reason: 'View the notes on public plays that are shared with everyone who sees the play',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithAudience, play: { is: openPlayAtEvent } },
    slug: 'read:play_note:event',
    riskLevel: RiskLevel.Medium,
    reason: 'View the notes on plays at an event you attend that are shared with everyone who sees the play',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithPeople, play: { is: chosenEditorAtEvent } },
    slug: 'read:play_note:event:chosen',
    riskLevel: RiskLevel.Medium,
    reason: 'View the notes shared with the people on a play you were chosen to edit, at an event you attend',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithPeople, play: { is: playNowAtEvent } },
    slug: 'read:play_note:event:limited',
    riskLevel: RiskLevel.Medium,
    reason: 'View the notes shared with the people on any play at an event you help run',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithAudience, play: { is: openHouseholdPlay } },
    slug: 'read:play_note:household',
    riskLevel: RiskLevel.Medium,
    reason: "View the notes on your household's plays that are shared with everyone who sees the play",
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithPeople, play: { is: householdPlay } },
    slug: 'read:play_note:household:limited',
    riskLevel: RiskLevel.Medium,
    reason: "View the notes shared with the people on any of your household's plays",
  }),
  // Removing someone else's note is for whoever decides who sees the play: its
  // recorder, then the accepted players, the event or the household it is left
  // to. Nobody edits one. A note shared with a side is never theirs to remove,
  // since they don't read it.
  permission({
    action: Action.delete,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithPeople, play: { is: recordedByActingUser } },
    slug: 'delete:play_note:recorded',
    riskLevel: RiskLevel.Medium,
    reason: 'Delete a note shared with the people on a play you recorded',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithPeople, play: { is: accessLeftToAcceptedPlayers } },
    slug: 'delete:play_note:accepted',
    riskLevel: RiskLevel.Medium,
    reason: 'Delete a note shared with the people on a play you played and accepted, when nobody else is left to',
  }),
  // An event moderator's, which stops at the notes they can read. Hosts and
  // organizers hold it too, so a moderator never removes one a host can't.
  permission({
    action: Action.delete,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithAudience, play: { is: openPlayAtEvent } },
    slug: 'delete:play_note:event',
    riskLevel: RiskLevel.Medium,
    reason: 'Delete a note shared with everyone who sees the play, at an event you help run or moderate',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithPeople, play: { is: accessHeldByEvent } },
    slug: 'delete:play_note:event:access',
    riskLevel: RiskLevel.Medium,
    reason: 'Delete a note shared with the people on a play whose access is yours, at an event you help run',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.PlayNote,
    conditions: { ...sharedWithPeople, play: { is: householdPlay } },
    slug: 'delete:play_note:household',
    riskLevel: RiskLevel.Medium,
    reason: "Delete a note shared with the people on any of your household's plays",
  }),

  // --- Play flags ---
  // Anyone on a play says what is wrong with it, in any role, accepted or not,
  // and at every editing level, so a locked play can still be corrected (#2012).
  // They read their own flag back, on the play or off it, with what became of
  // it. Reading the play's other flags and settling one have no permission here:
  // they follow the edit right on the play, as the entries of its log do.
  permission({
    action: Action.create,
    subject: ResourceType.PlayFlag,
    conditions: { authorId: '{{ user.id }}', status: 'Open', play: { is: actingUserOnPlay } },
    slug: 'create:play_flag',
    riskLevel: RiskLevel.Low,
    reason: 'Raise a flag on a play you are on',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.PlayFlag,
    conditions: { authorId: '{{ user.id }}' },
    slug: 'read:play_flag:own',
    riskLevel: RiskLevel.Low,
    reason: 'View the play flags you raised',
  }),

  // --- Rule Variants ---
  // TODO: own rules vs admin/moderator
  permission({
    action: Action.create,
    subject: ResourceType.RuleVariant,
    slug: 'create:rule_variant',
    riskLevel: RiskLevel.Low,
    reason: 'Create rule variant',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.RuleVariant,
    conditions: {
      createdById: '{{ user.id }}',
    },
    slug: 'update:rule_variant',
    riskLevel: RiskLevel.Low,
    reason: 'Update rule variant',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.RuleVariant,
    conditions: {
      createdById: '{{ user.id }}',
    },
    slug: 'delete:rule_variant',
    riskLevel: RiskLevel.Low,
    reason: 'Delete rule variant',
  }),

  // --- Media ---
  // Media reaches an event only through its typed join rows, so the
  // participant's upload grant names all three.
  permission({
    action: Action.create,
    subject: ResourceType.Media,
    conditions: {
      OR: [
        { eventImages: { some: { eventId: '{{ eventId }}' } } },
        { eventVideos: { some: { eventId: '{{ eventId }}' } } },
        { eventDocuments: { some: { eventId: '{{ eventId }}' } } },
      ],
    },
    slug: 'create:media:upload',
    riskLevel: RiskLevel.Low,
    reason: 'Upload media',
  }),

  // ─── MediaObject ────────────────────────────────────────
  permission({
    action: Action.create,
    subject: ResourceType.MediaObject,
    slug: 'create:media_object',
    riskLevel: RiskLevel.Low,
    reason: 'Upload a media object',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.MediaObject,
    conditions: { ownerId: '{{ user.id }}' },
    slug: 'read:media_object:own',
    riskLevel: RiskLevel.Low,
    reason: 'View own media objects',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.MediaObject,
    conditions: { reach: 'Public' },
    slug: 'read:media_object:public',
    riskLevel: RiskLevel.Low,
    reason: 'View public media objects',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.MediaObject,
    conditions: { ownerId: '{{ user.id }}' },
    slug: 'update:media_object:own',
    riskLevel: RiskLevel.Low,
    reason: 'Update own media objects (publish/unpublish, attach/detach)',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.MediaObject,
    conditions: { ownerId: '{{ user.id }}' },
    slug: 'delete:media_object:own',
    riskLevel: RiskLevel.Low,
    reason: 'Delete own media objects',
  }),

  // ─── MediaContribution ──────────────────────────────────
  permission({
    action: Action.create,
    subject: ResourceType.MediaContribution,
    conditions: { contributedById: '{{ user.id }}' },
    slug: 'create:media_contribution',
    riskLevel: RiskLevel.Low,
    reason: 'Contribute own media to a game or event',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.MediaContribution,
    conditions: { contributedById: '{{ user.id }}' },
    slug: 'update:media_contribution:reclaim',
    riskLevel: RiskLevel.Low,
    reason: 'Reclaim own contribution before its deadline',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.MediaContribution,
    slug: 'read:media_contribution',
    riskLevel: RiskLevel.Medium,
    reason: 'View contributions for moderation',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.MediaContribution,
    slug: 'update:media_contribution:moderate',
    riskLevel: RiskLevel.Medium,
    reason: 'Approve or reject media contributions',
  }),

  // --- Customization ---
  permission({
    action: Action.create,
    subject: ResourceType.UserGameCustomization,
    slug: 'create:user_game_customization',
    riskLevel: RiskLevel.Low,
    reason: 'Create customization',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.UserGameCustomization,
    conditions: {
      userId: '{{ user.id }}',
    },
    slug: 'update:user_game_customization',
    riskLevel: RiskLevel.Low,
    reason: 'Update customization',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.UserGameCustomization,
    conditions: {
      userId: '{{ user.id }}',
    },
    slug: 'delete:user_game_customization',
    riskLevel: RiskLevel.Low,
    reason: 'Delete customization',
  }),

  // ─── Feedback ───────────────────────────────────────────
  permission({
    action: Action.create,
    subject: ResourceType.FeedbackReport,
    slug: 'create:feedback_report',
    riskLevel: RiskLevel.Low,
    reason: 'Submit a feedback report',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.FeedbackReport,
    conditions: { userId: '{{ user.id }}' },
    slug: 'read:feedback_report:own',
    riskLevel: RiskLevel.Low,
    reason: 'Read own feedback reports',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.FeedbackReport,
    slug: 'read:feedback_report',
    riskLevel: RiskLevel.High,
    reason: 'Read any feedback report',
  }),
  permission({
    action: Action.delete,
    subject: ResourceType.FeedbackReport,
    slug: 'delete:feedback_report',
    riskLevel: RiskLevel.High,
    reason: 'Hard-delete a feedback report (separate from retention sweep)',
  }),
  permission({
    action: Action.manage,
    subject: ResourceType.FeedbackReport,
    slug: 'manage:feedback_report',
    riskLevel: RiskLevel.High,
    reason: 'Full administrative control over feedback reports',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.FeedbackSinkDispatch,
    slug: 'read:feedback_sink_dispatch',
    riskLevel: RiskLevel.Medium,
    reason: 'Read sink-dispatch audit trail',
  }),

  // ─── SafeHttpPolicy ─────────────────────────────────────
  permission({
    action: Action.read,
    subject: ResourceType.SafeHttpPolicy,
    slug: 'read:safe_http_policy',
    riskLevel: RiskLevel.Medium,
    reason: 'View the outbound HTTP SSRF policy',
  }),
  permission({
    action: Action.manage,
    subject: ResourceType.SafeHttpPolicy,
    slug: 'manage:safe_http_policy',
    riskLevel: RiskLevel.Critical,
    reason:
      'Manage the outbound HTTP SSRF policy — timeouts, redirect limits, strict mode, and host/CIDR allow/block lists',
  }),

  // ─── SystemSetting ──────────────────────────────────────
  // Update only. Both staff roles already read the settings through
  // `read:public_content`, so a read slug here would grant nothing (see the
  // staff block above). Unconditioned because the row is the server's own
  // singleton, with no scope to bind to. Critical because the row holds the
  // server's security switches, sign-ups, password resets and feedback
  // redaction among them (#441).
  permission({
    action: Action.update,
    subject: ResourceType.SystemSetting,
    slug: 'update:system_setting',
    riskLevel: RiskLevel.Critical,
    reason: 'Change server-wide settings, such as sign-ups, password resets and feedback redaction',
  }),

  // ─── PrivacyPolicy ──────────────────────────────────────
  // Unconditioned because the policy is server-owned, with no scope to bind
  // to. No read slug: the route that serves the policy needs no sign-in. High
  // because everyone, signed in or not, reads the text this replaces (#934).
  permission({
    action: Action.manage,
    subject: ResourceType.PrivacyPolicy,
    slug: 'manage:privacy_policy',
    riskLevel: RiskLevel.High,
    reason: "Replace the server's privacy policy, in any language",
  }),

  // ─── DefaultHomeLayout ──────────────────────────────────
  // Unconditioned because the default home layout is one server-owned row,
  // with no scope to bind to. No read slug: every signed-in user reads it, as
  // the default their own home page follows. Medium because every user who
  // never chose their own layout sees what this sets (#1830).
  permission({
    action: Action.manage,
    subject: ResourceType.DefaultHomeLayout,
    slug: 'manage:default_home_layout',
    riskLevel: RiskLevel.Medium,
    reason: 'Design the default home layout that users see until they choose their own',
  }),

  // ─── Plugin administration (#59 Phase C4) ───────────────────────────────
  // Server-scope pair: Owner/Admin only, per the locked role assignment on
  // #59. Owner holds it via `manage:all`; Admin names both slugs outright in
  // ROLE_PERMISSION_CATALOG's operations-surfaces block, since #244 replaced
  // that role's derived every-slug-except-`manage:all` list with an
  // enumeration. Both are UNCONDITIONED on purpose — the registry is
  // server-owned, with no scope to bind them to — which is why
  // `known-catalog-defects.spec.ts` carries `manage:plugin` as an ACCEPTED
  // grant rather than a defect to fix.
  // Plugin principals can NEVER hold the `manage:` pair regardless of
  // rows: the runtime's hard exclusion matches `manage:plugin*` by pattern
  // on purpose (both slugs are pinned against it by the runtime's
  // consent-gate specs), so these seeds change what admins may do, not what
  // the gate refuses. The `read:` pair is deliberately OUTSIDE that
  // exclusion (decision recorded on #59, 2026-08-15): consent decides it,
  // not a categorical gate. In practice that means `read:plugin` — it is
  // condition-free, so a manifest may request it as an ordinary
  // admin-consentable check under unit-bounded conferral; it reveals
  // plugin/consent topology, which is why it is Medium rather than Low.
  // `read:plugin:household` is nominally consentable too, but its CLS
  // `{{ householdId }}` template below renders only for USER abilities
  // (the unit-coordinate variants are #315's work — this row cannot carry
  // both forms). A plugin granted it does not lose just that grant: the
  // render rejection fails the plugin's ENTIRE ability for the unit
  // (deny-all, logged loud) until the grant is revoked — do not grant it
  // to plugins as seeded.
  permission({
    action: Action.manage,
    subject: ResourceType.Plugin,
    slug: 'manage:plugin',
    riskLevel: RiskLevel.Critical,
    reason:
      'Install, update, and uninstall server plugins and approve their permission grants — permission mutation by proxy',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Plugin,
    slug: 'read:plugin',
    riskLevel: RiskLevel.Medium,
    reason: 'View installed plugins, their manifests, pending updates, and server consent state',
  }),
  // Every user's ceiling on the two unit lists, `GET /users/me/plugins` and
  // `GET /households/:householdId/plugins`. Both list every installed plugin
  // their axis admits, so a user can see what they could enable, and each
  // composes its own scope against this. One grant covers both: every
  // household role also holds `User`.
  //
  // `fields` is the privilege boundary, not a narrowing. A type check passes
  // on any rule whatever its conditions, so this grant alone would pass
  // `can(read, Plugin)` and open the server's own plugin reads, which serve
  // provenance and install history. Those gate on `installedAt`, a column
  // this grant leaves out. The list is the identity columns the unit lists
  // serve, and `manifestJson` stays out: the localized names are derived from
  // it, never served as it. A server-only column added here opens the server
  // reads to every user, which `role-permission.catalog.spec.ts` pins against.
  // An API key holding this grant keeps its field list, so the gate refuses
  // the key whoever owns it. The server list builds its ceiling only from the
  // rules that read `installedAt`, so a caller who passes the gate on another
  // rule gets no extra rows from this one.
  permission({
    action: Action.read,
    subject: ResourceType.Plugin,
    conditions: { uninstalledAt: null },
    fields: ['id', 'slug', 'category', 'scope', 'enabled'],
    slug: 'read:plugin:installed',
    riskLevel: RiskLevel.Low,
    reason: 'View which plugins are installed, to decide your own and your households’ participation',
  }),
  // Household-scope pair: conditioned on the CLS household like the other
  // household permissions (`read:household`) — HouseholdPlugin carries the
  // scalar `householdId`, so instance checks stay bounded to the household
  // the request is operating in.
  permission({
    action: Action.manage,
    subject: ResourceType.HouseholdPlugin,
    conditions: { householdId: '{{ householdId }}' },
    slug: 'manage:plugin:household',
    riskLevel: RiskLevel.Medium,
    reason:
      'Enable, disable, configure, and consent to plugins for a household — enabling third-party code outranks ordinary household-scoped writes',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.HouseholdPlugin,
    conditions: { householdId: '{{ householdId }}' },
    slug: 'read:plugin:household',
    riskLevel: RiskLevel.Low,
    reason: "View a household's enabled plugins, their feature state, and consent status",
  }),

  // --- Webhook Subscriptions ─────────────────────────────────────
  permission({
    action: Action.manage,
    subject: ResourceType.WebhookSubscription,
    conditions: { createdById: '{{ user.id }}' },
    slug: 'manage:webhook_subscription:own',
    riskLevel: RiskLevel.Medium,
    reason: 'Manage own webhook subscriptions',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.WebhookSubscription,
    conditions: { createdById: '{{ user.id }}' },
    slug: 'read:webhook_subscription:own',
    riskLevel: RiskLevel.Low,
    reason: 'View own webhook subscriptions',
  }),

  // --- Notifications ──────────────────────────────────────
  // Read and update, not `manage`: CASL's `manage` also matches `create` and
  // `delete`, and only the server's own workers write notifications. The
  // routes still filter by the session's user themselves (#504, #517).
  permission({
    action: Action.read,
    subject: ResourceType.Notification,
    conditions: { userId: '{{ user.id }}' },
    slug: 'read:notification:own',
    riskLevel: RiskLevel.Low,
    reason: 'Read own notifications',
  }),
  permission({
    action: Action.update,
    subject: ResourceType.Notification,
    conditions: { userId: '{{ user.id }}' },
    slug: 'update:notification:own',
    riskLevel: RiskLevel.Low,
    reason: 'Mark own notifications read',
  }),

  // --- Audit Log ──────────────────────────────────────────
  // Read-only by design — there is no mutation API for audit rows.
  permission({
    action: Action.read,
    subject: ResourceType.AuditLog,
    slug: 'read:audit_log',
    riskLevel: RiskLevel.High,
    reason: 'View the persisted audit trail',
  }),

  // --- Server logs ────────────────────────────────────────
  // Following what the server's processes log, as it is written (#876). Not a
  // `read`: `read:public_content` is a `read` on 'all', which the Moderator
  // holds, and would answer a `read` check here. A log holds what every part
  // of the server says about everyone, so this is for server admins alone.
  // `ServerLog` has no table, so the grant takes no conditions.
  permission({
    action: Action.manage,
    subject: ResourceType.ServerLog,
    slug: 'manage:server_log',
    riskLevel: RiskLevel.High,
    reason: "Watch the server's logs as they are written",
  }),

  // --- Quotas ─────────────────────────────────────────────
  permission({
    action: Action.manage,
    subject: ResourceType.Quota,
    slug: 'manage:quota',
    riskLevel: RiskLevel.High,
    reason: 'Manage operational quotas',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Quota,
    slug: 'read:quota',
    riskLevel: RiskLevel.Medium,
    reason: 'View operational quotas',
  }),
  permission({
    action: Action.read,
    subject: ResourceType.Quota,
    conditions: { householdId: '{{ householdId }}' },
    slug: 'read:quota:household',
    riskLevel: RiskLevel.Low,
    reason: "View this household's own and per-member quota caps",
  }),
  permission({
    action: Action.manage,
    subject: ResourceType.Quota,
    conditions: { scope: 'HouseholdMember', householdId: '{{ householdId }}' },
    slug: 'manage:quota:household_member',
    riskLevel: RiskLevel.Low,
    reason: 'Sub-allocate member quotas within own household',
  }),
] as const satisfies readonly DefinedPermission<CatalogSubject, string>[];

/** Literal union of every seeded permission slug. */
export type PermissionSlug = (typeof PERMISSION_CATALOG)[number]['slug'];

assertUniqueSlugs(PERMISSION_CATALOG);
assertValidSubjects(PERMISSION_CATALOG);
assertJsonConditions(PERMISSION_CATALOG);
