import type { SafeHttpRequestOptions, SafeHttpResponse, SecureHttpService } from '@bge/secure-http';

/** A request that did not finish by the one deadline over all of it. `outboundFailure` reads it as a timeout. */
export class OutboundDeadlineError extends Error {
  constructor(
    readonly deadlineMs: number,
    options?: ErrorOptions,
  ) {
    super(`The request did not finish within ${deadlineMs} ms`, options);
    this.name = 'OutboundDeadlineError';
  }
}

/**
 * One outbound request held to one deadline over the whole of it, from the
 * first address lookup to the last byte of the answer, however many redirects
 * it follows (#1097, #1095).
 */
export const requestWithDeadline = <T>(
  http: SecureHttpService,
  url: string,
  options: Omit<SafeHttpRequestOptions, 'signal' | 'timeoutMs'>,
  deadlineMs: number,
): Promise<SafeHttpResponse<T>> => {
  // The service's timeoutMs limits each hop on its own, and its address
  // lookup does not observe the abort signal. Race the request against one
  // deadline covering the whole of it while still aborting the signal to
  // cancel in-flight HTTP work. A timer rather than AbortSignal.timeout, so
  // tests can drive it (#1097).
  const deadline = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      deadline.abort();
      reject(new OutboundDeadlineError(deadlineMs, { cause: deadline.signal.reason }));
    }, deadlineMs);
  });
  const request = http
    .request<T>(url, { ...options, timeoutMs: deadlineMs, signal: deadline.signal })
    .catch((err: unknown) => {
      // The service reports only its own per-hop timer as a timeout; an abort
      // of this deadline comes through as whatever the hop threw.
      throw deadline.signal.aborted ? new OutboundDeadlineError(deadlineMs, { cause: err }) : err;
    });
  // If the deadline wins while a DNS lookup is still pending, keep its
  // eventual rejection from becoming unhandled.
  void request.catch(() => undefined);

  return Promise.race([request, timedOut]).finally(() => clearTimeout(timer));
};
