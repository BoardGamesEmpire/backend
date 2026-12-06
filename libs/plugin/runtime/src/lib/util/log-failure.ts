import type { Logger } from '@nestjs/common';
import { inspect } from 'node:util';

/**
 * Logs a failure that a catch keeps rather than passes on (#1645). Private to
 * the plugin runtime, for the post-commit work that must never reject.
 *
 * nestjs-pino drops an Error passed as an argument, so its message and stack
 * go as text. Anything else is shown with `inspect`, which never throws,
 * unlike `String` on an object with no `toString`: a catch that throws turns
 * a call nobody awaits into a rejection with no handler.
 */
export function logFailure(logger: Pick<Logger, 'error'>, message: string, err: unknown): void {
  if (err instanceof Error) {
    logger.error(message + err.message, err.stack);
    return;
  }

  logger.error(message + inspect(err));
}
