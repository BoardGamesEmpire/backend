import type { ParsedIp } from './ip';
import { parseIp } from './ip';

/** `64:ff9b::/96`, the NAT64 prefix every network shares (RFC 6052), without its trailing zeros. */
const NAT64_PREFIX = [0x00, 0x64, 0xff, 0x9b];

/** `2002::/16`, 6to4 (RFC 3056). */
const SIX_TO_FOUR_PREFIX = [0x20, 0x02];

/**
 * The IPv4 address an IPv6 one carries, or null when it carries none (#1293).
 * A NAT64 gateway, a 6to4 relay or an IPv4-compatible route (`::/96`) sends
 * the connection on to that address, so a rule about it must hold for the
 * IPv6 form as well.
 *
 * Apart from `parseIp`, which reads `::ffff:10.0.0.1` as plain IPv4: that is
 * the same address written another way, while these stay IPv6 on the wire.
 */
export function carriedIpv4(ip: ParsedIp): ParsedIp | null {
  if (ip.family !== 6) {
    return null;
  }

  if (startsWith(ip.bytes, SIX_TO_FOUR_PREFIX)) {
    return ipv4At(ip.bytes, 2);
  }

  if (startsWith(ip.bytes, NAT64_PREFIX) && isZero(ip.bytes, 4, 12)) {
    return ipv4At(ip.bytes, 12);
  }

  // `::` and `::1` fall in `::/96` but are addresses of their own.
  const isOwnAddress = isZero(ip.bytes, 12, 15) && ip.bytes[15] <= 1;

  return isZero(ip.bytes, 0, 12) && !isOwnAddress ? ipv4At(ip.bytes, 12) : null;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

function isZero(bytes: Uint8Array, from: number, to: number): boolean {
  return bytes.subarray(from, to).every((byte) => byte === 0);
}

function ipv4At(bytes: Uint8Array, start: number): ParsedIp | null {
  return parseIp(bytes.subarray(start, start + 4).join('.'));
}
