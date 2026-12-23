import { isDeadlockError } from '@bge/database';
import { t } from '@bge/i18n-core';
import { Http } from '@status/codes';
import { CodedHttpException } from './coded-http.exception';
import { toErrorCode } from './error-envelope';

/** Pinned rather than read from the class, so the code survives a rename or minification. */
const DEADLOCK_NAME = 'TransactionDeadlockError';

/**
 * A deadlock, rendered as the client's answer rather than as a bare 500 (#398).
 *
 * 409 because the state is curable and the cure is the caller's: nothing about
 * the request was wrong, a concurrent writer and this one wanted the same rows
 * in an order Postgres broke by aborting one of them. `retryable: true` says so
 * without the client having to parse copy. The code, `TRANSACTION_DEADLOCK`, is
 * derived from the class name with `toErrorCode`, as every plugin refusal's
 * code is (#1260).
 *
 * NOT 503: the service is available and the next attempt is likely to succeed,
 * and a 503 invites clients to back off from the whole API over one row.
 */
export class TransactionDeadlockError extends CodedHttpException {
  override readonly name = DEADLOCK_NAME;

  constructor(cause: unknown) {
    super(Http.Conflict, toErrorCode(DEADLOCK_NAME), t('errors.database.deadlock'), {
      fields: { retryable: true },
      cause,
    });
  }
}

/**
 * The 409 for a deadlock, or `undefined` for any other error. The api's global
 * interceptor asks this, and so does a route that answers its own errors, which
 * the interceptor never sees (#62).
 */
export function asTransactionDeadlock(error: unknown): TransactionDeadlockError | undefined {
  return isDeadlockError(error) ? new TransactionDeadlockError(error) : undefined;
}
