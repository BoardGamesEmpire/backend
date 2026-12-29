import type { Prisma } from '@bge/database';
import {
  acceptedFriendOf,
  friendOfFriendOf,
  Reach,
  REACHES_ADMITTING_FRIENDS,
  withinExtendedNetworkOf,
} from '@bge/database';

/**
 * The set a collection read of products is about: the live Public products, the
 * acting user's own whatever their reach, a friend's that reach their friends,
 * a friend of a friend's that reach friends of friends, and those of the acting
 * user's extended network that reach it. It is `gameListScope` without the
 * shared arm, since a product can't be shared yet (#2038), and it is one rule
 * for every role for the same reasons (#1574). A block between the acting user
 * and the creator keeps the friends', friends of friends' and extended
 * network's products out. A version's reach and creator are its parent's, so a
 * caller that lists products alone adds `parentId: null` itself.
 */
export function productListScope(subjectId: string): Prisma.ProductWhereInput {
  return {
    deletedAt: null,
    OR: [
      { reach: Reach.Public },
      { createdById: subjectId },
      { reach: { in: [...REACHES_ADMITTING_FRIENDS] }, createdBy: { is: acceptedFriendOf(subjectId) } },
      { AND: [{ reach: Reach.FriendsOfFriends }, { createdBy: { is: friendOfFriendOf(subjectId) } }] },
      { AND: [{ reach: Reach.ExtendedNetwork }, { createdBy: { is: withinExtendedNetworkOf(subjectId) } }] },
    ],
  };
}
