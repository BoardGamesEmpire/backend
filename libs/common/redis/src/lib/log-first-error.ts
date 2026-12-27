import { Logger } from '@nestjs/common';
import type { Redis } from 'iovalkey';

const logger = new Logger('RedisModule');

/**
 * Logs the first failure of a client's connection, and nothing more until it
 * has been ready again (#876). iovalkey retries for as long as Redis is away,
 * and with no `error` listener it prints a stack trace to stderr for each
 * attempt, outside the process's own log and naming no client.
 *
 * Only the error's message, or its code, is logged. A refused command's error
 * also carries the command's arguments, which for `AUTH` are the password.
 */
export function logFirstError(client: Redis, name: string): void {
  let failing = false;

  client.on('ready', () => {
    failing = false;
  });

  client.on('error', (error: unknown) => {
    if (failing) {
      return;
    }

    failing = true;
    const { host, port } = client.options;
    logger.error(
      `Redis ${name} connection to ${host}:${port} failed: ${reasonOf(error)}. ` +
        'It keeps retrying, and logs no further failure until it is connected again.',
    );
  });
}

/** A failed connect to a name with several addresses has no message of its own, only a code. */
function reasonOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown error';
  }

  if (error.message) {
    return error.message;
  }

  return 'code' in error && typeof error.code === 'string' ? error.code : error.name;
}
