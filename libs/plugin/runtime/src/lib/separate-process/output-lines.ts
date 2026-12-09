import { truncateLogMessage } from './child/child-context';
import { PLUGIN_PROCESS_MAX_LINE_BYTES } from './protocol';

const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;

/**
 * How many bytes of one line are kept: the cap, a carriage return that may
 * end a line of exactly the cap, and one more, which says the line is longer.
 */
const KEPT_BYTES = PLUGIN_PROCESS_MAX_LINE_BYTES + 2;

/**
 * Cuts what a plugin's separate process writes to stdout or stderr into
 * lines for the server's log (#197). A plugin can write anything there, at
 * any length, so a line is held only up to
 * {@link PLUGIN_PROCESS_MAX_LINE_BYTES}: one that passes it is handed over
 * cut, with the mark that says so, as soon as it does, and the rest of it is
 * dropped up to the next newline. The server never holds more than one cap's
 * worth of a line, however much the plugin writes without ending it.
 *
 * Bytes are counted, not characters, and a line is decoded only once it is
 * whole, so a character the pieces split is kept. An empty line is left out,
 * as is the carriage return before a newline.
 */
export class OutputLines {
  /** Whether the current line was cut, so the rest of it is dropped. */
  private discarding = false;

  private ended = false;

  /** The current line's bytes so far, at most {@link KEPT_BYTES} of them. */
  private pieces: Buffer[] = [];

  private size = 0;

  constructor(private readonly onLine: (line: string) => void) {}

  /** Takes the next bytes of the output, handing over each line they end. */
  push(chunk: Buffer): void {
    if (this.ended) {
      return;
    }

    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(NEWLINE, start);
      if (newline === -1) {
        this.keep(chunk.subarray(start));
        return;
      }

      this.keep(chunk.subarray(start, newline));
      this.endLine();
      start = newline + 1;
    }
  }

  /** Hands over a last line the output didn't end with a newline. Nothing pushed after this is read. */
  end(): void {
    if (this.ended) {
      return;
    }

    this.ended = true;
    this.endLine();
  }

  private keep(bytes: Buffer): void {
    if (this.discarding || bytes.length === 0) {
      return;
    }

    const room = KEPT_BYTES - this.size;
    const kept = bytes.length > room ? bytes.subarray(0, room) : bytes;
    const before = this.size;
    this.pieces.push(kept);
    this.size += kept.length;

    if (this.size === KEPT_BYTES || this.passedCapAt(before, kept)) {
      this.handOver();
      this.discarding = true;
    }
  }

  /**
   * Whether the byte just past the cap is in `kept` and isn't a carriage
   * return, which says the line is longer than the cap whatever follows. A
   * carriage return there can still end a line of exactly the cap, so that
   * line waits for its next byte (#197).
   */
  private passedCapAt(before: number, kept: Buffer): boolean {
    const offset = PLUGIN_PROCESS_MAX_LINE_BYTES - before;

    return offset >= 0 && offset < kept.length && kept[offset] !== CARRIAGE_RETURN;
  }

  private endLine(): void {
    if (!this.discarding) {
      this.handOver();
    }

    this.discarding = false;
  }

  private handOver(): void {
    if (this.size === 0) {
      return;
    }

    const text = Buffer.concat(this.pieces, this.size).toString('utf8');
    this.pieces = [];
    this.size = 0;

    const line = text.endsWith('\r') ? text.slice(0, -1) : text;
    if (line !== '') {
      // Cut here as a `log` frame's message is, and for bytes that aren't
      // text too: each decodes to a replacement character three bytes long.
      this.onLine(truncateLogMessage(line));
    }
  }
}
