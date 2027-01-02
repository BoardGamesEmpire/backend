/**
 * How a wait under {@link settleWithin} ended: the work settled, ran out of
 * time, or threw or rejected with `thrown`.
 */
export type BoundedWait =
  | { readonly ended: 'settled' }
  | { readonly ended: 'threw'; readonly thrown: unknown }
  | { readonly ended: 'timed-out' };

export interface SettleWithinOptions {
  /**
   * Whether the bound's timer keeps the process alive. By default it
   * doesn't: a wait for a plugin is no reason to keep a process from
   * exiting. A plugin's separate process keeps its own alive, since there
   * the bound is what lets it finish letting go when a hook hangs (#197).
   */
  readonly keepsProcessAlive?: boolean;
}

/**
 * Runs `work` and waits for it to settle, for at most `boundMs`, and says
 * how the wait ended (#1686, #1355). It never rejects: a throw, at once or as
 * a rejection, is `threw`. The work can't be stopped, only no longer waited
 * for. The timer goes as soon as the wait ends.
 *
 * A plugin's separate process imports this module as well (#197), so it
 * imports nothing.
 */
export async function settleWithin(
  work: () => unknown,
  boundMs: number,
  { keepsProcessAlive = false }: SettleWithinOptions = {},
): Promise<BoundedWait> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outOfTime = new Promise<BoundedWait>((resolve) => {
    timer = setTimeout(() => resolve({ ended: 'timed-out' }), boundMs);

    if (!keepsProcessAlive) {
      timer.unref();
    }
  });

  const running = (async (): Promise<BoundedWait> => {
    try {
      await work();

      return { ended: 'settled' };
    } catch (thrown) {
      return { ended: 'threw', thrown };
    }
  })();

  try {
    return await Promise.race([running, outOfTime]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What a wait under {@link settleWithin} that ran out of time is logged with
 * at warn: the one wording wherever the server runs a plugin's code under a
 * bound (#1686, #1355). `subject` names whose code it is, such as
 * `Plugin 'acme.demo-sink'`, and `doing` what it was doing.
 */
export function timedOutWarning(subject: string, doing: string, boundMs: number): string {
  return `${subject} did not finish ${doing} within ${boundMs} ms; it is no longer waited for`;
}

/**
 * What a dispose hook's wait under {@link settleWithin} is logged with at
 * warn, or `null` when the hook settled (#1686). `subject` names whose hook
 * it is, as for {@link timedOutWarning}, and `describe` reads what it threw.
 */
export function disposeHookWarning(
  subject: string,
  wait: BoundedWait,
  boundMs: number,
  describe: (thrown: unknown) => string,
): string | null {
  switch (wait.ended) {
    case 'settled':
      return null;
    case 'timed-out':
      return timedOutWarning(subject, 'its dispose hook', boundMs);
    case 'threw':
      return `${subject} threw from its dispose hook: ${describe(wait.thrown)}`;
  }
}
