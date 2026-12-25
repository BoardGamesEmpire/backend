import { createHash } from 'node:crypto';

/**
 * A cache key's part for text a request sends, such as a query or an external
 * ID: its SHA-256, so the key is no longer however long the text is, and a
 * colon in it can't run it into the next part. Text that wasn't sent, or is
 * empty, leaves the part empty, which no hash is (#1969).
 */
export function hashedKeyPart(text: string | undefined): string {
  return text ? createHash('sha256').update(text).digest('hex') : '';
}
