import { FriendshipStatus, Reach, ResourceType } from '@bge/database';
import type { Actors, AuthenticatedActor, SessionActor } from '@bge/testing-e2e';
import { arrangeExtendedNetwork, arrangeFriendship, befriend, createActors } from '@bge/testing-e2e';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { Caller } from '../support/api-key';
import { mintApiKey, mintApiKeyWithArrangedScopes } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { closedProfile, userProfile, userSearchPage } from './user-wire';

/** Served to the profile's owner alone, staff included (#819). */
const OWNER_ONLY = ['dietaryRestrictions', 'accessibilityNeeds', 'reach', 'isSearchable'];

/**
 * Who reads a profile over `GET /api/users/:id/profile` and
 * `GET /api/users/me/profile`, and how its owner edits it over
 * `PATCH /api/users/me/profile` (#819).
 *
 * A profile is read under its reach: by its owner, by their accepted friends
 * when it reaches friends, and by every signed-in user when it is `Public`.
 * Staff read every profile. The owner-only fields go to the profile's owner
 * alone.
 *
 * A profile closed to the reader answers with its owner's id and username and
 * nothing else (#1909). A banned user's profile answers 404, as a missing one
 * does, and staff still read it (#840). So does one that isn't open to the
 * reader where either has blocked the other.
 */
