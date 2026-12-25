import { isPlainJsonObject } from './is-plain-json-object.js';
import type { PluginManifest } from './manifest.types.js';

/** A host a plugin may reach. A null port means 80 and 443 (#1332). */
export interface OutboundHost {
  readonly hostname: string;
  readonly port: number | null;
}

/** One entry of `network.outboundDomains`: a fixed host, or the server setting that holds one (#1293). */
export type OutboundDomainEntry = PluginManifest['network']['outboundDomains'][number];

/** The schema formats a server setting can have when it names a host (#1293). */
export type OutboundSettingFormat = 'hostname' | 'uri';

/**
 * RFC-1035-shaped FQDN: dot-separated labels, alphanumeric with interior
 * hyphens, alphabetic TLD (punycode `xn--` satisfies the label charset).
 * Uppercase, schemes, paths, IP literals and wildcards are all rejected: the
 * server holds a plugin to exact hosts, and a wildcard is a consent-surface
 * change that belongs in an explicit future manifest revision, not in lenient
 * parsing.
 */
const FQDN_PATTERN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:xn--[a-z0-9-]{2,59}|[a-z]{2,63})$/;

const PORT_PATTERN = /^[1-9]\d{0,4}$/;
const MAX_PORT = 65_535;

/**
 * Reads a fixed entry: a bare lowercase FQDN with an optional port, or null
 * for anything else. The IP addresses and short names a home server has are
 * for a server admin to enter in a setting, so an entry can't be one.
 */
export function parseOutboundDomain(entry: string): OutboundHost | null {
  const colon = entry.indexOf(':');
  const hostname = colon === -1 ? entry : entry.slice(0, colon);

  if (!FQDN_PATTERN.test(hostname)) {
    return null;
  }

  if (colon === -1) {
    return { hostname, port: null };
  }

  const port = entry.slice(colon + 1);

  return PORT_PATTERN.test(port) && Number(port) <= MAX_PORT ? { hostname, port: Number(port) } : null;
}

/** The hosts the manifest itself names, as written and in its order. */
export function fixedOutboundDomains(manifest: PluginManifest): readonly string[] {
  return manifest.network.outboundDomains.filter((entry) => typeof entry === 'string');
}

/** The server settings the manifest takes hosts from, in its order (#1293). */
export function outboundDomainSettings(manifest: PluginManifest): readonly string[] {
  return manifest.network.outboundDomains.flatMap((entry) => (typeof entry === 'string' ? [] : [entry.setting]));
}

/**
 * The format of a server setting that can hold a host: a string property of
 * the server settings schema declared as a `uri` or a `hostname`. Null for
 * every other property and for one that isn't there (#1293).
 */
export function outboundSettingFormatOf(manifest: PluginManifest, setting: string): OutboundSettingFormat | null {
  const property = serverSettingOf(manifest, setting);
  const format = property?.['format'];

  return property?.['type'] === 'string' && (format === 'uri' || format === 'hostname') ? format : null;
}

/** The title the server settings schema gives a setting, for a person to know it by; null when it gives none (#1293). */
export function outboundSettingTitleOf(manifest: PluginManifest, setting: string): string | null {
  const title = serverSettingOf(manifest, setting)?.['title'];

  return typeof title === 'string' ? title : null;
}

/** One property of the server settings schema, or null when it isn't there or is no object. */
function serverSettingOf(manifest: PluginManifest, setting: string): Record<string, unknown> | null {
  const properties = manifest.config.server?.schema['properties'];

  if (!isPlainJsonObject(properties) || !Object.hasOwn(properties, setting)) {
    return null;
  }

  const property = properties[setting];

  return isPlainJsonObject(property) ? property : null;
}
