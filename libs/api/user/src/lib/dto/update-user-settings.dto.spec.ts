import { Reach, Theme } from '@bge/database';
import { LANGUAGE_TAG_MAX_LENGTH } from '@bge/locale';
import { validationCatalogKeys } from '@bge/testing';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateUserSettingsDto } from './update-user-settings.dto';

/** Bound as the global pipe binds a body: implicit conversion on. */
const bind = (plain: Record<string, unknown>) =>
  plainToInstance(UpdateUserSettingsDto, plain, { enableImplicitConversion: true });

/** Validated as the global pipe validates it: an unknown key is refused, not dropped. */
const keysFor = async (plain: Record<string, unknown>) =>
  validationCatalogKeys(await validate(bind(plain), { whitelist: true, forbidNonWhitelisted: true }));

const SWITCHES = ['allowFriendRequests', 'shareTyping', 'showCollectionToFriends'];
const INVITE_SETTINGS = ['allowEventInvitesFrom', 'allowHouseholdInvitesFrom'];

describe('UpdateUserSettingsDto', () => {
  it('takes every setting it offers (#725)', async () => {
    expect(
      await keysFor({
        accentColor: '#1a2b3c',
        allowEventInvitesFrom: Reach.Friends,
        allowFriendRequests: false,
        allowHouseholdInvitesFrom: Reach.Private,
        language: 'pt-BR',
        shareTyping: false,
        showCollectionToFriends: true,
        theme: Theme.Dark,
      }),
    ).toEqual({});
  });

  // Their columns keep a value, so a stored null would be a 500.
  it.each([...SWITCHES, ...INVITE_SETTINGS, 'theme'])('refuses null for %s (#725)', async (field) => {
    const keys = await keysFor({ [field]: null });

    expect(Object.keys(keys).some((key) => key.startsWith(`${field}.`))).toBe(true);
  });

  // Implicit conversion reads any non-empty string as true, so "false" would
  // have switched a setting on (#725).
  it.each(SWITCHES)('refuses %s sent as a string rather than reading "false" as true (#725)', async (field) => {
    expect(await keysFor({ [field]: 'false' })).toEqual({ [`${field}.isBoolean`]: 'validation.isBoolean' });
  });

  it.each(INVITE_SETTINGS)('takes for %s the reaches the invite gate serves, and no other (#725)', async (field) => {
    for (const reach of [Reach.Public, Reach.FriendsOfFriends, Reach.Friends, Reach.Private]) {
      expect(await keysFor({ [field]: reach })).toEqual({});
    }

    expect(await keysFor({ [field]: Reach.ExtendedNetwork })).toEqual({ [`${field}.isIn`]: 'validation.isIn' });
  });

  it('refuses a theme it does not offer (#725)', async () => {
    expect(await keysFor({ theme: 'Sepia' })).toEqual({ 'theme.isEnum': 'validation.isEnum' });
  });

  it('keeps an accent colour in lower case, and lets null clear it (#725)', async () => {
    expect(bind({ accentColor: '#ABCDEF' }).accentColor).toBe('#abcdef');
    expect(await keysFor({ accentColor: '#ABCDEF' })).toEqual({});

    expect(bind({ accentColor: null }).accentColor).toBeNull();
    expect(await keysFor({ accentColor: null })).toEqual({});
  });

  it.each(['red', '#fff', 'abcdef', '#abcdeg', '#abcdef ', ''])(
    'refuses the accent colour %p (#725)',
    async (value) => {
      expect(await keysFor({ accentColor: value })).toEqual({ 'accentColor.matches': 'validation.isHexColor' });
    },
  );

  it('lets null clear the language (#725)', async () => {
    expect(bind({ language: null }).language).toBeNull();
    expect(await keysFor({ language: null })).toEqual({});
  });

  // Not converted to the string "[object Object]" and reported as a bad tag.
  it.each([[5], [true], [{}]])('refuses the language %p, which is not a string (#725)', async (value) => {
    expect(await keysFor({ language: value })).toMatchObject({ 'language.isString': 'validation.isString' });
  });

  // Reading a tag takes time that grows with the square of its length, so a
  // body-sized one would hold up every other request for seconds (#725).
  it('refuses a language longer than a tag has to be, before anything reads it (#725)', async () => {
    const longest = 'en-u-'.padEnd(LANGUAGE_TAG_MAX_LENGTH, 'a');

    expect(await keysFor({ language: longest })).toEqual({});
    expect(await keysFor({ language: `${longest}a` })).toEqual({ 'language.maxLength': 'validation.maxLength' });
  });

  // The settings nothing reads, and the notification ones (#1245), are not offered.
  it.each(['showOnlineStatus', 'showLastActive', 'showGamePlayHistory', 'emailNotifications', 'userId'])(
    'refuses %s as an unknown field (#725)',
    async (field) => {
      expect(Object.keys(await keysFor({ [field]: false }))).toEqual([`${field}.whitelistValidation`]);
    },
  );
});
