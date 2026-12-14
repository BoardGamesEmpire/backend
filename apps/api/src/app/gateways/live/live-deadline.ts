/** What {@link withDeadline} rejects with: the call it waited on had not answered by its deadline. */
export class LiveDeadlineMissed extends Error {}

/**
 * Answers what `running` answers, unless it hasn't settled `deadlineMs` from
 * now: then it rejects with {@link LiveDeadlineMissed}, saying `what` did not
 * answer in time (#1534, #1537). It stops the wait, not the call: `running`
 * goes on until it settles on its own, and the caller decides what an
 * unfinished call may still hold.
 */
export function withDeadline<T>(running: Promise<T>, deadlineMs: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new LiveDeadlineMissed(`${what} did not answer within ${deadlineMs}ms`)),
      deadlineMs,
    );
  });

  return Promise.race([running, expiry]).finally(() => clearTimeout(timer));
}
