import type { ServerLogLevel, ServerLogMessage, ServerLogRecord } from './server-log';
import { heldForm, LINE_LIMIT, toServerLogRecord } from './server-log-record';

/** The most records, and characters, one flush holds. A line that just fits one is the longest that is parsed. */
const RECORD_COUNT_LIMIT = 500;
const CHARACTER_LIMIT = LINE_LIMIT;

/** What an oversized line's finished record counts toward the characters. */
const FINISHED_RECORD_CHARACTERS = 64;

interface Held {
  readonly form: string | ServerLogRecord;
  readonly level: ServerLogLevel;
}

/**
 * The lines waiting for the next flush (#876). It holds the lines themselves
 * and parses them when they are taken, within fixed limits: a line that would
 * pass them is counted as dropped from its level instead.
 */
export class ServerLogBatch {
  private characters = 0;
  private dropped = new Map<ServerLogLevel, number>();
  private held: Held[] = [];

  add(level: ServerLogLevel, line: string): void {
    if (this.held.length < RECORD_COUNT_LIMIT) {
      const form = heldForm(line);
      const characters = typeof form === 'string' ? form.length : FINISHED_RECORD_CHARACTERS;
      if (this.characters + characters <= CHARACTER_LIMIT) {
        this.held.push({ form, level });
        this.characters += characters;

        return;
      }
    }

    this.dropped.set(level, (this.dropped.get(level) ?? 0) + 1);
  }

  get isEmpty(): boolean {
    return this.held.length === 0 && this.dropped.size === 0;
  }

  /** Empties the batch. */
  take(): ServerLogMessage['levels'] {
    const { dropped, held } = this;
    this.characters = 0;
    this.dropped = new Map();
    this.held = [];

    const levels: Partial<Record<ServerLogLevel, { dropped: number; records: ServerLogRecord[] }>> = {};
    const of = (level: ServerLogLevel) => (levels[level] ??= { dropped: 0, records: [] });
    for (const { form, level } of held) {
      of(level).records.push(typeof form === 'string' ? toServerLogRecord(form) : form);
    }

    for (const [level, count] of dropped) {
      of(level).dropped = count;
    }

    return levels;
  }
}
