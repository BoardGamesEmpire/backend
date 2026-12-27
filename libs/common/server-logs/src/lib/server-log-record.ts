import type { ServerLogLevel, ServerLogRecord } from './server-log';

/** A line longer than this, in characters, is never parsed or held. */
export const LINE_LIMIT = 262_144;

/** The most characters a record takes as JSON before it is cut down. */
const RECORD_LIMIT = 16_384;

/** What a cut record keeps of its message, and of each name and each error text. */
const MESSAGE_CUT = 4_000;
const NAME_CUT = 200;

/** All a record keeps of an error, and the most characters of each in a cut record. */
const ERROR_CUTS: ReadonlyMap<string, number> = new Map([
  ['code', NAME_CUT],
  ['message', MESSAGE_CUT],
  ['stack', MESSAGE_CUT],
  ['type', NAME_CUT],
]);

/** How far into a line its time is looked for when the line isn't parsed. */
const TIME_PREFIX = 256;

/** pino writes the level first, so it is read without parsing the line. */
const LEVEL_PREFIX = /^\{"level":(\d{2})[,}]/;
const TIME_FIELD = /"time":(\d+)/;

/** pino's numbers for the levels. */
const LEVELS_BY_NUMBER: ReadonlyMap<string, ServerLogLevel> = new Map([
  ['10', 'trace'],
  ['20', 'debug'],
  ['30', 'info'],
  ['40', 'warn'],
  ['50', 'error'],
  ['60', 'fatal'],
]);

/** What a record carries apart from its fields, or names the process by. */
const NOT_FIELDS: ReadonlySet<string> = new Set(['level', 'time', 'msg', 'pid', 'hostname', 'service']);

/**
 * What pino-http logs of a request and its response that a follower doesn't
 * get: the headers, and where the client connects from.
 */
const LEFT_OUT: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['req', new Set(['headers', 'remoteAddress', 'remotePort'])],
  ['res', new Set(['headers'])],
]);

/** Shortens one of a cut record's strings to at most `length` characters. */
type Cut = (value: string, length: number) => string;

/** The level of a serialized log line, or null when it starts with no standard one. */
export function levelOfLine(line: string): ServerLogLevel | null {
  const [, level = ''] = LEVEL_PREFIX.exec(line) ?? [];

  return LEVELS_BY_NUMBER.get(level) ?? null;
}

/**
 * The record a follower gets for a serialized log line. A line over
 * {@link LINE_LIMIT} isn't parsed, and a record over 16,384 characters keeps
 * only its message, its context and its error, each cut short.
 *
 * Never throws: it runs in a timer, where a throw would end the process. A
 * line that can't be read gives an empty record marked as cut.
 */
export function toServerLogRecord(line: string): ServerLogRecord {
  if (line.length > LINE_LIMIT) {
    return unreadRecord(line);
  }

  try {
    const parsed: unknown = JSON.parse(line);

    return isObject(parsed) ? withinLimit(recordOf(parsed)) : unreadRecord(line);
  } catch {
    return unreadRecord(line);
  }
}

/**
 * What a batch holds for a line until it is flushed: the line, or its finished
 * record when the line is over {@link LINE_LIMIT}. That record holds none of
 * the line's text. In V8 a part of a string keeps the whole string in memory,
 * so its one value from the line, the time, is a number.
 */
export function heldForm(line: string): string | ServerLogRecord {
  return line.length > LINE_LIMIT ? toServerLogRecord(line) : line;
}

/** The record of a line that isn't read: its time alone. */
function unreadRecord(line: string): ServerLogRecord {
  const [, digits] = TIME_FIELD.exec(line.slice(0, TIME_PREFIX)) ?? [];

  return { fields: {}, message: null, time: timeOf(Number(digits)), truncated: true };
}

/** A line's own time, or now when it has none that can be read. */
function timeOf(time: unknown): number {
  return typeof time === 'number' && Number.isFinite(time) ? time : Date.now();
}

function recordOf(entry: Record<string, unknown>): ServerLogRecord {
  // `fromEntries`, not assignment, so a field named `__proto__` stays a field.
  const fields = Object.fromEntries(
    Object.entries(entry)
      .filter(([key]) => !NOT_FIELDS.has(key))
      .map(([key, value]) => [key, key === 'err' ? errorOf(value) : without(value, LEFT_OUT.get(key))]),
  );
  const { msg, time } = entry;

  return { fields, message: typeof msg === 'string' ? msg : null, time: timeOf(time), truncated: false };
}

/**
 * What a follower gets of a line's `err`: the four texts {@link cutError}
 * names, and a primitive as it is. pino copies every enumerable property of an
 * error, so one from an HTTP or gRPC client holds the headers, credentials and
 * addresses of its request, at paths no redaction can list (#876).
 */
function errorOf(err: unknown): unknown {
  if (typeof err !== 'object' || err === null) {
    return err;
  }

  return isObject(err) ? cutError(err, (value) => value) : {};
}

/** `value` without `keys`, when it is an object and there are any to leave out. */
function without(value: unknown, keys: ReadonlySet<string> | undefined): unknown {
  if (!keys || !isObject(value)) {
    return value;
  }

  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.has(key)));
}

/** The record as it is when it is small enough, and cut down when it isn't. */
function withinLimit(record: ServerLogRecord): ServerLogRecord {
  if (fits(record)) {
    return record;
  }

  const cut = cutDown(record, (value, length) => value.slice(0, length));

  // Strings that JSON escapes are written up to six times as long as they are.
  return fits(cut) ? cut : cutDown(record, cutAsWritten);
}

function fits(record: ServerLogRecord): boolean {
  return JSON.stringify(record).length <= RECORD_LIMIT;
}

/** `value` cut so that JSON writes at most `length` characters for it, its quotes aside. */
function cutAsWritten(value: string, length: number): string {
  let cut = value.slice(0, length);
  let written = JSON.stringify(cut).length - 2;
  while (written > length) {
    cut = cut.slice(0, Math.floor((cut.length * length) / written));
    written = JSON.stringify(cut).length - 2;
  }

  return cut;
}

function cutDown({ fields, message, time }: ServerLogRecord, cut: Cut): ServerLogRecord {
  const { context, err } = fields;

  return {
    fields: {
      ...(typeof context === 'string' && { context: cut(context, NAME_CUT) }),
      ...(isObject(err) && { err: cutError(err, cut) }),
    },
    message: message === null ? null : cut(message, MESSAGE_CUT),
    time,
    truncated: true,
  };
}

/** An error's code, message, stack and type, each when it is a string or a number. */
function cutError(err: Record<string, unknown>, cut: Cut): Record<string, string | number> {
  const kept: Record<string, string | number> = {};
  for (const [key, length] of ERROR_CUTS) {
    const value = err[key];
    if (typeof value === 'number') {
      kept[key] = value;
    } else if (typeof value === 'string') {
      kept[key] = cut(value, length);
    }
  }

  return kept;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
