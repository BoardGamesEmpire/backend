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
import { outboundFailure } from './outbound-failure';
import { OutboundDeadlineError } from './request-with-deadline';

describe('outboundFailure (#1097)', () => {
  const dnsFailure = () => new SsrfRejectionError('typo.example.test', 'dns-failure');

  it.each([
    ['a link that does not parse', new InvalidRequestUrlError('x', 'parse-failure'), 'invalid-link'],
    [
      'an address the policy refuses',
      new SsrfRejectionError('internal.example.test', 'private-range', '10.0.0.5'),
      'blocked-by-policy',
    ],
    [
      'a redirect the policy refuses',
      new RedirectToDisallowedTargetError(
        'https://a.test/',
        'https://10.0.0.5/',
        new SsrfRejectionError('10.0.0.5', 'private-range'),
      ),
      'redirect-blocked',
    ],
    [
      'a redirect from https to http',
      new RedirectToDisallowedTargetError(
        'https://a.test/',
        'http://a.test/',
        new RedirectSchemeDowngradeError('a.test'),
      ),
      'redirect-insecure',
    ],
    ['too many redirects', new RedirectLimitExceededError('https://a.test/', 5), 'too-many-redirects'],
  ])('reads %s as a refused link, not a failed download', (_label, err, reason) => {
    expect(outboundFailure(err)).toEqual({ kind: 'link-refused', reason });
  });

  it.each([
    ['a timeout', new RequestTimeoutError('https://a.test/', 1), 'timeout'],
    ['a missed deadline over a whole request', new OutboundDeadlineError(1), 'timeout'],
    ['a network failure', new OutboundNetworkError('https://a.test/', new Error('ECONNRESET')), 'unreachable'],
    ['a host that does not resolve', dnsFailure(), 'unreachable'],
    [
      'a redirect to a host that does not resolve',
      new RedirectToDisallowedTargetError('https://a.test/', 'https://typo.example.test/', dnsFailure()),
      'unreachable',
    ],
  ])('reads %s as a failed download', (_label, err, reason) => {
    expect(outboundFailure(err)).toEqual({ kind: 'download-failed', reason });
  });

  it('carries the limit of a body that was too large', () => {
    expect(outboundFailure(new ResponseTooLargeError('https://a.test/', 1024))).toEqual({
      kind: 'too-large',
      limitBytes: 1024,
    });
  });

  it('leaves anything else to the caller', () => {
    expect(outboundFailure(new Error('ENOSPC'))).toEqual({ kind: 'other' });
    expect(outboundFailure('text')).toEqual({ kind: 'other' });
  });
});
