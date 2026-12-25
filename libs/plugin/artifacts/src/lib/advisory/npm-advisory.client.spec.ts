import type { SecureHttpService } from '@bge/secure-http';
import {
  OutboundNetworkError,
  RedirectLimitExceededError,
  RedirectSchemeDowngradeError,
  RedirectToDisallowedTargetError,
  RequestTimeoutError,
  ResponseTooLargeError,
  SsrfRejectionError,
} from '@bge/secure-http';
import { Logger } from '@nestjs/common';
import { NPM_ADVISORY_TIMEOUT_MS, NPM_ADVISORY_URL, NpmAdvisoryClient } from './npm-advisory.client';

describe('NpmAdvisoryClient (#1095)', () => {
  const packages = new Map([['lodash', ['4.17.15']]]);
  const ADVISORY = {
    id: 1,
    url: 'https://github.com/advisories/GHSA-x',
    title: 'T',
    severity: 'high',
    vulnerable_versions: '<4.17.21',
  };

  let http: { request: jest.Mock };
  let warn: jest.SpyInstance;
  let client: NpmAdvisoryClient;

  const answer = (body: unknown, status = 200) => ({ status, body });

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    http = { request: jest.fn().mockResolvedValue(answer({ lodash: [ADVISORY] })) };
    client = new NpmAdvisoryClient(http as unknown as SecureHttpService);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('posts the names and versions, and nothing else, to npm (#1095)', async () => {
    await client.lookUp(packages);

    expect(http.request).toHaveBeenCalledTimes(1);
    const [url, options] = http.request.mock.calls[0];
    expect(url).toBe(NPM_ADVISORY_URL);
    expect(options).toMatchObject({ method: 'POST', responseType: 'json' });
    expect(options).not.toHaveProperty('headers');
    // A Map stringifies to {}, which npm would answer with no advisories.
    expect(JSON.stringify(options.body)).toBe('{"lodash":["4.17.15"]}');
  });

  it('follows no redirect, which can turn the post into a get with no packages in it (#1095)', async () => {
    await client.lookUp(packages);

    expect(http.request.mock.calls[0][1]).toMatchObject({ maxRedirects: 0 });
  });

  it('answers the findings for the locked versions (#1095)', async () => {
    await expect(client.lookUp(packages)).resolves.toEqual({
      outcome: 'Checked',
      findings: [
        {
          advisoryUrl: ADVISORY.url,
          packageName: 'lodash',
          severity: 'high',
          title: 'T',
          version: '4.17.15',
        },
      ],
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers Checked with no findings when npm has none (#1095)', async () => {
    http.request.mockResolvedValue(answer({}));

    await expect(client.lookUp(packages)).resolves.toEqual({ outcome: 'Checked', findings: [] });
  });

  const failed = (failure: string, upstreamStatus: number | null = null) => ({
    outcome: 'Failed',
    failure,
    upstreamStatus,
  });

  const redirected = new RedirectToDisallowedTargetError(
    NPM_ADVISORY_URL,
    'https://10.0.0.5/',
    new SsrfRejectionError('10.0.0.5', 'private-range'),
  );

  // No setting of the policy allows it, so the check must not blame the policy (#1331).
  const downgraded = new RedirectToDisallowedTargetError(
    NPM_ADVISORY_URL,
    'http://registry.npmjs.org/',
    new RedirectSchemeDowngradeError('registry.npmjs.org'),
  );

  it.each([
    ['a policy refusal', new SsrfRejectionError('registry.npmjs.org', 'private-range', '10.0.0.5'), 'BlockedByPolicy'],
    ['a refused redirect', redirected, 'BlockedByPolicy'],
    ['a redirect from https to http', downgraded, 'Unreachable'],
    ['a host that does not resolve', new SsrfRejectionError('registry.npmjs.org', 'dns-failure'), 'Unreachable'],
    ['a network failure', new OutboundNetworkError(NPM_ADVISORY_URL, new Error('ECONNRESET')), 'Unreachable'],
    ['a redirect', new RedirectLimitExceededError(NPM_ADVISORY_URL, 0), 'Unreachable'],
    ['a timeout', new RequestTimeoutError(NPM_ADVISORY_URL, NPM_ADVISORY_TIMEOUT_MS), 'Timeout'],
    ['an answer too large', new ResponseTooLargeError(NPM_ADVISORY_URL, 1024), 'MalformedAnswer'],
  ])('fails the check on %s (#1095)', async (_label, err, failure) => {
    http.request.mockRejectedValue(err);

    await expect(client.lookUp(packages)).resolves.toEqual(failed(failure));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toHaveLength(1);
    expect(warn.mock.calls[0][0]).toContain(failure);
    expect(warn.mock.calls[0][0]).toContain((err as Error).message);
    expect(warn.mock.calls[0][0]).not.toContain('lodash');
  });

  it('fails the check as a timeout when the request never settles (#1095)', async () => {
    jest.useFakeTimers();
    http.request.mockReturnValue(new Promise(() => undefined));
    const result = client.lookUp(packages);

    await jest.advanceTimersByTimeAsync(NPM_ADVISORY_TIMEOUT_MS);

    await expect(result).resolves.toEqual(failed('Timeout'));
  });

  it.each([503, 413])('fails the check with the status when npm answers %i (#1095)', async (status) => {
    // A body on a refusal is never read as an answer.
    http.request.mockResolvedValue(answer({}, status));

    await expect(client.lookUp(packages)).resolves.toEqual(failed('UpstreamStatus', status));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(String(status)));
  });

  it.each([
    ['an empty or unparsable body', null],
    ['a web page', '<html></html>'],
    ['an advisory it cannot read', { lodash: [{ ...ADVISORY, severity: 'severe' }] }],
  ])('fails the check as malformed on %s (#1095)', async (_label, body) => {
    http.request.mockResolvedValue(answer(body));

    await expect(client.lookUp(packages)).resolves.toEqual(failed('MalformedAnswer'));
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('puts a range it cannot read into the warning, so the failure can be traced (#1095)', async () => {
    http.request.mockResolvedValue(answer({ lodash: [{ ...ADVISORY, vulnerable_versions: '<1.0.0 || nonsense' }] }));

    await expect(client.lookUp(packages)).resolves.toEqual(failed('MalformedAnswer'));

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]).toHaveLength(1);
    expect(warn.mock.calls[0][0]).toContain('"<1.0.0 || nonsense"');
    expect(warn.mock.calls[0][0]).not.toContain('lodash');
  });

  it('an error that is not an outbound failure propagates (#1095)', async () => {
    const bug = new TypeError('cannot read properties of undefined');
    http.request.mockRejectedValue(bug);

    await expect(client.lookUp(packages)).rejects.toBe(bug);
  });
});
