import { PERMISSION_CATALOG } from '../catalog/permission.catalog';
import { profileOpenTo, showsProfileTo } from './profile-conditions';

const PROFILE_READS = PERMISSION_CATALOG.filter(({ slug }) => slug.startsWith('read:user:profile:'));

describe('profileOpenTo (#1909)', () => {
  // Built for the catalog's own placeholder, each arm is the condition of the
  // permission `User` reads that rung by. An arm that drifted from it would
  // show a profile as closed beside its full read, or empty the routes under a
  // user whose profile the viewer can read.
  it.each([
    ['the viewer’s own profile', 'read:user:profile:own', 0],
    ['a Public one', 'read:user:profile:public', 1],
    ["a friend's that reaches friends", 'read:user:profile:friends', 2],
    ["a friend of a friend's that reaches friends of friends", 'read:user:profile:friends-of-friends', 3],
    ["their extended network's that reaches it", 'read:user:profile:extended-network', 4],
  ])('opens %s exactly as %s reads it', (_profile, slug, arm) => {
    const conditions = PROFILE_READS.find((entry) => entry.slug === slug)?.conditions;

    expect(conditions).toBeDefined();
    expect(profileOpenTo('{{ user.id }}').OR?.[arm]).toStrictEqual(conditions);
  });

  it('has an arm for every permission that reads a profile, so a new rung fails here', () => {
    expect(profileOpenTo('u-1').OR).toHaveLength(PROFILE_READS.length);
  });

  // A plugin or the system has no friends and no profile of its own.
  it('opens only a Public profile to a viewer with no user', () => {
    expect(profileOpenTo(null)).toStrictEqual({ OR: [{ reach: 'Public', user: { is: { banned: false } } }] });
  });

  it('builds a new clause on every call', () => {
    expect(profileOpenTo('u-1')).not.toBe(profileOpenTo('u-1'));
  });
});

describe('showsProfileTo (#1909)', () => {
  // Provisioning writes the profile after signup, detached from it. A user
  // without one has closed nothing.
  it.each(['u-1', null])('matches a user whose profile is open to %s, or who has no profile yet', (viewerId) => {
    expect(showsProfileTo(viewerId)).toStrictEqual({
      OR: [{ profile: null }, { profile: { is: profileOpenTo(viewerId) } }],
    });
  });
});
