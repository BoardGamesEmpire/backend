import type { LoggerService } from '@nestjs/common';
import { inspect } from 'node:util';

const UNRENDERABLE = '[unrenderable value]';

/**
 * Logs a caught failure at error level so the record keeps what went wrong
 * (#1426): `${message}: ${error.message}` as the line, and the stack as a
 * string second argument.
 *
 * That is the only form nestjs-pino turns into the record's `err`. It hands
 * any argument after the message to pino as a printf argument, which pino
 * drops when the message has no placeholder, so an `Error` passed there
 * vanishes, message and stack alike. A string there becomes `err` only when
 * it looks like a stack (`/\n\s*at /`), and only at error level. So the stack
 * goes second only when it is a string, and the error's message rides in the
 * line, where no logger can drop it.
 *
 * A value that is not an `Error` has no stack: it goes into the line as
 * {@link describeThrown} renders it, with no second argument.
 */
export function logFailure(logger: Pick<LoggerService, 'error'>, message: string, error: unknown): void {
  const line = `${message}: ${describeThrown(error)}`;
  const stack = stackOf(error);
  if (stack !== undefined) {
    logger.error(line, stack);
    return;
  }

  logger.error(line);
}

/**
 * Renders a caught value for a log line: an `Error`'s message, a string as
 * itself, and anything else through `inspect` on one line (#1426), so a thrown
 * plain object shows its fields (`{ code: 'ECONNRESET' }`) rather than
 * `[object Object]`. Sites logging a failure below error level put this in the
 * line itself, because nestjs-pino drops any argument after the message at
 * warn, log and debug.
 *
 * An `Error`'s name is not repeated here: `logFailure` passes the stack, whose
 * first line already reads `Name: message`.
 *
 * It runs inside catch blocks and must not throw. `inspect` copes with a
 * null-prototype object and a throwing `toString` or getter; a value that
 * still makes this throw (a revoked Proxy, a throwing `message` getter, a
 * throwing custom inspect) renders as {@link UNRENDERABLE}.
 */
export function describeThrown(error: unknown): string {
  try {
    return error instanceof Error ? render(error.message) : render(error);
  } catch {
    return UNRENDERABLE;
  }
}

function render(value: unknown): string {
  return typeof value === 'string' ? value : inspect(value, { breakLength: Infinity });
}

/**
 * An `Error`'s stack when it is a string, read so that a hostile value (a
 * throwing `stack` getter, a revoked Proxy) yields none rather than throwing
 * out of the catch block that logs it (#1426).
 */
function stackOf(error: unknown): string | undefined {
  try {
    return error instanceof Error && typeof error.stack === 'string' ? error.stack : undefined;
  } catch {
    return undefined;
  }
}
