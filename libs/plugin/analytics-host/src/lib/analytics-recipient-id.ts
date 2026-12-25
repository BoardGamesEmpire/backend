import { createHash } from 'node:crypto';

/**
 * The id a client records a user's consent against (#49): the first 32 hex
 * characters of the SHA-256 of the plugin's slug and the hosts it sends to.
 * Pointing a sink somewhere else, another port included, gives it a new id, so
 * users are asked again, and the id doesn't reveal the hosts. The hosts'
 * order, case and repeats don't count.
 *
 * The privacy policy address is left out on purpose: a moved or corrected
 * address is still the same recipient, and must not ask everyone for consent
 * again.
 */
export function analyticsRecipientId(slug: string, hosts: readonly string[]): string {
  const canonical = [...new Set(hosts.map((host) => host.toLowerCase()))].sort();

  return createHash('sha256')
    .update(JSON.stringify([slug, canonical]))
    .digest('hex')
    .slice(0, 32);
}
