import type { Prisma } from '@bge/database';
import { SystemRole } from '@bge/database';
import { SHOWN_NAME_SELECT } from './shown-name';

/**
 * Select-shaped read surfaces for the household routes.
 *
 * ## Why these are `select` and not `include`
 *
 * Prisma's `include:` means "every scalar column on the model, plus these
 * relations". The household controllers return service payloads directly —
 * there is no `ClassSerializerInterceptor` and no response DTO on the path — so
 * nothing downstream strips what the query over-fetched. Under `include:`,
 * every column added to a model is an implicit API change.
 *
 * That is not hypothetical. It published membership provenance when #276 added
 * `origin` and `addedById` (#296), and it published `Invite.token` — a live
 * accept credential — to every holder of `read:household`. That is every member
 * of the household, and it does not stop there: `read:households:friends` is
 * granted to the base user role, so a friend of any member reads the same shape
 * on a `Friends`-visible household without belonging to it (#297).
 *
 * A `select` shape inverts the default: a new column is invisible until someone
 * names it here. `read-shapes.spec.ts` enforces that by reading each model's
 * scalars out of the generated client, so a column added to `prisma/models`
 * fails the suite until it is classified as published or withheld (`D-297-5`).
 *
 * Fixing the query rather than adding a serializer is deliberate. A serializer
 * would still let the over-fetch cross the service boundary, and anything that
 * bypasses it — an internal caller, a raw handler, a future resolver — would be
 * exposed again.
 *
 * ## What this does NOT cover
 *
 * Two models: `HouseholdMember`, and `HouseholdSettings` (#166), plus the
 * `Household` row as the staff households list returns it (#419). The invite
 * shapes this file used to carry live in `@bge/invites`, which owns every
 * invite read so the invite routes and the lib's own transitions cannot drift
 * into two spellings of an invite. Every other read of the `Household` row is
 * still `include:`-shaped in `household.service.ts` — both the detail read and
 * `HOUSEHOLD_LIST_INCLUDE` — so a column added to `Household` fails this suite
 * until the staff list classifies it, but reaches clients of those reads the
 * moment it is added.
 * Nothing sensitive ships today (`clientRequestId` is the founder’s client request id, which every reader of
 * those reads gets on purpose, so a client can match a create whose answer was lost (#942), and `deletedAt` is null
 * on every read but `GET /households/restorable`, where telling the household
 * owners who can restore it when it was deleted is intended), which is why it
 * was left rather than folded in: converting it changes the exported
 * `HouseholdWithRelations` payload type and every consumer of it. Tracked as a
 * named candidate on #460. That route raises the stakes: a column about the
 * deletion itself, such as who deleted it, would reach those household owners
 * the moment it was added.
 *
 * @see #296, #297, and #460 for the same class elsewhere in the tree.
 */

/**
 * How a person is rendered wherever a household read embeds one. The staff
 * households list is the exception: its row names each household owner flat,
 * by user id, username and display name, as client#683 asks (#419).
 *
 * `@bge/invites` renders an invite's `inviter` the same way, and
 * `read-shapes.spec.ts` pins that the two cannot drift into two spellings of
 * the same thing. The game pool's owners are rendered this way too (#367).
 */
export const ACTOR_SELECT = {
  id: true,
  username: true,
  profile: {
    select: {
      avatarUrl: true,
      displayName: true,
    },
  },
} as const satisfies Prisma.UserSelect;

/**
 * The member roster surface (`D-296-5`).
 *
 * `householdId` is redundant on `GET /households/:householdId/members`, where
 * the caller already knows it, but load-bearing on the transfer-ownership and
 * role-change responses, which return rows a client may correlate without
 * tracking which request produced them.
 *
 * Intentionally lean in the other direction too: the sampled game-collection
 * shaping is a `HouseholdService.getHouseholdById` presentation concern, not
 * part of the roster surface (#155). That read composes it onto this shape
 * rather than widening it for everyone. A member's excluded games are not on
 * it at all: that read filters them out of the sample in the sample's own
 * query, and no roster read returns them (#868).
 */
