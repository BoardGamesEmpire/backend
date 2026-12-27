import type { Prisma, PrismaClient } from '@bge/database';
import { isPrismaForeignKeyConstraintError, QuotaScope } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { APIError } from 'better-auth/api';
import { releaseUserStamps, USER_REMOVAL_TRANSACTION_TIMEOUT_MS } from './release-user-stamps';

export const USER_REMOVAL_BLOCKED = 'USER_REMOVAL_BLOCKED';

/** better-auth's path for the admin route that removes a user. */
export const REMOVE_USER_PATH = '/admin/remove-user';

const MESSAGE: I18nPath = 'errors.auth.user_removal_blocked';

/** One foreign key that refuses a user's delete while a row on it still reaches the user. */
export interface UserRemovalBlocker {
  readonly column: string;
  readonly table: string;

  /** Matches a user with at least one such row. */
  readonly where: Prisma.UserWhereInput;
}

/** A user whose game collection holds an entry that matches `entry`. */
const collectionEntry = (entry: Prisma.GameCollectionWhereInput): Prisma.UserWhereInput => ({
  gameCollections: { some: entry },
});

/**
 * The data a user shares with other people: every foreign key that keeps
 * `ON DELETE RESTRICT` and that a user's delete reaches, so Postgres refuses to
 * delete a user while any of these rows names them (#1054). The user's private
 * data goes with them by `ON DELETE CASCADE`, and optional links are set to
 * NULL.
 *
 * Most point at `users` itself. The last three point at rows that cascade
 * from the user: their game collection, and the games from it they offered on
 * an event. A game that was scheduled or nominated there, on anyone's event,
 * is shared with that event.
 *
 * A household membership counts, although it is the user's own row, because
 * removing it would skip the rule that a last owner transfers ownership
 * before leaving. What happens to each kind of shared data is #1277's job.
 *
 * The list mirrors the database. An e2e test walks every table a user's
 * delete cascades to, reads the foreign keys into them that refuse a delete
 * from `pg_constraint`, and checks they are exactly these. A new required
 * relation with no delete rule fails that test until it is given one or is
 * added here.
 */
export const USER_REMOVAL_BLOCKERS: readonly UserRemovalBlocker[] = [
  { table: 'households', column: 'created_by_id', where: { households: { some: {} } } },
  { table: 'household_members', column: 'user_id', where: { householdMember: { some: {} } } },
  { table: 'events', column: 'created_by_id', where: { eventsCreated: { some: {} } } },
  { table: 'media_objects', column: 'owner_id', where: { mediaOwned: { some: {} } } },
  { table: 'media_objects', column: 'uploader_id', where: { mediaUploaded: { some: {} } } },
  { table: 'media_contributions', column: 'contributed_by_id', where: { mediaContributed: { some: {} } } },
  { table: 'loaned_games', column: 'lender_id', where: { loansGiven: { some: {} } } },
  { table: 'invites', column: 'inviter_id', where: { invitesSent: { some: {} } } },
  // Grants to themselves included. Their own grants cascade on `user_id`, but
  // this key's RESTRICT check runs before that cascade, because its constraint
  // is older, so Postgres refuses a self-grant too. Deleting a household gives
  // its owners such a grant (#1054).
  { table: 'user_permissions', column: 'granted_by_id', where: { permissionsGranted: { some: {} } } },
  { table: 'game_tags', column: 'added_by_id', where: { gameTags: { some: {} } } },
  {
    table: 'event_games',
    column: 'supplied_by_id',
    where: collectionEntry({ eventAttendeeGameLists: { some: { suppliedGames: { some: {} } } } }),
  },
  {
    table: 'event_game_nominations',
    column: 'supplied_from_id',
    where: collectionEntry({ eventAttendeeGameLists: { some: { nominations: { some: {} } } } }),
  },
  {
    table: 'excluded_games',
    column: 'game_collection_id',
    where: collectionEntry({ excludedFromHouseholds: { some: {} } }),
  },
];

export interface UserRemovalGateDeps {
  /** Deletes the user's row, what follows from it, and the quotas set for them, together or not at all. */
  deleteUser(userId: string): Promise<void>;

  /** Whether any row in {@link USER_REMOVAL_BLOCKERS} reaches the user. */
  hasSharedData(userId: string): Promise<boolean>;

  /** Clears the user from the events and dates they stamped ({@link releaseUserStamps}). */
  releaseStamps(userId: string): Promise<void>;

  /** Renders a refusal's catalog key. */
  render(key: I18nPath): string;
}

