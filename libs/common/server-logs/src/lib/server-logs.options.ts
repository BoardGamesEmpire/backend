import type { Logger } from 'pino';
import type { ProcessRole } from './server-log';

/** What a process tells the feed about itself. */
export interface ServerLogsOptions {
  /** The process's base logger, whose level follows the lowest followed one. */
  readonly logger: Pick<Logger, 'level' | 'levels'>;

  readonly processRole: ProcessRole;
}

export const SERVER_LOGS_OPTIONS = Symbol('SERVER_LOGS_OPTIONS');
