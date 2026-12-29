import { acceptedFriendOf, friendOfFriendOf, PERMISSION_CATALOG, Reach, withinExtendedNetworkOf } from '@bge/database';
import { productListScope } from './product-list-scope';

/**
 * The set a collection read of products is about, pinned here once: the
 * services that compose it assert that they pass it through (#1574).
 */
describe('productListScope', () => {
  it("declares the live Public products, the acting user's own, a friend's that reach friends, a friend of a friend's that reach friends of friends, and their extended network's that reach it", () => {
    expect(productListScope('u-1')).toEqual({
      deletedAt: null,
      OR: [
        { reach: Reach.Public },
        { createdById: 'u-1' },
        {
          reach: { in: ['Friends', 'FriendsOfFriends', 'ExtendedNetwork', 'Public'] },
          createdBy: { is: acceptedFriendOf('u-1') },
        },
        { AND: [{ reach: Reach.FriendsOfFriends }, { createdBy: { is: friendOfFriendOf('u-1') } }] },
        { AND: [{ reach: Reach.ExtendedNetwork }, { createdBy: { is: withinExtendedNetworkOf('u-1') } }] },
      ],
    });
  });

  // Built for the permission catalog's own placeholder, each branch, with the scope's
  // `deletedAt`, is the rule `User` reads that set by. A rule the list stops
  // following fails here, rather than leaving a product a user can read by id
  // but not find.
  it.each([
    ['the Public products', 'read:product:public', 0],
    ["the acting user's own", 'read:product', 1],
    ["a friend's that reach friends", 'read:product:friends', 2],
    ["a friend of a friend's that reach friends of friends", 'read:product:friends-of-friends', 3],
    ["their extended network's that reach it", 'read:product:extended-network', 4],
  ])('declares %s exactly as %s reads them', (_set, slug, branch) => {
    const { deletedAt, OR } = productListScope('{{ user.id }}');

    expect({ deletedAt, ...OR?.[branch] }).toStrictEqual(
      PERMISSION_CATALOG.find((entry) => entry.slug === slug)?.conditions,
    );
  });
});