export const MEMBER_SELECT = {
  id: true,
  userId: true,
  householdId: true,
  collectionSharing: true,
  createdAt: true,
  updatedAt: true,

  user: { select: ACTOR_SELECT },

  role: {
    select: {
      role: {
        select: { id: true, name: true },
      },
    },
  },
} as const satisfies Prisma.HouseholdMemberSelect;

/**
 * `HouseholdMember` scalars deliberately withheld from clients, and why.
 *
 * Adding a column to the model without adding it here or to
 * {@link MEMBER_SELECT} fails `read-shapes.spec.ts`. That failure is the point:
 * it forces the visibility of a new column to be decided once, deliberately,
 * rather than inherited from `include:` semantics.
 */
export const MEMBER_SCALARS_OMITTED = {
  origin:
    'Audit surface (#276). Nullable, where NULL means "created outside a consent path" — a tri-state a client should not have to model. Stripped by D-296-1.',
  addedById:
    'Audit surface (#276). Who-invited-whom is social information nobody decided to publish; it also undercuts the separation #278 is built to keep. Stripped by D-296-1.',
} as const satisfies Partial<Record<Prisma.HouseholdMemberScalarFieldEnum, string>>;

/**
 * A household's settings as the household's detail, its lists and its update
 * return them (#166), to every reader of the household: a member's client
 * needs the member invite policy to know whether to offer an invite, and the
 * member share policy to know whether to offer a share (#810), and the game
 * pool reach to show who besides members and guests may see the game pool
 * (#367).
 */
export const HOUSEHOLD_SETTINGS_SELECT = {
  memberInvitePolicy: true,
  memberSharePolicy: true,
  gamePoolReach: true,
} as const satisfies Prisma.HouseholdSettingsSelect;

/**
 * `HouseholdSettings` scalars withheld from clients, and why. A setting added
 * to the model fails `read-shapes.spec.ts` until it is published above or
 * withheld here.
 */
export const HOUSEHOLD_SETTINGS_SCALARS_OMITTED = {
  householdId: 'Redundant: the settings are nested under the household they belong to.',
  createdAt: 'Row bookkeeping; it is the household’s own creation time.',
  updatedAt: 'Row bookkeeping. Nothing a client decides depends on when a setting last changed.',
} as const satisfies Partial<Record<Prisma.HouseholdSettingsScalarFieldEnum, string>>;

/**
 * One row of the staff households list, `GET /admin/households` (#419).
 *
 * A `select`, so a column added to `Household` doesn't reach this route
 * unnoticed: `read-shapes.spec.ts` fails until it is published here or
 * withheld in {@link HOUSEHOLD_SCALARS_OMITTED_FROM_ADMIN_ROW}.
 *
 * It carries no roster. A list of every household on the server shouldn't
 * carry every member (client#683), so the row counts the members and names
 * only the household owners. Memberships survive a delete, so for a deleted
 * household these are its owners as they stood at the delete. The owners come
 * in the order they joined, the membership id breaking a tie, so a household
 * lists them the same way on every read.
 */
export const ADMIN_HOUSEHOLD_ROW_SELECT = {
  id: true,
  name: true,
  image: true,
  reach: true,
  createdAt: true,
  deletedAt: true,

  _count: { select: { members: true } },

  members: {
    where: { role: { role: { name: SystemRole.HouseholdOwner } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      userId: true,
      user: { select: SHOWN_NAME_SELECT },
    },
  },
} as const satisfies Prisma.HouseholdSelect;

/**
 * `Household` scalars the staff households list withholds, and why (#419).
 * A column added to the model fails `read-shapes.spec.ts` until it is
 * published in {@link ADMIN_HOUSEHOLD_ROW_SELECT} or withheld here.
 */
export const HOUSEHOLD_SCALARS_OMITTED_FROM_ADMIN_ROW = {
  description: 'Detail, not a list column: read it on `GET /households/:id`.',
  languageTagId: 'Detail, not a list column: read it on `GET /households/:id`.',
  createdById: 'The founder is history, not authority: the household owners stand for the household.',
  clientRequestId:
    'The founder’s client request id (#210): only their client, matching or replaying its create, has a use for it.',
  updatedAt: 'Row bookkeeping. Nothing staff decide from the list depends on when a household last changed.',
} as const satisfies Partial<Record<Prisma.HouseholdScalarFieldEnum, string>>;
