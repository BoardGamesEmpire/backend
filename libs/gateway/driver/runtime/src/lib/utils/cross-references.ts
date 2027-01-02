import type { Upstream } from '@bge/database';
import type * as proto from '@boardgamesempire/proto-gateway';
import { toStoredUpstream } from './stored-enums';

/** An item's id at another upstream, as the server stores it (#927). */
export interface StoredCrossReference {
  /** In the form that upstream's external IDs take. */
  itemId: string;

  upstream: Upstream;
}

/**
 * The cross-references a DataGateway sent, as the server stores them (#927).
 * Ids are trimmed. Unknown upstreams and blank ids are left out; each is kept
 * once, in the order sent.
 */
export function toStoredCrossReferences(sent: readonly proto.CrossReference[] | undefined): StoredCrossReference[] {
  const kept = new Map<string, StoredCrossReference>();

  for (const { id, upstream: sentUpstream } of sent ?? []) {
    const upstream = toStoredUpstream(sentUpstream);
    // gRPC leaves an empty string out of the message, so an id the type promises
    // can still be missing.
    const itemId = id?.trim();
    if (upstream === undefined || !itemId) {
      continue;
    }

    const key = `${upstream}:${itemId}`;
    if (!kept.has(key)) {
      kept.set(key, { itemId, upstream });
    }
  }

  return [...kept.values()];
}