/** The slice of better-auth's endpoint context the gate reads. */
export interface UserRemovalGateContext {
  /** better-auth's own context, whose adapter ends the user's sessions on a refusal. */
  readonly context?: {
    readonly internalAdapter: { deleteUserSessions(userId: string): Promise<unknown> };
  };

  readonly path?: string;
}

export interface UserRemovalGate {
  /** `databaseHooks.user.delete.before`: refuses, or deletes the user itself before better-auth would. */
  beforeUserDelete(user: { readonly id: string }, context: UserRemovalGateContext | null): Promise<void>;
}

/**
 * The gate's reads and writes, on the database.
 *
 * The check is one count over every blocker. It ignores soft-delete flags on purpose:
 * Postgres refuses the delete for a deleted household or a former
 * membership's row just the same, as long as the row is there.
 */
export function userRemovalGateDeps(prisma: PrismaClient, render: (key: I18nPath) => string): UserRemovalGateDeps {
  const OR = USER_REMOVAL_BLOCKERS.map(({ where }) => where);

  return {
    // A quota names its user with no foreign key, so none takes it along
    // (#1919). The user comes first: setting a quota holds the user's row before
    // it writes theirs, and the other order would leave each waiting.
    async deleteUser(userId) {
      await prisma.$transaction(
        [
          prisma.user.deleteMany({ where: { id: userId } }),
          prisma.quota.deleteMany({ where: { scope: QuotaScope.User, scopeId: userId } }),
        ],
        { timeout: USER_REMOVAL_TRANSACTION_TIMEOUT_MS },
      );
    },
    async hasSharedData(userId) {
      return (await prisma.user.count({ where: { id: userId, OR } })) > 0;
    },
    releaseStamps: (userId) => releaseUserStamps(prisma, userId),
    render,
  };
}

/**
 * Deletes a user completely or not at all, and refuses to remove one who
 * shares data with other people, with 409 and a BGE code (#1054, #1655).
 *
 * better-auth runs the user hook, then deletes the user's sign-in methods (its
 * account rows), then the user row, with no transaction around them, so a user
 * row that couldn't go used to be left with no way to sign in. The hook
 * therefore deletes the user itself. The sign-in methods, the sessions and
 * the private data go with the row by foreign key, in one statement, which
 * either completes or changes nothing. better-auth finds nothing left to
 * delete, ends the user's cached sessions, and answers as it does for a
 * deletion of its own.
 *
 * The steps, in order:
 *
 * 1. On remove-user, the check for shared data, which refuses before anything
 *    is touched.
 * 2. The user's stamps on events and dates are cleared, so the deletion never
 *    waits for a row an event write holds ({@link releaseUserStamps}).
 * 3. The user's row is deleted, and in the same transaction the quotas set
 *    for them, which no foreign key reaches (#1919). The check holds no lock,
 *    so other people can share data with the user after it: an attendee can
 *    nominate a game the user offered on an event. Postgres then refuses the
 *    row, and the answer is the check's own. Any other failure is passed on.
 *    Either way the user and their data stay, but for the stamps cleared at
 *    step 2.
 *
 * A refusal signs the user out first, so a refused removal still ends the
 * user's sessions, as it did when the route signed out before deleting
 * anything (better-auth 1.7.28 moved that to after the delete). They can
 * sign in again.
 *
 * Only remove-user is refused. The anonymous plugin deletes through the same
 * hook, when an anonymous user asks to be deleted and once they sign up, and
 * an anonymous user has no shared data to protect.
 *
 * The message is rendered in the fallback locale, as the settings gates' are:
 * `/api/auth/*` runs ahead of Nest's i18n.
 */
export function createUserRemovalGate(deps: UserRemovalGateDeps): UserRemovalGate {
  const refuse = async (userId: string, context: UserRemovalGateContext): Promise<never> => {
    await context.context?.internalAdapter.deleteUserSessions(userId);

    throw new APIError('CONFLICT', { code: USER_REMOVAL_BLOCKED, message: deps.render(MESSAGE) });
  };

  return {
    async beforeUserDelete({ id }, context) {
      const removal = context?.path === REMOVE_USER_PATH ? context : null;

      if (removal && (await deps.hasSharedData(id))) {
        await refuse(id, removal);
      }

      await deps.releaseStamps(id);

      try {
        await deps.deleteUser(id);
      } catch (error) {
        if (removal && isPrismaForeignKeyConstraintError(error)) {
          await refuse(id, removal);
        }

        throw error;
      }
    },
  };
}
