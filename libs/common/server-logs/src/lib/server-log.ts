import { z } from 'zod';

/** The levels a server's logs are followed by, one live topic each, lowest first (#876). */
export const SERVER_LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
export type ServerLogLevel = (typeof SERVER_LOG_LEVELS)[number];

/** The process roles of a server, each of which publishes its own log records. */
export const PROCESS_ROLES = ['api', 'coordinator', 'gateway-worker', 'worker'] as const;
export type ProcessRole = (typeof PROCESS_ROLES)[number];

/** The live topic of the records at `level`. A follower of one level gets that level alone. */
export function serverLogTopic(level: ServerLogLevel): string {
  return `server:logs:${level}`;
}

/** The level a live topic names, or null when it names no server log topic. */
export function parseServerLogTopic(topic: string): ServerLogLevel | null {
  return SERVER_LOG_LEVELS.find((level) => serverLogTopic(level) === topic) ?? null;
}

/**
 * The Redis pub/sub channel the processes publish their records to. Pub/sub
 * reaches across a Redis server's databases, so the name carries the number of
 * the sockets database: two servers on one Redis keep to their own.
 */
export function serverLogChannel(database: number): string {
  return `bge:server-logs:${database}`;
}

/** The frames of the server log live topics. */
export enum ServerLogFrames {
  Records = 'server-logs:records',
}

const serverLogRecordSchema = z
  .object({
    /**
     * What the line holds besides its level, time and message, and the
     * process's own names (`pid`, `hostname`, `service`). Request and response
     * headers and the client's address are left out, and of an error (`err`)
     * only its type, message, stack and code are kept.
     */
    fields: z.record(z.string(), z.unknown()),

    /** Null when the line has no message, or was too large or too broken to read. */
    message: z.string().nullable(),

    /** When the line was logged, in epoch milliseconds. */
    time: z.number(),

    /** Whether some of the line is left out for its size, or it couldn't be read. */
    truncated: z.boolean(),
  })
  .readonly();

/** One log line, as a follower gets it. */
export type ServerLogRecord = z.infer<typeof serverLogRecordSchema>;

const serverLogLevelBatchSchema = z
  .object({
    /** How many records of this level were left out, over the batch's limits or a follower's. */
    dropped: z.number().int().nonnegative(),

    records: z.array(serverLogRecordSchema).readonly(),
  })
  .readonly();

/** The records of one level from one flush. */
export type ServerLogLevelBatch = z.infer<typeof serverLogLevelBatchSchema>;

/** One pub/sub message: one process's flush. */
export const serverLogMessageSchema = z
  .object({
    /** Tells apart the processes of one role. New at each start. */
    instance: z.string(),

    /** The levels this flush holds records, or dropped records, of. */
    levels: z.partialRecord(z.enum(SERVER_LOG_LEVELS), serverLogLevelBatchSchema),

    processRole: z.enum(PROCESS_ROLES),
  })
  .readonly();

export type ServerLogMessage = z.infer<typeof serverLogMessageSchema>;

/** The `data` of a `server-logs:records` frame. */
export interface ServerLogFrameData extends ServerLogLevelBatch {
  readonly instance: string;
  readonly level: ServerLogLevel;
  readonly processRole: ProcessRole;
}
