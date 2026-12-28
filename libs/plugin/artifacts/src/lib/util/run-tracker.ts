/**
 * The runs of a background task that are in flight, so shutdown can stop new
 * work and wait a bounded time for what is running (#1094).
 */
export class RunTracker {
  private readonly running = new Set<Promise<unknown>>();
  private stopRequested = false;

  get busy(): boolean {
    return this.running.size > 0;
  }

  /** Set once {@link stop} is called: no new work starts, and a run in flight takes on no more. */
  get stopping(): boolean {
    return this.stopRequested;
  }

  async track<T>(run: Promise<T>): Promise<T> {
    this.running.add(run);

    try {
      return await run;
    } finally {
      this.running.delete(run);
    }
  }

  /**
   * Waits for the runs in flight for up to `waitMs`. `abandoned` means one was
   * still running then. The timer is unreferenced, so it never keeps the
   * process alive by itself.
   */
  async stop(waitMs: number): Promise<'abandoned' | 'finished'> {
    this.stopRequested = true;

    if (!this.busy) {
      return 'finished';
    }

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'abandoned'>((resolve) => {
      timer = setTimeout(() => resolve('abandoned'), waitMs);
      timer.unref();
    });

    try {
      return await Promise.race([Promise.allSettled(this.running).then(() => 'finished' as const), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}
