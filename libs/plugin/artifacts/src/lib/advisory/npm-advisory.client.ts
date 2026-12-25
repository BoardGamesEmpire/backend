import { describeThrown } from '@bge/logger';
import { SecureHttpService } from '@bge/secure-http';
import type { AdvisoryFailure, AdvisoryFinding, LockedPackages } from '@boardgamesempire/plugin-analysis';
import { matchAdvisories } from '@boardgamesempire/plugin-analysis';
import { Injectable, Logger } from '@nestjs/common';
import { outboundFailure } from '../receive/outbound-failure';
import { requestWithDeadline } from '../receive/request-with-deadline';

/** npm's bulk advisory endpoint, which answers without a sign-in (#1095). */
export const NPM_ADVISORY_URL = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';

/** One limit for the whole look-up, so a post still answers when npm never does (#1095). */
export const NPM_ADVISORY_TIMEOUT_MS = 30_000;

/** What an advisory check came to. Only `Checked` has findings, and empty findings mean npm had none (#1095). */
export type AdvisoryCheckResult =
  | { readonly findings: readonly AdvisoryFinding[]; readonly outcome: 'Checked' }
  | { readonly outcome: 'NoLockfile' | 'NothingToCheck' }
  | { readonly failure: AdvisoryFailure; readonly outcome: 'Failed'; readonly upstreamStatus: number | null };

/**
 * What a thrown request means for the check, or null when it is not an
 * outbound failure: that is a bug, and must not read as npm being down. The
 * reason decides, not the kind: `outboundFailure` files a redirect limit and a
 * redirect from https to http under a refused link, and no setting of the
 * policy would allow either.
 */
const failureOf = (err: unknown): AdvisoryFailure | null => {
  const failure = outboundFailure(err);

  switch (failure.kind) {
    case 'download-failed':
      return failure.reason === 'timeout' ? 'Timeout' : 'Unreachable';

    case 'link-refused':
      return failure.reason === 'blocked-by-policy' || failure.reason === 'redirect-blocked'
        ? 'BlockedByPolicy'
        : 'Unreachable';

    case 'too-large':
      return 'MalformedAnswer';

    case 'other':
      return null;
  }
};

/**
 * Looks locked packages up in npm's advisory database (#1095). One request,
 * through the outbound HTTP policy, holding names and versions and nothing
 * else. Every way of not getting a readable answer is a `Failed` result with
 * its reason, and one warning; no package name is logged.
 */
@Injectable()
export class NpmAdvisoryClient {
  private readonly logger = new Logger(NpmAdvisoryClient.name);

  constructor(private readonly http: SecureHttpService) {}

  async lookUp(packages: LockedPackages): Promise<AdvisoryCheckResult> {
    let response: { body: unknown; status: number };

    try {
      response = await requestWithDeadline(
        this.http,
        NPM_ADVISORY_URL,
        {
          method: 'POST',
          // A Map stringifies to {}, which npm would answer with no advisories.
          body: Object.fromEntries(packages),
          responseType: 'json',
          // A 301, 302 or 303 turns the post into a get with no body, whose
          // answer says nothing about these packages.
          maxRedirects: 0,
        },
        NPM_ADVISORY_TIMEOUT_MS,
      );
    } catch (err) {
      const failure = failureOf(err);
      if (failure === null) {
        throw err;
      }

      return this.failed(failure, describeThrown(err));
    }

    if (response.status < 200 || response.status >= 300) {
      return this.failed('UpstreamStatus', `npm answered ${response.status}`, response.status);
    }

    // The service decodes a body it cannot parse, and an empty one, as null.
    const match = matchAdvisories(packages, response.body);
    if (match.kind === 'malformed') {
      return this.failed('MalformedAnswer', match.detail);
    }

    return { outcome: 'Checked', findings: match.findings };
  }

  private failed(failure: AdvisoryFailure, detail: string, upstreamStatus: number | null = null): AdvisoryCheckResult {
    this.logger.warn(`The advisory check failed (${failure}): ${detail}`);

    return { outcome: 'Failed', failure, upstreamStatus };
  }
}
