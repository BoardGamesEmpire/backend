import type { Prisma } from '../client';
import { Reach } from '../client';
import {
  acceptedFriendOf,
  friendOfFriendOf,
  REACHES_ADMITTING_FRIENDS,
  withinExtendedNetworkOf,
} from './friendship-conditions';

/**
 * The profiles open to `viewerId`: their own, a `Public` one, and one whose
 * reach admits them as a friend, a friend of a friend or a member of its
 * owner's extended network. A banned user's profile is open to no one else
 * (#1909). A profile outside this is closed to the viewer, who sees its owner's
 * username and nothing under them.
 *
 * It asks about the two people, never about the viewer's permissions. An
 * anonymous user and an API key scoped to collections may read `Public`
 * collection entries and no profile at all, so a route that took the profile
 * permissions for its answer would lose them entries that are open to them.
 * Staff are answered as anyone else is, as `gameListScope` answers them.
 *
 * - Each arm is the condition of the `read:user:profile:*` permission beside
 *   it, and the spec holds the two together.
 * - The `Public` arm has no block veto, because its permission has none.
 *   Whether it should is #988's.
 * - The friends-of-friends and extended network arms keep their reach test
 *   first in an `AND`, for the cost their permissions' comment explains.
 * - `null` is a viewer with no user behind it, such as a plugin: it owns no
 *   profile and has no friends, so only a `Public` one is open to it.
 *
 * A new clause on every call, as `acceptedFriendOf` builds one.
 */
export function profileOpenTo(viewerId: string | null): Prisma.UserProfileWhereInput {
  const open: Prisma.UserProfileWhereInput = { reach: Reach.Public, user: { is: unbanned() } };

  if (viewerId === null) {
    return { OR: [open] };
  }

  return {
    OR: [
      { userId: viewerId },
      open,
      {
        reach: { in: [...REACHES_ADMITTING_FRIENDS] },
        user: { is: { AND: [unbanned(), acceptedFriendOf(viewerId)] } },
      },
      {
        AND: [{ reach: Reach.FriendsOfFriends }, { user: { is: { AND: [unbanned(), friendOfFriendOf(viewerId)] } } }],
      },
      {
        AND: [
          { reach: Reach.ExtendedNetwork },
          { user: { is: { AND: [unbanned(), withinExtendedNetworkOf(viewerId)] } } },
        ],
      },
    ],
  };
}

/**
 * The users whose profile is open to `viewerId` (#1909), for a route addressed
 * under a user to add to its own scope: with the profile closed, everything
 * under that user is too.
 *
 * A user with no profile yet matches. Provisioning writes the profile after
 * signup, detached from it, and until then nothing has been closed.
 */
export function showsProfileTo(viewerId: string | null): Prisma.UserWhereInput {
  return { OR: [{ profile: null }, { profile: { is: profileOpenTo(viewerId) } }] };
}

/** Unbanned as user search reads it: `banned` alone, so a lapsed ban counts until it is lifted (#840). */
function unbanned(): Prisma.UserWhereInput {
  return { banned: false };
}
