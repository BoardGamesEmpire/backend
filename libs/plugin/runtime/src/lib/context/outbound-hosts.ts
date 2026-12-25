import { canonicalHostname } from '@bge/secure-http';
import type { OutboundHost, OutboundSettingFormat, PluginManifest } from '@boardgamesempire/plugin-manifest';
import { outboundSettingFormatOf, parseOutboundDomain } from '@boardgamesempire/plugin-manifest';

/**
 * Every host a plugin may reach now: the fixed ones of its plugin manifest and
 * those the server's settings hold, in manifest order and without repeats
 * (#1293). Its HTTP client, the settings read and the analytics recipients all
 * ask here, so none can take a host for allowed that another refuses.
 *
 * Only a stored value counts. A setting that is missing or holds no usable
 * host adds nothing, and its schema's `default` is never read: a server admin
 * would have opened a host without entering it.
 */
export function outboundHostsOf(
  manifest: PluginManifest,
  serverSettings: Readonly<Record<string, unknown>>,
): readonly OutboundHost[] {
  const hosts = new Map<string, OutboundHost>();

  for (const entry of manifest.network.outboundDomains) {
    const host =
      typeof entry === 'string'
        ? parseOutboundDomain(entry)
        : hostOfNamedSetting(manifest, serverSettings, entry.setting);

    if (host !== null) {
      hosts.set(formatOutboundHost(host), host);
    }
  }

  return [...hosts.values()];
}

function hostOfNamedSetting(
  manifest: PluginManifest,
  serverSettings: Readonly<Record<string, unknown>>,
  setting: string,
): OutboundHost | null {
  const format = outboundSettingFormatOf(manifest, setting);

  return format === null || !Object.hasOwn(serverSettings, setting)
    ? null
    : outboundHostOfSetting(serverSettings[setting], format);
}

/**
 * The host a setting's value names, or null when it names none the server
 * could connect to over http or https (#1293). The hostname is the URL
 * parser's own form, so the host allowed is the one a request really goes to:
 * `2130706433` is `127.0.0.1`, for the outbound HTTP policy to judge.
 */
export function outboundHostOfSetting(value: unknown, format: OutboundSettingFormat): OutboundHost | null {
  if (typeof value !== 'string') {
    return null;
  }

  return format === 'uri' ? hostOfAddress(value) : hostOfName(value);
}

/** `host`, or `host:port` when the entry or setting names a port. */
export function formatOutboundHost({ hostname, port }: OutboundHost): string {
  return port === null ? hostname : `${hostname}:${port}`;
}

/** Whether one of `hosts` covers a request to `hostname` on `port`. A host with no port covers 80 and 443 (#1332). */
export function isOutboundHostAllowed(hosts: readonly OutboundHost[], hostname: string, port: number): boolean {
  const asked = canonicalHostname(hostname);

  return hosts.some(
    (host) => host.hostname === asked && (host.port === null ? port === 80 || port === 443 : host.port === port),
  );
}

const HTTP_SCHEME_PATTERN = /^http(s?):/i;

function hostOfAddress(value: string): OutboundHost | null {
  const scheme = HTTP_SCHEME_PATTERN.exec(value);

  if (scheme === null || !URL.canParse(value)) {
    return null;
  }

  const url = new URL(value);

  // The parser drops a scheme's own port, written out or not, and an address
  // that names a port allows only that one (#1332). Under the other scheme the
  // same port isn't the default, so there it shows. A search of the text would
  // also find a `:443` in a password, a path or an IPv6 address.
  const otherScheme = scheme[1] === '' ? 'https:' : 'http:';
  const port = url.port || new URL(value.replace(HTTP_SCHEME_PATTERN, otherScheme)).port;

  return hostOf(url.hostname, port === '' ? null : Number(port));
}

/** Letters, digits, dots and hyphens: what a hostname or an IPv4 address is written with. */
const BARE_HOSTNAME_PATTERN = /^[a-z0-9.-]+$/i;

/**
 * Judged as written before it is parsed: the parser would drop a default port,
 * an empty path, query, fragment or user name, and any tab, and take each for
 * a plain name.
 */
function hostOfName(value: string): OutboundHost | null {
  const address = `http://${value}`;

  return BARE_HOSTNAME_PATTERN.test(value) && URL.canParse(address) ? hostOf(new URL(address).hostname, null) : null;
}

/**
 * The URL parser and a schema's `uri` both admit port 0 and a name with an
 * empty label (`..`, `a..b`). Nothing can connect to the one or look up the
 * other, so neither is a host.
 */
function hostOf(hostname: string, port: number | null): OutboundHost | null {
  const canonical = canonicalHostname(hostname);

  return port === 0 || canonical.split('.').includes('') ? null : { hostname: canonical, port };
}
