/**
 * The port a request to an http or https URL connects to: the one the URL
 * names, or its scheme's own (#1332). `URL.port` is empty for a scheme's own
 * port, written out or not.
 *
 * Every host rule that knows ports asks here, so a caller's own check of a URL
 * agrees with the port the outbound HTTP service gives its rule.
 */
export function requestPort(url: URL): number {
  if (url.port !== '') {
    return Number(url.port);
  }

  return url.protocol === 'https:' ? 443 : 80;
}
