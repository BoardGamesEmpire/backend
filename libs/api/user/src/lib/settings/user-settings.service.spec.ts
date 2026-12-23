import { Action, Reach, ResourceType, Theme } from '@bge/database';
import { CodedHttpException } from '@bge/i18n';
import { AbilityService } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  createMockAbilityService,
  createTestingModuleWithDb,
  MOCK_ACTING_USER_ID,
  schemaColumnDefaults,
} from '@bge/testing';
import { ForbiddenException } from '@nestjs/common';
import { UpdateUserSettingsDto } from '../dto/update-user-settings.dto';
import { UserSettingsService } from './user-settings.service';
import { USER_SETTINGS_SELECT } from './user-settings.view';

const row = (fields: Record<string, unknown> = {}) => ({
  accentColor: '#123456',
  allowEventInvitesFrom: Reach.Friends,
  allowFriendRequests: false,
  allowHouseholdInvitesFrom: Reach.Private,
  languageTag: { tag: 'pt-BR' },
  shareTyping: false,
  showCollectionToFriends: false,
  theme: Theme.Dark,
  ...fields,
});

const edit = (fields: Partial<UpdateUserSettingsDto>) => Object.assign(new UpdateUserSettingsDto(), fields);

describe('UserSettingsService', () => {
  let service: UserSettingsService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;

  beforeEach(async () => {
    abilityService = createMockAbilityService();

    const ctx = await createTestingModuleWithDb({
      providers: [UserSettingsService, { provide: AbilityService, useValue: abilityService }],
    });

    db = ctx.db;
    service = ctx.module.get(UserSettingsService);

    db.systemSetting.findUnique.mockResolvedValue(null);
    db.userPreferences.findUnique.mockResolvedValue(null);
    db.userPreferences.upsert.mockResolvedValue({ id: 'settings-1' } as never);
  });

  afterEach(() => jest.clearAllMocks());

  describe('getOwn', () => {
    it("reads the caller's own row, once the ability admits it (#725)", async () => {
      db.userPreferences.findUnique.mockResolvedValue(row() as never);

      const { settings } = await service.getOwn();

      expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.read, ResourceType.UserPreferences, {
        userId: MOCK_ACTING_USER_ID,
      });
      expect(db.userPreferences.findUnique).toHaveBeenCalledWith({
        where: { userId: MOCK_ACTING_USER_ID },
        select: USER_SETTINGS_SELECT,
      });
      expect(settings).toEqual({
        accentColor: '#123456',
        allowEventInvitesFrom: Reach.Friends,
        allowFriendRequests: false,
        allowHouseholdInvitesFrom: Reach.Private,
        language: 'pt-BR',
        shareTyping: false,
        showCollectionToFriends: false,
        theme: Theme.Dark,
      });
    });

    // A missing row stands for the schema's defaults, as the invite gate and
    // friend requests read it, so the copy here is held to the schema (#725).
    it("reads a user with no row as the schema's defaults (#725)", async () => {
      const defaults = schemaColumnDefaults('UserPreferences');

      const { settings } = await service.getOwn();

      expect(settings).toEqual({
        accentColor: defaults.accentColor,
        allowEventInvitesFrom: defaults.allowEventInvitesFrom,
        allowFriendRequests: defaults.allowFriendRequests,
        allowHouseholdInvitesFrom: defaults.allowHouseholdInvitesFrom,
        language: defaults.languageTagId,
        shareTyping: defaults.shareTyping,
        showCollectionToFriends: defaults.showCollectionToFriends,
        theme: defaults.theme,
      });
      // `toEqual` takes a missing key for an undefined one, so a column the
      // schema doesn't have would agree with a view that doesn't serve it (#1549).
      expect(settings.shareTyping).toBe(true);
      expect(db.userPreferences.upsert).not.toHaveBeenCalled();
    });

    it("answers the server's invite policies as the limits (#725)", async () => {
      db.systemSetting.findUnique.mockResolvedValue({
        eventInviteePolicy: Reach.Friends,
        householdInviteePolicy: Reach.FriendsOfFriends,
      } as never);

      await expect(service.getOwn()).resolves.toHaveProperty('limits', {
        eventInviteePolicy: Reach.Friends,
        householdInviteePolicy: Reach.FriendsOfFriends,
      });
    });

    it('reads nothing the ability refuses (#725)', async () => {
      abilityService.assertCurrentActorCan.mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(service.getOwn()).rejects.toThrow(ForbiddenException);
      expect(db.userPreferences.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('updateOwn', () => {
    const upsertedData = () => db.userPreferences.upsert.mock.calls[0][0];

    it('writes only the fields sent, creating the row if the user has none (#725)', async () => {
      db.userPreferences.findUnique.mockResolvedValue(row({ allowFriendRequests: false }) as never);

      const answer = await service.updateOwn(edit({ allowFriendRequests: false }));

      expect(upsertedData()).toEqual({
        where: { userId: MOCK_ACTING_USER_ID },
        create: { userId: MOCK_ACTING_USER_ID, allowFriendRequests: false },
        update: { allowFriendRequests: false },
        // No relation: one would cost the native upsert, and two first saves
        // at once would then collide on the unique user id.
        select: { id: true },
      });
      expect(answer.settings.allowFriendRequests).toBe(false);
    });

    it('asks to update and, since it answers the settings, to read (#725)', async () => {
      await service.updateOwn(edit({ theme: Theme.Light }));

      for (const action of [Action.update, Action.read]) {
        expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(action, ResourceType.UserPreferences, {
          userId: MOCK_ACTING_USER_ID,
        });
      }
    });

    it.each([Action.update, Action.read])('writes nothing when the ability refuses %s (#725)', async (refused) => {
      abilityService.assertCurrentActorCan.mockImplementation((action) => {
        if (action === refused) {
          throw new ForbiddenException();
        }
      });

      await expect(service.updateOwn(edit({ theme: Theme.Light }))).rejects.toThrow(ForbiddenException);
      expect(db.userPreferences.upsert).not.toHaveBeenCalled();
    });

    it('refuses an empty edit with NOTHING_TO_UPDATE before asking or touching anything (#725)', async () => {
      const refusal = await service.updateOwn(edit({})).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(CodedHttpException);
      expect((refusal as CodedHttpException).getStatus()).toBe(400);
      expect((refusal as CodedHttpException).getResponse()).toMatchObject({ code: 'NOTHING_TO_UPDATE' });

      expect(abilityService.assertCurrentActorCan).not.toHaveBeenCalled();
      expect(db.userPreferences.upsert).not.toHaveBeenCalled();
      expect(db.userPreferences.findUnique).not.toHaveBeenCalled();
      expect(db.languageTag.findUnique).not.toHaveBeenCalled();
    });

    it('stores a language as the tag row for its canonical spelling (#725)', async () => {
      db.languageTag.findUnique.mockResolvedValue({ id: 'tag-pt-br' } as never);

      await service.updateOwn(edit({ language: 'pt-br' }));

      expect(db.languageTag.findUnique).toHaveBeenCalledWith({ where: { tag: 'pt-BR' }, select: { id: true } });
      expect(upsertedData().update).toEqual({ languageTagId: 'tag-pt-br' });
    });

    it('clears the language with null (#725)', async () => {
      await service.updateOwn(edit({ language: null }));

      expect(upsertedData().update).toEqual({ languageTagId: null });
      expect(db.languageTag.findUnique).not.toHaveBeenCalled();
    });

    it.each([
      ['not a tag', 'USER_SETTINGS_LANGUAGE_INVALID'],
      ['', 'USER_SETTINGS_LANGUAGE_INVALID'],
      ['tlh', 'USER_SETTINGS_LANGUAGE_UNKNOWN'],
    ])('refuses the language %p with %s and writes nothing (#725)', async (language, code) => {
      db.languageTag.findUnique.mockResolvedValue(null);

      const refusal = await service.updateOwn(edit({ language })).catch((error: unknown) => error);

      expect(refusal).toBeInstanceOf(CodedHttpException);
      expect((refusal as CodedHttpException).getStatus()).toBe(400);
      expect((refusal as CodedHttpException).getResponse()).toMatchObject({ code });
      expect(db.userPreferences.upsert).not.toHaveBeenCalled();
    });
  });
});
