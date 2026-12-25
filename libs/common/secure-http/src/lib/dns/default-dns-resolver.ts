import { Injectable } from '@nestjs/common';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { IpFamily } from '../ip';
import type { DnsResolver, ResolvedAddress } from './dns-resolver.interface';
import { DnsResolutionError } from './dns-resolver.interface';

/**
 * Default `DnsResolver` implementation backed by `dns.promises.lookup`.
 *
 * Configured with `{ all: true, verbatim: true }`:
 *   - `all`     — return every A and AAAA record, not just one. The
 *                 multi-record-reject rule in `IpPolicyService` needs to
 *                 see them all.
 *   - `verbatim`— preserve the order returned by the OS resolver. Without
 *                 this, Node sorts IPv4 ahead of IPv6, which can mask
 *                 ordering bugs in tests.
 *
 * Goes through `getaddrinfo` rather than `dns.resolve4`/`resolve6` for
 * `/etc/hosts` and NSS support — admins on self-hosted setups commonly
 * map internal hostnames there, and that should keep working.
 *
 * An IP address answers as itself, without a lookup. An IPv6 one arrives in
 * the brackets `URL.hostname` keeps, which `lookup` takes for a name that
 * doesn't exist (#1293).
 */
@Injectable()
export class DefaultDnsResolver implements DnsResolver {
  async resolveAll(hostname: string): Promise<ResolvedAddress[]> {
    const literal = hostname.replace(/^\[(.*)\]$/, '$1');
    const family = isIP(literal);

    if (family === 4 || family === 6) {
      return [{ address: literal, family }];
    }

    try {
      const addresses = await lookup(hostname, { all: true, verbatim: true });
      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- Node types an address family as `number`; `lookup` returns only 4 or 6 (#1321)
      return addresses.map((a) => ({ address: a.address, family: a.family as IpFamily }));
    } catch (err) {
      throw new DnsResolutionError(hostname, err instanceof Error ? err : new Error(String(err)));
    }
  }
}
