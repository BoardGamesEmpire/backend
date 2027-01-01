import type { PrismaClient } from '@bge/database';
import { Prisma } from '@bge/database';
import type { I18nPath } from '@bge/i18n';
import { APIError } from 'better-auth/api';
import type { AcceptedSignInMethods } from './working-sign-in-method';
import { hasWorkingSignInMethod } from './working-sign-in-method';

/** better-auth's own code for refusing to unlink a user's last sign-in method, which clients already read. */
export const FAILED_TO_UNLINK_LAST_ACCOUNT = 'FAILED_TO_UNLINK_LAST_ACCOUNT';

/** better-auth's route that unlinks a sign-in method from the signed-in user. */
const UNLINK_ACCOUNT_PATH = '/unlink-account';

const MESSAGE: I18nPath = 'errors.auth.unlink_leaves_no_sign_in_method';

/** The `accounts` row being deleted, as the delete hook is given it. */
interface LinkedMethod {
  readonly id: string;
  readonly userId: string;
}

export interface UnlinkGuardDeps {
  /** Renders the refusal's catalog key. */
  render(key: I18nPath): string;

  /** Unlinks the method, or changes nothing and answers `false` when its user would have no working one left. */
  unlinkUnlessLast(method: LinkedMethod): Promise<boolean>;
}

export interface UnlinkGuard {
  /** `databaseHooks.account.delete.before`: refuses, or deletes the row itself before better-auth would. */
  beforeAccountDelete(method: LinkedMethod, context: { readonly path?: string } | null): Promise<void>;
}

/**
 * The guard's read and write, in one transaction that holds the user's row, so
 * two unlinks at once can't each count the method the other removes. The lock
 * leaves room for the foreign key check of a method being added meanwhile.
 *
 * NOTE: raw SQL because Prisma exposes no row-locking clause.
 */
export function unlinkGuardDeps(
  prisma: Pick<PrismaClient, '$transaction'>,
  accepted: AcceptedSignInMethods,
  render: (key: I18nPath) => string,
): UnlinkGuardDeps {
  return {
    render,
    unlinkUnlessLast: ({ id, userId }) =>
      prisma.$transaction(async (tx) => {
        const [user] = await tx.$queryRaw<{ email: string; id: string }[]>(
          Prisma.sql`SELECT id, email FROM users WHERE id = ${userId} FOR NO KEY UPDATE`,
        );

        if (!user || !(await hasWorkingSignInMethod(tx, accepted, user, id))) {
          return false;
        }

        await tx.account.deleteMany({ where: { id, userId } });
        return true;
      }),
  };
}

/**
 * Refuses an unlink that would leave the user with no sign-in method that
 * works on this server, with 400 and better-auth's own code (#1020).
 *
 * better-auth counts rows, so a provider the operator removed, or a password
 * while password sign-in is off, passed for a way back in. Its check still
 * runs first and refuses a user's only row.
 *
 * In the delete hook rather than a route hook: by then better-auth has
 * resolved the session and found the row among the user's own. The guard
 * deletes the row itself, inside the transaction that counted the others.
 * better-auth's own delete then finds nothing and answers as usual, as it does
 * after the user removal gate.
 *
 * The message is rendered in the fallback locale, as the settings gates' are:
 * `/api/auth/*` runs ahead of Nest's i18n.
 */
export function createUnlinkGuard(deps: UnlinkGuardDeps): UnlinkGuard {
  return {
    async beforeAccountDelete(method, context) {
      if (context?.path !== UNLINK_ACCOUNT_PATH) {
        return;
      }

      if (!(await deps.unlinkUnlessLast(method))) {
        throw new APIError('BAD_REQUEST', { code: FAILED_TO_UNLINK_LAST_ACCOUNT, message: deps.render(MESSAGE) });
      }
    },
  };
}
