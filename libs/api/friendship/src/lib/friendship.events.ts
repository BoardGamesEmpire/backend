import { MutationEvent } from '@bge/actor-context';
import type { Friendship } from '@bge/database';
import { ResourceType } from '@bge/database';

/**
 * Domain mutation events for friendships (#1649).
 *
 * Payloads carry ROW STATE only; the acting actor, source and correlationId
 * live in CLS and are read at handle time by `AuditPersistenceListener`, never
 * on the payload. Every event here is audited by default.
 */

/**
 * EventEmitter2 names for friendships: the INTERNAL domain-event names (audit
 * and in-process listeners), not webhook wire names.
 */
export enum FriendshipEvents {
  Requested = 'friendship.requested',
  Responded = 'friendship.responded',
  Removed = 'friendship.removed',
}

/**
 * The columns a friendship event carries. The request's `message` is left out,
 * so the requester's words to the addressee never reach the audit log (#1649).
 */
export type FriendshipSnapshot = Pick<Friendship, 'id' | 'requesterId' | 'addresseeId' | 'status' | 'respondedAt'>;

/**
 * Exactly the {@link FriendshipSnapshot} columns of a row, whatever else it
 * holds: a row read with its participants, or one with its `message`, gives
 * back only these five (#1649).
 */
export function friendshipSnapshot({ id, requesterId, addresseeId, status, respondedAt }: FriendshipSnapshot) {
  return { id, requesterId, addresseeId, status, respondedAt } satisfies FriendshipSnapshot;
}

/**
 * Emitted once a friend request is written. `before` is null for a first
 * request between the two users, and the declined or withdrawn row the
 * request turned back into a Pending one otherwise: a repeat request keeps
 * the friendship's id.
 *
 * `writtenAt` is the row's `updatedAt` as this request wrote it. Every write
 * to the row stamps it anew, so it tells this request from a later one asked
 * on the same row, which the snapshot can't: both are Pending from the same
 * requester. It sits beside the snapshot, not in it, so the audit record
 * stays free of timestamps (#1649).
 */
export class FriendRequestedEvent extends MutationEvent<FriendshipSnapshot> {
  static readonly eventName = FriendshipEvents.Requested;
  declare readonly before: FriendshipSnapshot | null;
  declare readonly after: FriendshipSnapshot;
  readonly subject = ResourceType.Friendship;
  readonly subjectId: string;

  constructor(
    before: FriendshipSnapshot | null,
    after: FriendshipSnapshot,
    initiatedAt: Date,
    readonly writtenAt: Date,
  ) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * Emitted once an answer to a friendship is written: an accept, a decline, a
 * withdrawal or a block. `before` is the row as the service read it, and
 * `after` the row as written. A block reorients the row so the blocker is its
 * requester, so `before` names who asked whom.
 */
export class FriendshipRespondedEvent extends MutationEvent<FriendshipSnapshot> {
  static readonly eventName = FriendshipEvents.Responded;
  declare readonly before: FriendshipSnapshot;
  declare readonly after: FriendshipSnapshot;
  readonly subject = ResourceType.Friendship;
  readonly subjectId: string;

  constructor(before: FriendshipSnapshot, after: FriendshipSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/** Emitted once a friendship row is deleted: an unfriend, an unblock or a removed request. */
export class FriendshipRemovedEvent extends MutationEvent<FriendshipSnapshot> {
  static readonly eventName = FriendshipEvents.Removed;
  declare readonly before: FriendshipSnapshot;
  declare readonly after: null;
  readonly subject = ResourceType.Friendship;
  readonly subjectId: string;

  constructor(before: FriendshipSnapshot, initiatedAt: Date) {
    super(before, null, initiatedAt);
    this.subjectId = before.id;
  }
}
