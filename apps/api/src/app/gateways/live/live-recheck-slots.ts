/**
 * The slots the live re-checks on an api process share, and the deadline
 * each call gets once it holds one (#1534). A call waits for a free slot,
 * so no more run at once than there are slots.
 *
 * A call that misses its deadline rejects, so the re-check waiting on it
 * moves on, and the subscriber it was about is dropped as a check that
 * couldn't decide. The call keeps its slot until it really settles, though:
 * it may still hold a database connection. Stalled calls never pile up past
 * the limit. If every slot holds a call that never settles, re-checks wait
 * for one to settle, as they would for a database that answers nobody.
 *
 * The deadline runs from the call's start, not from when it began to wait,
 * so a re-check of many subscribers doesn't time out just by waiting its
 * turn.
 */
export class LiveRecheckSlots {
  private free: number;

  /** The calls waiting for a slot, oldest first: each is handed the next slot given back. */
  private readonly waiting: (() => void)[] = [];

  constructor(
    capacity: number,
    private readonly deadlineMs: number,
  ) {
    this.free = capacity;
  }

  /** Runs `call` in a slot, and answers what it answers, unless it hasn't settled `deadlineMs` after it started. */
  async run<T>(call: () => Promise<T>): Promise<T> {
    await this.take();

    let running: Promise<T>;
    try {
      running = call();
    } catch (error) {
      this.give();
      throw error;
    }

    // The slot comes back when the call settles, deadline or not. The caller sees any rejection through the race.
    void running.then(
      () => this.give(),
      () => this.give(),
    );

    return this.withDeadline(running);
  }

  /** Hands the slot to the oldest call waiting for one, or frees it. */
  private give(): void {
    const next = this.waiting.shift();
    if (next) {
      next();
    } else {
      this.free++;
    }
  }

  /** Takes a free slot, or waits to be handed one. */
  private take(): Promise<void> {
    if (this.free > 0) {
      this.free--;

      return Promise.resolve();
    }

    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private withDeadline<T>(running: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`Live re-check did not answer within ${this.deadlineMs}ms`)),
        this.deadlineMs,
      );
    });

    return Promise.race([running, expiry]).finally(() => clearTimeout(timer));
  }
}
