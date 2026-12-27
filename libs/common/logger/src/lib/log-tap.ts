/** Takes one serialized log line, as it is about to be written. */
export type LogLineListener = (line: string) => void;

/**
 * Where a process reads its own log lines from, to publish them while someone
 * follows the server's logs (#876). The base pino options put {@link write} on
 * pino's `streamWrite` hook, so a listener gets each line after redaction and
 * serialization, and only the lines of the logger's current level.
 */
export class LogTap {
  private listener?: LogLineListener;

  /** One listener at a time; a second attach throws. Answers a function that detaches it. */
  attach(listener: LogLineListener): () => void {
    if (this.listener) {
      throw new Error('The log tap already has a listener');
    }

    this.listener = listener;

    return () => {
      if (this.listener === listener) {
        this.listener = undefined;
      }
    };
  }

  /**
   * pino's `streamWrite` hook: answers `line` unchanged, always. It runs inside
   * every log call, so a listener that throws is ignored: the line is still
   * written, and nothing reaches whoever logged it. It can't be logged either,
   * since that line would come straight back here.
   */
  write(line: string): string {
    if (this.listener) {
      try {
        this.listener(line);
      } catch {
        // Dropped, for the reason above.
      }
    }

    return line;
  }
}

/** The process's one tap. */
export const logTap = new LogTap();
