import type { Actor } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { isPrismaDependentRecordNotFoundError, isPrismaForeignKeyConstraintError } from '@bge/database';
import { t } from '@bge/i18n-core';
import { Http } from '@status/codes';
import { CodedHttpException } from './coded-http.exception';
import { toErrorCode } from './error-envelope';

/** Pinned rather than read from the class, so the code survives a rename or minification. */
const ACCOUNT_DELETED_NAME = 'AccountDeletedError';

/**
 * A write refused because the account making it was deleted after the request
 * was let in (#1824).
 *
 * 401 rather than 403: the account's sessions and API keys went with it, so
 * every later request answers 401 too, and a client that reads this one signs
 * the user out. The code is `ACCOUNT_DELETED`.
 */
export class AccountDeletedError extends CodedHttpException {
  override readonly name = ACCOUNT_DELETED_NAME;

  constructor(cause?: unknown) {
    super(Http.Unauthorized, toErrorCode(ACCOUNT_DELETED_NAME), t('errors.auth.account_deleted'), { cause });
  }
}

/** The user an actor acts as: an API key acts as its owner. `null` for an actor with no user behind it. */
function userBehind(actor: Actor | null): string | null {
  switch (actor?.kind) {
    case 'user':
    case 'anonymous':
    case 'apiKey':
      return actor.userId;
    default:
      return null;
  }
}

/**
 * The 401 for a write whose acting user no longer exists, or `undefined` for
 * any other error (#1824). The api's global interceptor asks this, and so does
 * a route that answers its own errors, which the interceptor never sees.
 *
 * A row that records who made it fails on its foreign key once that user is
 * gone, or, written with a nested `connect`, on Prisma's own lookup of the
 * user, which finds no record. Neither error reliably says it was the user, and
 * a write can fail the same way over another row, such as a game deleted
 * meanwhile, so the user is looked up. One who is still there leaves the error
 * as it was. So does a lookup that fails: the write's own error says more than
 * the lookup's would.
 */
export async function asAccountDeleted(
  error: unknown,
  db: Pick<DatabaseService, 'user'>,
  actor: Actor | null,
): Promise<AccountDeletedError | undefined> {
  if (!isPrismaForeignKeyConstraintError(error) && !isPrismaDependentRecordNotFoundError(error)) {
    return undefined;
  }

  const userId = userBehind(actor);
  if (userId === null) {
    return undefined;
  }

  try {
    const user = await db.user.findUnique({ where: { id: userId }, select: { id: true } });

    return user === null ? new AccountDeletedError(error) : undefined;
  } catch {
    return undefined;
  }
}
