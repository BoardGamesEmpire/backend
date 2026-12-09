import { logFailure } from '@bge/logger';
import type { LoggerService } from '@nestjs/common';

/**
 * Who hears of one kind of news, such as a refreshed snapshot or a pong
 * from a plugin's separate process (#197). Each telling reaches the
 * listeners there were when it began, in the order they were added. A
 * listener that throws is logged at error level with `failed`'s words, and
 * keeps neither the other listeners nor whoever tells from going on.
 */
export class Listeners<T> {
  private readonly listeners = new Set<(news: T) => void>();

  constructor(
    private readonly logger: Pick<LoggerService, 'error'>,
    private readonly failed: (news: T) => string,
  ) {}

  /** Adds `listener`; the function it returns stops it hearing more. */
  add(listener: (news: T) => void): () => void {
    this.listeners.add(listener);

    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /** Tells each listener of `news`. Never throws. */
  tell(news: T): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(news);
      } catch (err) {
        logFailure(this.logger, this.failed(news), err);
      }
    }
  }
}
