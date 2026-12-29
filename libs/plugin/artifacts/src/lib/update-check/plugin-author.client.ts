import { SecureHttpService } from '@bge/secure-http';
import { quoteUntrustedText } from '@boardgamesempire/plugin-analysis';
import type { ChannelReleases, PluginReleaseChannelValue } from '@boardgamesempire/plugin-manifest';
import { parseUpdateCheckAnswer } from '@boardgamesempire/plugin-manifest';
import { Injectable, Logger } from '@nestjs/common';
import { describeCause } from '../receive/describe-thrown';
import { outboundFailure } from '../receive/outbound-failure';
import { requestWithDeadline } from '../receive/request-with-deadline';
import { PLUGIN_REGISTRY_FETCH_TIMEOUT_MS } from '../registry/plugin-registry.client';
import { warnEach } from '../util/warn-each';
import { unreadableChannels } from './unreadable-channels';

/** What a plugin author's `updateCheck` address answered, or why it couldn't be asked (#1099). */
export type PluginAuthorAnswer =
  | {
      readonly kind: 'read';
      readonly releases: ChannelReleases;

      /** The release channels whose release the answer had and the server couldn't read. */
      readonly unreadable: readonly PluginReleaseChannelValue[];
    }
  | {
      readonly kind: 'failed';
      readonly problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED' | 'PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE';
    };

const UNREACHABLE = { kind: 'failed', problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_UNREACHABLE' } as const;

/** The port a URL means: its own, or its scheme's. */
const portOf = ({ port, protocol }: URL): number => (port === '' ? (protocol === 'https:' ? 443 : 80) : Number(port));

/**
 * Asks a plugin author's `updateCheck` address for newer releases (#1099). One
 * GET through the outbound HTTP policy, carrying nothing about this server: no
 * header, query or body of its own. The address is never logged, since it can
 * hold a token.
 *
 * A redirect is followed only to the same host and port: a manifest that names
 * another waits for a server admin's approval, so the author can't move the
 * check there without one.
 */
@Injectable()
export class PluginAuthorClient {
  private readonly logger = new Logger(PluginAuthorClient.name);

  constructor(private readonly http: SecureHttpService) {}

  /** `slug` is the plugin's, to name it in the log. */
  async ask(url: string, slug: string): Promise<PluginAuthorAnswer> {
    const named = new URL(url);
    const allowHost = (hostname: string, port: number): boolean =>
      hostname === named.hostname && port === portOf(named);
    let response: { readonly body: unknown; readonly status: number };

    try {
      response = await requestWithDeadline(
        this.http,
        url,
        { allowHost, responseType: 'json' },
        PLUGIN_REGISTRY_FETCH_TIMEOUT_MS,
      );
    } catch (err) {
      if (outboundFailure(err).kind === 'other') {
        throw err;
      }

      this.logger.warn(`Plugin '${slug}': its author's update address could not be reached: ${describeCause(err)}`);

      return UNREACHABLE;
    }

    if (response.status < 200 || response.status >= 300) {
      this.logger.warn(`Plugin '${slug}': its author's update address answered with status ${response.status}`);

      return UNREACHABLE;
    }

    // The service decodes a body it cannot parse, and an empty one, as null.
    const parsed = parseUpdateCheckAnswer(response.body);

    if (parsed.kind === 'malformed') {
      // An issue names fixed reasons only, never the answer's own text.
      this.logger.warn(
        `Plugin '${slug}': its author's update address sent an answer the server cannot read: ${parsed.issues.join('; ')}`,
      );

      return { kind: 'failed', problem: 'PLUGIN_UPDATE_CHECK_AUTHOR_MALFORMED' };
    }

    warnEach(
      this.logger,
      parsed.skipped,
      (skip) =>
        `Plugin '${slug}': skipped the release its author's update address gave for ${quoteUntrustedText(skip.channel)}: ${skip.reason}`,
      (count) => `Plugin '${slug}': skipped ${count} more releases its author's update address gave`,
    );

    return { kind: 'read', releases: parsed.releases, unreadable: unreadableChannels(parsed.skipped) };
  }
}