describe('user profile', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  const readProfile = (caller: Caller, userId: string) =>
    request(baseUrl).get(`/api/users/${userId}/profile`).set(caller.headers);

  const readOwnProfile = (caller: Caller) => request(baseUrl).get('/api/users/me/profile').set(caller.headers);

  /** A user whose profile has the given reach and holds every owner-only field, a friend of theirs, and a stranger. */
  const arrange = async (reach: Reach) => {
    const [profileOwner, friend, stranger] = await Promise.all([actors.user(), actors.user(), actors.user()]);
    await db.client.userProfile.update({
      where: { userId: profileOwner.user.id },
      data: { reach, dietaryRestrictions: 'No nuts', accessibilityNeeds: 'Step-free access' },
    });
    await befriend(db.client, friend, profileOwner);

    return { profileOwner, friend, stranger };
  };

  /** Asserts the profile is closed to the caller: whose it is, and nothing more (#1909). */
  const expectClosed = async (caller: Caller, profileOwner: AuthenticatedActor): Promise<void> => {
    const profile = closedProfile(
      await readProfile(caller, profileOwner.user.id).expect(200),
      'GET /api/users/:id/profile of a closed profile',
    );

    expect(profile).toEqual({ closed: true, userId: profileOwner.user.id, username: profileOwner.user.username });
  };

  /** Bans the user, writing the columns directly, as the API key spec does. */
  const ban = (actor: AuthenticatedActor, data: { banExpires?: Date } = {}) =>
    db.client.user.update({ where: { id: actor.user.id }, data: { banned: true, ...data } });

  it('lets a friend read a Friends profile, and tells a stranger only whose it is (#1909)', async () => {
    const { profileOwner, friend, stranger } = await arrange(Reach.Friends);

    const asFriend = userProfile(
      await readProfile(friend, profileOwner.user.id).expect(200),
      'GET /api/users/:id/profile as a friend',
    );
    expect(asFriend.userId).toBe(profileOwner.user.id);
    expect(asFriend.username).toBe(profileOwner.user.username);
    expect(asFriend['closed']).toBe(false);
    for (const field of OWNER_ONLY) {
      expect(asFriend).not.toHaveProperty(field);
    }

    await expectClosed(stranger, profileOwner);
  });

  // Searchable decides whether a profile is offered to search, not who may
  // read it.
  it('lets anyone signed in read a Public profile, even one that is not searchable', async () => {
    const { profileOwner, stranger } = await arrange(Reach.Public);
    await db.client.userProfile.update({ where: { userId: profileOwner.user.id }, data: { isSearchable: false } });

    const asStranger = userProfile(
      await readProfile(stranger, profileOwner.user.id).expect(200),
      'GET /api/users/:id/profile as a stranger',
    );
    expect(asStranger.userId).toBe(profileOwner.user.id);
  });

  it('tells a friend only whose a Private profile is (#1909)', async () => {
    const { profileOwner, friend } = await arrange(Reach.Private);

    await expectClosed(friend, profileOwner);
  });

  // Which friendships admit a friend (#294). The accepted friend reads the
  // same profile first, so what the viewer gets is the friendship's state, not
  // the profile's.
  it.each([
    ['the viewer', 'viewer'],
    ["the profile's owner", 'profileOwner'],
  ] as const)('keeps a Friends profile closed over a pending request from %s (#1909)', async (_case, requester) => {
    const { profileOwner, friend, stranger: viewer } = await arrange(Reach.Friends);
    const [from, to] = requester === 'viewer' ? [viewer, profileOwner] : [profileOwner, viewer];
    await arrangeFriendship(db.client, from, to, FriendshipStatus.Pending);

    await readProfile(friend, profileOwner.user.id).expect(200);
    await expectClosed(viewer, profileOwner);
  });

  // The viewer is told whose it is before the block, so the 404 is the block's
  // (#1909).
  it.each([
    ['the viewer', Reach.Friends, 'viewer'],
    ["the profile's owner", Reach.Friends, 'profileOwner'],
    ['the viewer', Reach.Private, 'viewer'],
    ["the profile's owner", Reach.Private, 'profileOwner'],
  ] as const)('answers 404 across a block by %s for a closed %s profile', async (_case, reach, requester) => {
    const { profileOwner, stranger: viewer } = await arrange(reach);
    const [from, to] = requester === 'viewer' ? [viewer, profileOwner] : [profileOwner, viewer];
    await expectClosed(viewer, profileOwner);

    await arrangeFriendship(db.client, from, to, FriendshipStatus.Blocked);

    await readProfile(viewer, profileOwner.user.id).expect(404);
  });

  // The extended network rows stand in for the friendships the worker job reads, and
  // the block is read from the friendships, before any job runs (#497). Two
  // readers sit three steps from the owner, so the blocked one's 404 is the
  // block and nothing else. A direct friend with no extended network row reads it
  // through the friends permission.
  it('lets a reader three steps away read an ExtendedNetwork profile, and answers one its owner blocked 404 (#497)', async () => {
    const { profileOwner, friend, stranger } = await arrange(Reach.ExtendedNetwork);
    const [viewer, blockedViewer] = await Promise.all([actors.user(), actors.user()]);
    await arrangeExtendedNetwork(db.client, profileOwner, viewer, 3);
    await arrangeExtendedNetwork(db.client, profileOwner, blockedViewer, 3);
    await arrangeFriendship(db.client, profileOwner, blockedViewer, FriendshipStatus.Blocked);

    await readProfile(friend, profileOwner.user.id).expect(200);

    const asViewer = userProfile(
      await readProfile(viewer, profileOwner.user.id).expect(200),
      'GET /api/users/:id/profile as a reader three steps away',
    );
    expect(asViewer.userId).toBe(profileOwner.user.id);
    for (const field of OWNER_ONLY) {
      expect(asViewer).not.toHaveProperty(field);
    }

    await readProfile(blockedViewer, profileOwner.user.id).expect(404);
    await expectClosed(stranger, profileOwner);
  });

  // Each wider rung keeps to its own permissions: friends of friends are
  // read from the friendships, and the extended network rows open only the extended
  // network's rung (#497).
  it('keeps a FriendsOfFriends profile closed to a reader only the extended network table puts three steps away (#497)', async () => {
    const { profileOwner, stranger: viewer } = await arrange(Reach.FriendsOfFriends);
    await arrangeExtendedNetwork(db.client, profileOwner, viewer, 3);

    await expectClosed(viewer, profileOwner);

    // The control: the same reader reads it once it reaches the extended network.
    await db.client.userProfile.update({
      where: { userId: profileOwner.user.id },
      data: { reach: Reach.ExtendedNetwork },
    });
    await readProfile(viewer, profileOwner.user.id).expect(200);
  });

  // A banned user's profile is hidden from other users as user search hides
  // them (#840), at every rung, the extended network's included (#497). The
  // reader gets the profile before the ban, so the 404 is the ban's, not the
  // reach's.
  it.each([
    [Reach.Public, 'a stranger', 'stranger'],
    [Reach.Friends, 'a friend', 'friend'],
    [Reach.FriendsOfFriends, 'a friend of a friend', 'friendOfFriend'],
    [Reach.ExtendedNetwork, 'a reader three steps away', 'extendedNetwork'],
  ] as const)(
    'answers 404 for a banned user’s %s profile to %s who read it before the ban (#840)',
    async (reach, _reader, readerKey) => {
      const { profileOwner, friend, stranger } = await arrange(reach);
      let reader = readerKey === 'friend' ? friend : stranger;
      if (readerKey === 'friendOfFriend') {
        reader = await actors.user();
        await befriend(db.client, reader, friend);
      }

      if (readerKey === 'extendedNetwork') {
        await arrangeExtendedNetwork(db.client, profileOwner, reader, 3);
      }

      await readProfile(reader, profileOwner.user.id).expect(200);
      await ban(profileOwner);

      await readProfile(reader, profileOwner.user.id).expect(404);
    },
  );

  // better-auth lifts an expired ban only at the user's next sign-in, and user
  // search waits for that too, so the profile stays hidden until then (#840).
  it('still answers 404 for a ban that has lapsed but not been lifted (#840)', async () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const { profileOwner, stranger } = await arrange(Reach.Public);
    await readProfile(stranger, profileOwner.user.id).expect(200);

    await ban(profileOwner, { banExpires: new Date(Date.now() - DAY_MS) });

    await readProfile(stranger, profileOwner.user.id).expect(404);
  });

  // The read conditions are evaluated in the database on every request, not
  // cached per user, so lifting the ban shows the profile at once (#840).
  it('serves the profile again once the ban is lifted (#840)', async () => {
    const { profileOwner, stranger } = await arrange(Reach.Public);
    await ban(profileOwner);
    await readProfile(stranger, profileOwner.user.id).expect(404);

    await db.client.user.update({ where: { id: profileOwner.user.id }, data: { banned: false, banExpires: null } });

    await readProfile(stranger, profileOwner.user.id).expect(200);
  });

  it('serves staff a banned user’s profile, without its owner-only fields (#840)', async () => {
    const [{ profileOwner }, admin] = await Promise.all([arrange(Reach.Public), actors.admin()]);
    await ban(profileOwner);

    const asAdmin = userProfile(
      await readProfile(admin, profileOwner.user.id).expect(200),
      'GET /api/users/:id/profile of a banned user as staff',
    );
    expect(asAdmin.userId).toBe(profileOwner.user.id);
    for (const field of OWNER_ONLY) {
      expect(asAdmin).not.toHaveProperty(field);
    }
  });

  // `me/profile` is declared before `:id/profile`, so "me" is never read as a
  // user id.
  it('serves a user their own profile at /me/profile and at their own id, health details included', async () => {
    const { profileOwner } = await arrange(Reach.Private);

    const atMe = userProfile(await readOwnProfile(profileOwner).expect(200), 'GET /api/users/me/profile');
    const atId = userProfile(
      await readProfile(profileOwner, profileOwner.user.id).expect(200),
      "GET /api/users/:id/profile as the profile's owner",
    );

    expect(atMe.userId).toBe(profileOwner.user.id);
    expect(atId).toEqual(atMe);
    expect(atMe).toMatchObject({
      dietaryRestrictions: 'No nuts',
      accessibilityNeeds: 'Step-free access',
      reach: Reach.Private,
      isSearchable: true,
    });
  });

  it("serves staff a Private profile without its owner's health details, reach or searchable", async () => {
    const [{ profileOwner }, admin] = await Promise.all([arrange(Reach.Private), actors.admin()]);

    const asAdmin = userProfile(
      await readProfile(admin, profileOwner.user.id).expect(200),
      'GET /api/users/:id/profile as staff',
    );
    expect(asAdmin).toMatchObject({ closed: false, userId: profileOwner.user.id });
    for (const field of OWNER_ONLY) {
      expect(asAdmin).not.toHaveProperty(field);
    }
  });

  // Email sign-up takes `image` from the request body, so it is a URL the
  // registrant chose, not a provider's picture. As an avatar, every client
  // showing it would fetch it from the registrant's server (#695, #829).
  it('gives an email sign-up no avatar, whatever picture it sent', async () => {
    const profileOwner = await actors.user({ image: 'https://tracker.example/pixel.png' });

    const own = userProfile(await readOwnProfile(profileOwner).expect(200), 'GET /api/users/me/profile');
    expect(own['avatarUrl']).toBeNull();

    const row = await db.client.user.findUniqueOrThrow({
      where: { id: profileOwner.user.id },
      select: { image: true },
    });
    expect(row.image).toBeNull();
  });

  /**
   * A key acts for the user who made it, so by id it is always the profile's
   * owner. What it is served follows its key scopes (#1909, #1960).
   */
  describe('through an API key', () => {
    const keyHolding = (owner: SessionActor, slug: string) =>
      mintApiKey(baseUrl, db.client, owner, { resourceType: ResourceType.UserProfile, slugs: [slug] });

    it("serves a key scoped to public profiles its owner's Public one without the owner-only fields (#1960)", async () => {
      const { profileOwner } = await arrange(Reach.Public);
      const key = await keyHolding(profileOwner, 'read:user:profile:public');

      const answers = [
        userProfile(await readOwnProfile(key).expect(200), 'GET /api/users/me/profile as a key'),
        userProfile(await readProfile(key, profileOwner.user.id).expect(200), 'GET /api/users/:id/profile as a key'),
      ];

      for (const profile of answers) {
        expect(profile).toMatchObject({ closed: false, userId: profileOwner.user.id });
        for (const field of OWNER_ONLY) {
          expect(profile).not.toHaveProperty(field);
        }
      }
    });

    // `POST /api/api-keys` takes no pin on a profile today, so the pinned key
    // is arranged straight in the database: the check has to name the profile
    // for a pin to admit it.
    it.each([
      ['unpinned', false],
      ['pinned to that profile', true],
    ])('serves a key holding the own-profile read, %s, the owner-only fields (#1960)', async (_scope, pinned) => {
      const { profileOwner } = await arrange(Reach.Private);
      const { id } = await db.client.userProfile.findUniqueOrThrow({
        where: { userId: profileOwner.user.id },
        select: { id: true },
      });
      const key = pinned
        ? await mintApiKeyWithArrangedScopes(baseUrl, db.client, profileOwner, {
            resourceId: id,
            resourceType: ResourceType.UserProfile,
            slugs: ['read:user:profile:own'],
          })
        : await keyHolding(profileOwner, 'read:user:profile:own');

      expect(userProfile(await readOwnProfile(key).expect(200), 'GET /api/users/me/profile as a key')).toMatchObject({
        closed: false,
        dietaryRestrictions: 'No nuts',
        accessibilityNeeds: 'Step-free access',
        reach: Reach.Private,
        isSearchable: true,
      });
    });

    it('serves a key that may edit the profile and not read it no owner-only fields (#1960)', async () => {
      const { profileOwner } = await arrange(Reach.Private);
      const key = await keyHolding(profileOwner, 'update:user:profile:own');
      const edit = (caller: Caller) =>
        request(baseUrl).patch('/api/users/me/profile').set(caller.headers).send({ location: 'London' });

      const asOwner = userProfile(await edit(profileOwner).expect(200), 'PATCH /api/users/me/profile');
      const asKey = userProfile(await edit(key).expect(200), 'PATCH /api/users/me/profile as a key');

      expect(asKey).toMatchObject({ closed: false, location: 'London' });
      for (const field of OWNER_ONLY) {
        expect(asOwner).toHaveProperty(field);
        expect(asKey).not.toHaveProperty(field);
      }
    });

    // Closed describes the two people. Its owner reads this profile, so it is
    // open, and the key simply has no key scope for it. Calling it closed
    // would hand the key the username (#1909).
    it.each([
      ["a stranger's Public", Reach.Public, 'stranger'],
      ["a friend's Friends", Reach.Friends, 'friend'],
    ] as const)('answers 404, not closed, to a key without the key scope for %s profile (#1909)', async (...row) => {
      const [, reach, readerKey] = row;
      const arranged = await arrange(reach);
      const reader = arranged[readerKey];
      const key = await keyHolding(reader, 'read:user:profile:own');

      const asReader = userProfile(
        await readProfile(reader, arranged.profileOwner.user.id).expect(200),
        "GET /api/users/:id/profile as the key's owner",
      );
      expect(asReader['closed']).toBe(false);

      const refusal = await readProfile(key, arranged.profileOwner.user.id).expect(404);
      expect(refusal.text).not.toContain(arranged.profileOwner.user.username);
    });

    // Its owner is told whose this profile is. The key has no key scope that
    // would read it at any reach, so it isn't given the username (#1909).
    it("answers 404, not closed, to a key scoped to its owner's own profile for a stranger's Private one (#1909)", async () => {
      const { profileOwner, stranger } = await arrange(Reach.Private);
      const [ownOnly, publicToo] = await Promise.all([
        keyHolding(stranger, 'read:user:profile:own'),
        keyHolding(stranger, 'read:user:profile:public'),
      ]);
      await expectClosed(stranger, profileOwner);

      const refusal = await readProfile(ownOnly, profileOwner.user.id).expect(404);
      expect(refusal.text).not.toContain(profileOwner.user.username);
      await expectClosed(publicToo, profileOwner);
    });

    // Staff permissions read every profile, but they don't open one, so a key
    // that holds none of them is told what any user is (#1909).
    it("tells a staff member's key without their staff permissions that a Private profile is closed (#1909)", async () => {
      const [{ profileOwner }, admin] = await Promise.all([arrange(Reach.Private), actors.admin()]);
      const key = await keyHolding(admin, 'read:user:profile:public');

      const asAdmin = userProfile(
        await readProfile(admin, profileOwner.user.id).expect(200),
        "GET /api/users/:id/profile as the key's owner",
      );
      expect(asAdmin['closed']).toBe(false);

      await expectClosed(key, profileOwner);
    });
  });

  it('answers 404 for a user id that does not exist', async () => {
    const caller = await actors.user();

    await readProfile(caller, 'no-such-user').expect(404);
  });

  // An anonymous user holds no profile read, so the type-level check refuses
  // it before any lookup.
  it('refuses an anonymous user', async () => {
    const [{ profileOwner }, anonymous] = await Promise.all([arrange(Reach.Public), actors.anonymous()]);

    await readProfile(anonymous, profileOwner.user.id).expect(403);
    await readOwnProfile(anonymous).expect(403);
  });

  describe('the edit', () => {
    const editOwnProfile = (caller: Caller, body: Record<string, unknown>) =>
      request(baseUrl).patch('/api/users/me/profile').set(caller.headers).send(body);

    const search = (caller: AuthenticatedActor, q: string) =>
      request(baseUrl).get('/api/users/search').query({ q, limit: 20 }).set(caller.headers);

    it("lets the profile's owner narrow reach and turn searchable off, and the stranger loses the profile and the search hit", async () => {
      const term = `prof${randomUUID().replaceAll('-', '').slice(0, 8)}`;
      const [profileOwner, stranger] = await Promise.all([
        actors.user({ username: `${term}-profile` }),
        actors.user({ username: `${term}-stranger` }),
      ]);

      // Control: before the edit, the stranger reads and finds the profile.
      await readProfile(stranger, profileOwner.user.id).expect(200);
      const before = userSearchPage(await search(stranger, term).expect(200), 'GET /api/users/search before');
      expect(before.users.map((user) => user.id)).toContain(profileOwner.user.id);

      const edited = userProfile(
        await editOwnProfile(profileOwner, { reach: Reach.Private, isSearchable: false }).expect(200),
        'PATCH /api/users/me/profile',
      );
      expect(edited).toMatchObject({ userId: profileOwner.user.id, reach: Reach.Private, isSearchable: false });

      await expectClosed(stranger, profileOwner);
      const after = userSearchPage(await search(stranger, term).expect(200), 'GET /api/users/search after');
      expect(after.users.map((user) => user.id)).not.toContain(profileOwner.user.id);
    });

    it('lets a friend read the profile once its owner sets it to Friends', async () => {
      const { profileOwner, friend, stranger } = await arrange(Reach.Private);
      await expectClosed(friend, profileOwner);

      await editOwnProfile(profileOwner, { reach: Reach.Friends }).expect(200);

      await readProfile(friend, profileOwner.user.id).expect(200);
      await expectClosed(stranger, profileOwner);
    });

    it('lets a friend of a friend read the profile once its owner sets it to FriendsOfFriends (#496)', async () => {
      const { profileOwner, friend, stranger } = await arrange(Reach.Private);
      const friendOfFriend = await actors.user();
      await befriend(db.client, friendOfFriend, friend);
      await expectClosed(friendOfFriend, profileOwner);

      const edited = userProfile(
        await editOwnProfile(profileOwner, { reach: Reach.FriendsOfFriends }).expect(200),
        'PATCH /api/users/me/profile',
      );
      expect(edited).toMatchObject({ reach: Reach.FriendsOfFriends });

      await readProfile(friendOfFriend, profileOwner.user.id).expect(200);
      await readProfile(friend, profileOwner.user.id).expect(200);
      await expectClosed(stranger, profileOwner);
    });

    it('lets a reader three steps away read the profile once its owner sets it to ExtendedNetwork (#497)', async () => {
      const { profileOwner, friend, stranger } = await arrange(Reach.Private);
      const viewer = await actors.user();
      await arrangeExtendedNetwork(db.client, profileOwner, viewer, 3);
      await expectClosed(viewer, profileOwner);

      const edited = userProfile(
        await editOwnProfile(profileOwner, { reach: Reach.ExtendedNetwork }).expect(200),
        'PATCH /api/users/me/profile',
      );
      expect(edited).toMatchObject({ reach: Reach.ExtendedNetwork });

      await readProfile(viewer, profileOwner.user.id).expect(200);
      await readProfile(friend, profileOwner.user.id).expect(200);
      await expectClosed(stranger, profileOwner);
    });

    it('refuses an avatar change for now', async () => {
      const profileOwner = await actors.user();

      await editOwnProfile(profileOwner, { avatarUrl: 'https://x.example/a.png' }).expect(400);
    });

    it('refuses an empty edit', async () => {
      const profileOwner = await actors.user();

      await editOwnProfile(profileOwner, {}).expect(400);
    });

    // The column keeps a value, so null is a 400 from validation and never
    // reaches the database.
    it('refuses null for a field whose column keeps a value', async () => {
      const profileOwner = await actors.user();

      await editOwnProfile(profileOwner, { isSearchable: null }).expect(400);
    });

    // The global pipe converts implicitly, and Boolean('false') is true (#819).
    it('refuses searchable sent as the string "false" and leaves the profile searchable', async () => {
      const profileOwner = await actors.user();

      await editOwnProfile(profileOwner, { isSearchable: 'false' }).expect(400);

      const read = userProfile(await readOwnProfile(profileOwner).expect(200), 'GET /api/users/me/profile');
      expect(read.isSearchable).toBe(true);
    });

    it('clears a text field sent blank', async () => {
      const profileOwner = await actors.user();
      await editOwnProfile(profileOwner, { pronouns: 'they/them' }).expect(200);

      const cleared = userProfile(
        await editOwnProfile(profileOwner, { pronouns: '   ' }).expect(200),
        'PATCH /api/users/me/profile with blank pronouns',
      );
      expect(cleared['pronouns']).toBeNull();
    });

    it('stores the bio sanitized and serves it back', async () => {
      const profileOwner = await actors.user();

      const edited = userProfile(
        await editOwnProfile(profileOwner, { bio: '<script>alert(1)</script>\n\n**Engines** and games' }).expect(200),
        'PATCH /api/users/me/profile with a bio',
      );
      expect(edited['bio']).toBe('**Engines** and games');

      const read = userProfile(await readOwnProfile(profileOwner).expect(200), 'GET /api/users/me/profile');
      expect(read['bio']).toBe('**Engines** and games');
    });

    // An anonymous user holds no profile update, so the type-level check
    // refuses it.
    it('refuses an anonymous user', async () => {
      const anonymous = await actors.anonymous();

      await editOwnProfile(anonymous, { location: 'London' }).expect(403);
    });
  });
});
