import type { PermissionSlug } from '@bge/database';

/**
 * How long an owner's delete stays undoable by the household's owners (#175).
 * `deleteHousehold` stamps each owner's recovery grant with this expiry and
 * reports it as `restorableUntil`; after it, only server staff can restore.
 *
 * A constant rather than an environment variable: nothing about a deployment
 * should need a different window to work, and a knob nobody has asked for is
 * one more thing to set wrong. Promote it to an operator setting when an
 * operator asks.
 *
 * Kept in days as well, for the route descriptions that publish it, so the
 * contract cannot drift from the code.
 */
export const HOUSEHOLD_RESTORE_WINDOW_DAYS = 30;

export const HOUSEHOLD_RESTORE_WINDOW_MS = HOUSEHOLD_RESTORE_WINDOW_DAYS * 24 * 60 * 60 * 1_000;

/**
 * The catalog slug an owner's delete grants each owner, pinned to the one
 * household for {@link HOUSEHOLD_RESTORE_WINDOW_MS}, and that a restore
 * revokes. Held by no role.
 */
export const HOUSEHOLD_RESTORE_PERMISSION_SLUG = 'update:household:restore' satisfies PermissionSlug;

/**
 * The catalog slug that reads the roster of a household the actor belongs to.
 * A deleted household's roster goes to an API key only when the key holds this
 * slug unpinned, not merely some member read (#1837).
 */
export const HOUSEHOLD_ROSTER_READ_PERMISSION_SLUG = 'read:household_member' satisfies PermissionSlug;

/**
 * Wire-contract caps on a household invite's free text (#162). The name is
 * what a context reader sees beside the inviter, so it is a display name's
 * length; the message is a note to the invitee, not a document.
 */
export const HOUSEHOLD_INVITE_MAX_NAME_LENGTH = 100;

export const HOUSEHOLD_INVITE_MAX_MESSAGE_LENGTH = 1_000;

/**
 * Wire-contract cap on a household ban's reason (#782): a note for the
 * household's owners and admins, as long as an invite's message.
 */
export const HOUSEHOLD_BAN_MAX_REASON_LENGTH = 1_000;

/**
 * Wire-contract cap on an excluded game's reason (#170): a note the member
 * keeps for themselves, as long as a ban's reason.
 */
export const EXCLUDED_GAME_MAX_REASON_LENGTH = 1_000;

/**
 * DB name of the `@@unique([householdId, userId])` constraint, as mapped in
 * `prisma/models/household/household-member.prisma`.
 *
 * The spelling that matches on `@prisma/adapter-pg@7.10`, which reports it under
 * `meta.driverAdapterError.cause.constraint.index`.
 *
 * The constraint was named rather than left to Prisma's default so that a P2002
 * could be matched against it exactly. That reasoning was sound and the mechanism
 * was absent: `isDuplicateMembership` compared it against `meta.target`, which
 * `@prisma/client@7.8.0` + `@prisma/adapter-pg` never populates, so the match
 * always failed and a genuine concurrent admission answered 500 instead of the
 * documented 409 — exactly the outcome the naming was meant to prevent, by a
 * different route (#298, found by #257's coverage).
 *
 * FIXED in #298. The discriminator now reads the constraint identity from
 * `meta.driverAdapterError.cause.constraint` via `constraintIdentity` in
 * `@bge/database`. On 7.8 that reported the raw column pair (see
 * {@link HOUSEHOLD_MEMBER_UNIQUE_COLUMNS}); 7.10 reports this name.
 */
export const HOUSEHOLD_MEMBER_UNIQUE_CONSTRAINT = 'household_member_household_user_unique';

/**
 * The raw DB column names behind {@link HOUSEHOLD_MEMBER_UNIQUE_CONSTRAINT}, in
 * the spelling `@prisma/adapter-pg` reports under
 * `meta.driverAdapterError.cause.constraint.fields`.
 *
 * MEASURED 2026-08-10 against `@prisma/client@7.8.0` + `@prisma/adapter-pg` on
 * Postgres 17 (#298). The claim was version-specific: the field is not public
 * API, and 7.10 reports the constraint name instead, which
 * `apps/api-e2e/src/database/p2002-shape.spec.ts` pins. The adapter still falls
 * back to this spelling when Postgres names no constraint.
 *
 * It is compared as an unordered EXACT set, so reordering the `@@unique([...])`
 * declaration cannot change the status code and a future third column cannot be
 * mistaken for this constraint.
 */
export const HOUSEHOLD_MEMBER_UNIQUE_COLUMNS = ['household_id', 'user_id'] as const;

/**
 * The Prisma FIELD names behind {@link HOUSEHOLD_MEMBER_UNIQUE_CONSTRAINT}.
 *
 * Not reported by anything on this stack today. Accepted alongside
 * {@link HOUSEHOLD_MEMBER_UNIQUE_COLUMNS} because a restored `meta.target` would
 * use this spelling (prisma/prisma#28953), and `constraintIdentity` reads `target`
 * as a FALLBACK when the driver payload names no constraint. Without this entry,
 * Prisma fixing its own bug would silently demote every real conflict to the
 * `unknown` fallback.
 *
 * A fallback rather than a preference on purpose: the driver payload is parsed from
 * Postgres's own `DETAIL` line and cannot name the wrong table, whereas a restored
 * `target` has no guarantee of arriving free of the nested-create defect that
 * already makes `meta.modelName` unusable (prisma/prisma#29595, #302). Accuracy
 * outranks public-API status for a discriminator.
 */
export const HOUSEHOLD_MEMBER_UNIQUE_FIELDS = ['householdId', 'userId'] as const;

/**
 * What a household row's `members` holds (#1837): the roster is read under
 * its own read permission, apart from the household.
 */
export const HOUSEHOLD_ROSTER_DESCRIPTION =
  'Each household\u2019s `members` are the members the actor may read, checked on their own: `[]` for an actor ' +
  'who may read the household but not its members, such as an API key limited to households.';
