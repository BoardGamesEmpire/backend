import {
  InvalidRequestUrlError,
  OutboundNetworkError,
  RedirectLimitExceededError,
  RedirectSchemeDowngradeError,
  RedirectToDisallowedTargetError,
  RequestTimeoutError,
  ResponseTooLargeError,
  SsrfRejectionError,
} from '@bge/secure-http';
import type { PluginArtifactLinkRefusal } from '../artifacts.errors';
import { OutboundDeadlineError } from './request-with-deadline';

/**
 * What a failed outbound request means to a caller that reads a link the
 * server admin named (#1094), shared by the artifact download and the registry
 * client (#1097) so a policy refusal, a timeout and an unresolvable host read
 * the same wherever the server reaches out.
 *
 * - `link-refused`: the outbound HTTP policy or URL parsing refuses the link,
 *   before anything is kept.
 * - `download-failed`: the link was allowed and the remote end or the way
 *   there failed. A host that does not resolve is here, as `unreachable`, not
 *   a refusal, so a mistyped link or a resolver outage does not read as the
 *   policy's doing.
 * - `too-large`: the body passed the caller's byte cap, `limitBytes`.
 * - `other`: not an outbound failure, such as a file-system error on a
 *   destination. The caller lets it propagate as it is.
 */
export type OutboundFailure =
  | { kind: 'download-failed'; reason: 'unreachable' | 'timeout' }
  | { kind: 'link-refused'; reason: PluginArtifactLinkRefusal }
  | { kind: 'other' }
  | { kind: 'too-large'; limitBytes: number };

/**
 * The outbound HTTP policy reports a host that does not resolve (no such name, a
 * resolver that is down, an empty or malformed answer) as a rejection with
 * the reason `dns-failure`, on the first hop or on a redirect's. No rule
 * refused an address there: there was no address to judge.
 */
const unresolvable = (err: unknown): boolean =>
  (err instanceof SsrfRejectionError && err.reason === 'dns-failure') ||
  (err instanceof RedirectToDisallowedTargetError &&
    err.cause instanceof SsrfRejectionError &&
    err.cause.reason === 'dns-failure');

/** Classifies a failure thrown by the outbound HTTP service. */
export const outboundFailure = (err: unknown): OutboundFailure => {
  if (unresolvable(err)) {
    return { kind: 'download-failed', reason: 'unreachable' };
  }

  if (err instanceof InvalidRequestUrlError) {
    return { kind: 'link-refused', reason: 'invalid-link' };
  }

  if (err instanceof SsrfRejectionError) {
    return { kind: 'link-refused', reason: 'blocked-by-policy' };
  }

  if (err instanceof RedirectToDisallowedTargetError) {
    // Refused for every caller whatever the policy's settings say, so it must
    // not read as an address a server admin could allow (#1331).
    const insecure = err.cause instanceof RedirectSchemeDowngradeError;

    return { kind: 'link-refused', reason: insecure ? 'redirect-insecure' : 'redirect-blocked' };
  }

  if (err instanceof RedirectLimitExceededError) {
    return { kind: 'link-refused', reason: 'too-many-redirects' };
  }

  if (err instanceof RequestTimeoutError || err instanceof OutboundDeadlineError) {
    return { kind: 'download-failed', reason: 'timeout' };
  }

  if (err instanceof OutboundNetworkError) {
    return { kind: 'download-failed', reason: 'unreachable' };
  }

  if (err instanceof ResponseTooLargeError) {
    return { kind: 'too-large', limitBytes: err.limitBytes };
  }

  return { kind: 'other' };
};
