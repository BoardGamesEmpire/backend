import { Reach, ResourceType, Theme } from '@bge/database';
import type { Actors, AuthenticatedActor } from '@bge/testing-e2e';
import { createActors } from '@bge/testing-e2e';
import request from 'supertest';
import { mintApiKey } from '../support/api-key';
import { requireBaseUrl } from '../support/e2e-env';
import type { TestDatabase } from '../support/test-db';
import { createTestDatabase } from '../support/test-db';
import { userSettings } from './user-wire';

const SETTINGS_PATH = '/api/users/me/settings';

/** What a user who has changed nothing reads. */
const DEFAULTS = {
  accentColor: null,
  allowEventInvitesFrom: Reach.Public,
  allowFriendRequests: true,
  allowHouseholdInvitesFrom: Reach.Public,
  language: null,
  shareTyping: true,
  showCollectionToFriends: true,
  theme: Theme.System,
};

/**
 * A user's own settings over `GET` and `PATCH /api/users/me/settings` (#725).
 *
 * The server settings row is on the isolation sweep's preserved list, so each
 * test puts the invite policies back.
 */
describe('user settings', () => {
  const baseUrl = requireBaseUrl(process.env);

  let db: TestDatabase;
  let actors: Actors;
  let originalPolicies: { eventInviteePolicy: Reach; householdInviteePolicy: Reach };

  beforeAll(() => {
    db = createTestDatabase();
    actors = createActors({ baseUrl, prisma: db.client });
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    originalPolicies = await db.client.systemSetting.findUniqueOrThrow({
      where: { singleton: true },
      select: { eventInviteePolicy: true, householdInviteePolicy: true },
    });
  });

  afterEach(async () => {
    await setPolicies(originalPolicies);
  });

  const setPolicies = (data: { eventInviteePolicy?: Reach; householdInviteePolicy?: Reach }) =>
    db.client.systemSetting.update({ where: { singleton: true }, data });

  const getSettings = (caller: AuthenticatedActor) => request(baseUrl).get(SETTINGS_PATH).set(caller.headers);

  const patchSettings = (caller: AuthenticatedActor, body: Record<string, unknown>) =>
    request(baseUrl).patch(SETTINGS_PATH).set(caller.headers).send(body);

  const read = async (caller: AuthenticatedActor) =>
    userSettings(await getSettings(caller).expect(200), 'GET /api/users/me/settings');

  const change = async (caller: AuthenticatedActor, body: Record<string, unknown>) =>
    userSettings(await patchSettings(caller, body).expect(200), 'PATCH /api/users/me/settings');

  const storedRows = (caller: AuthenticatedActor) =>
    db.client.userPreferences.count({ where: { userId: caller.user.id } });

  it('reads, changes and reads again, leaving what was not sent and another user alone', async () => {
    const [user, other] = await Promise.all([actors.user(), actors.user()]);

    expect((await read(user)).settings).toEqual(DEFAULTS);

    const changes = {
      accentColor: '#ABCDEF',
      allowEventInvitesFrom: Reach.Friends,
      allowFriendRequests: false,
      language: 'pt-br',
      shareTyping: false,
      showCollectionToFriends: false,
      theme: Theme.Dark,
    };
    const expected = { ...DEFAULTS, ...changes, accentColor: '#abcdef', language: 'pt-BR' };

    expect((await change(user, changes)).settings).toEqual(expected);
    expect((await read(user)).settings).toEqual(expected);
    expect((await read(other)).settings).toEqual(DEFAULTS);

    expect((await change(user, { accentColor: null, language: null })).settings).toEqual({
      ...expected,
      accentColor: null,
      language: null,
    });
  });

  it('refuses a value that is not one, and stores nothing', async () => {
    const user = await actors.user();
    await db.client.userPreferences.deleteMany({ where: { userId: user.user.id } });

    for (const body of [
      { allowFriendRequests: 'false' },
      { showCollectionToFriends: null },
      { shareTyping: 'false' },
      { shareTyping: null },
      { theme: null },
      { allowHouseholdInvitesFrom: Reach.ExtendedNetwork },
      { accentColor: 'red' },
      { showOnlineStatus: false },
    ]) {
      await patchSettings(user, body).expect(400);
    }

    expect(await storedRows(user)).toBe(0);
  });

  it('refuses an empty edit with NOTHING_TO_UPDATE', async () => {
    const response = await patchSettings(await actors.user(), {}).expect(400);

    expect(response.body.code).toBe('NOTHING_TO_UPDATE');
  });

  it.each([
    ['not a tag', 'USER_SETTINGS_LANGUAGE_INVALID', "not a tag isn't a valid language tag."],
    ['tlh', 'USER_SETTINGS_LANGUAGE_UNKNOWN', "This server doesn't know the language tlh."],
  ])('refuses the language %p with its code and words', async (language, code, message) => {
    const user = await actors.user();

    const response = await patchSettings(user, { language }).expect(400);

    expect(response.body.code).toBe(code);
    expect(response.body.message).toContain(message);
  });

  it('reads a user whose row is gone as the defaults, and lets them save', async () => {
    const user = await actors.user();
    await db.client.userPreferences.deleteMany({ where: { userId: user.user.id } });

    expect((await read(user)).settings).toEqual(DEFAULTS);
    expect(await storedRows(user)).toBe(0);

    expect((await change(user, { theme: Theme.Light })).settings).toEqual({ ...DEFAULTS, theme: Theme.Light });
    expect(await storedRows(user)).toBe(1);
  });

  // Two tabs saving at once, before the row exists: neither may collide on the
  // unique user id.
  it('takes first saves made at the same time', async () => {
    const user = await actors.user();

    for (let round = 0; round < 5; round++) {
      await db.client.userPreferences.deleteMany({ where: { userId: user.user.id } });

      await Promise.all(
        [{ theme: Theme.Dark }, { allowFriendRequests: false }, { showCollectionToFriends: false }].map((body) =>
          patchSettings(user, body).expect(200),
        ),
      );

      expect((await read(user)).settings).toEqual({
        ...DEFAULTS,
        allowFriendRequests: false,
        showCollectionToFriends: false,
        theme: Theme.Dark,
      });
    }
  });

  it("shows the server's invite policies as limits, and stores a looser choice that the policy still refuses", async () => {
    const [owner, invitee] = await Promise.all([actors.user(), actors.user()]);
    const { household } = await actors.householdWithMembers({ owner });
    await setPolicies({ eventInviteePolicy: Reach.FriendsOfFriends, householdInviteePolicy: Reach.Friends });

    expect((await read(invitee)).limits).toEqual({
      eventInviteePolicy: Reach.FriendsOfFriends,
      householdInviteePolicy: Reach.Friends,
    });

    const { settings } = await change(invitee, { allowHouseholdInvitesFrom: Reach.Public });
    expect(settings['allowHouseholdInvitesFrom']).toBe(Reach.Public);

    await request(baseUrl)
      .post(`/api/households/${household.id}/invites`)
      .set(owner.headers)
      .send({ inviteeId: invitee.user.id })
      .expect(403);
  });

  it('refuses the next friend request once friend requests are off', async () => {
    const [first, second, addressee] = await Promise.all([actors.user(), actors.user(), actors.user()]);
    const requestFriendship = (requester: AuthenticatedActor) =>
      request(baseUrl).post('/api/friendships').set(requester.headers).send({ addresseeId: addressee.user.id });

    await requestFriendship(first).expect(201);
    await change(addressee, { allowFriendRequests: false });
    await requestFriendship(second).expect(403);
  });

  it('refuses the next household invite once household invites are Private', async () => {
    const [owner, invitee] = await Promise.all([actors.user(), actors.user()]);
    const [before, after] = [
      await actors.householdWithMembers({ owner }),
      await actors.householdWithMembers({ owner }),
    ];
    const invite = (householdId: string) =>
      request(baseUrl)
        .post(`/api/households/${householdId}/invites`)
        .set(owner.headers)
        .send({ inviteeId: invitee.user.id });

    await invite(before.household.id).expect(201);
    await change(invitee, { allowHouseholdInvitesFrom: Reach.Private });
    await invite(after.household.id).expect(403);
  });

  it('lets an API key holding only the read slug read the settings, and not change them', async () => {
    const owner = await actors.user();
    await change(owner, { theme: Theme.Dark });
    const key = await mintApiKey(baseUrl, db.client, owner, {
      resourceType: ResourceType.UserPreferences,
      slugs: ['read:user_settings:own'],
    });

    const asKey = userSettings(
      await request(baseUrl).get(SETTINGS_PATH).set(key.headers).expect(200),
      'GET /api/users/me/settings with an API key',
    );
    expect(asKey.settings).toEqual({ ...DEFAULTS, theme: Theme.Dark });

    await request(baseUrl).patch(SETTINGS_PATH).set(key.headers).send({ theme: Theme.Light }).expect(403);
    expect((await read(owner)).settings).toEqual({ ...DEFAULTS, theme: Theme.Dark });
  });

  it('answers 401 with no session', async () => {
    await request(baseUrl).get(SETTINGS_PATH).expect(401);
    await request(baseUrl).patch(SETTINGS_PATH).send({ theme: Theme.Dark }).expect(401);
  });

  it('refuses an anonymous user', async () => {
    const anonymous = await actors.anonymous();

    await getSettings(anonymous).expect(403);
    await patchSettings(anonymous, { theme: Theme.Dark }).expect(403);
  });
});
