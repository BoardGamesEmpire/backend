import type { Permission } from '@bge/database';
import { Action, blockWith, Prisma, profileOpenTo, Reach, ResourceType } from '@bge/database';
import { AbilityFactory, AbilityService } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import {
  catalogPermission,
  createMockAbilityService,
  createTestingModuleWithDb,
  makePermission,
  MOCK_ACTING_USER_ID,
} from '@bge/testing';
import { subject } from '@casl/ability';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { UpdateUserProfileDto } from '../dto/update-user-profile.dto';
import { makeProfileRow } from './profile-row.fixture';
import { OWNER_ONLY_PROFILE_FIELDS, PROFILE_SELECT } from './profile-view';
import { UserProfileService } from './user-profile.service';

/** Stands in for the caller's `UserProfile` read conditions, so the assertions can tell them from the lookup's own. */
const READ_COND = { id: 'within-the-read-conditions' };

/** A `UserProfile` read under `conditions`, as an operator's edit to the catalog could leave one. */
const readOf = (conditions: Prisma.JsonObject | null) =>
  makePermission({ action: Action.read, subject: ResourceType.UserProfile, conditions });

describe('UserProfileService', () => {
  let service: UserProfileService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([READ_COND]);

    const ctx = await createTestingModuleWithDb({
      providers: [UserProfileService, { provide: AbilityService, useValue: abilityService }],
    });

    db = ctx.db;
    service = ctx.module.get(UserProfileService);
  });

  afterEach(() => jest.clearAllMocks());

  /** Answers the service's instance checks from a real ability that holds `permissions` and nothing else. */
  const holding = (...permissions: Permission[]) => {
    const ability = new AbilityFactory().createForUser({
      id: MOCK_ACTING_USER_ID,
      roles: [{ role: { name: 'held', permissions: permissions.map((permission) => ({ permission })) } }],
      householdMember: [],
      eventsAttended: [],
      permissions: [],
    });

    abilityService.currentActorCan.mockImplementation((action, _type, instance) =>
      ability.can(action as Action, subject(ResourceType.UserProfile, { ...instance })),
    );
  };

  describe('getProfile', () => {
    it("reads through the caller's UserProfile read conditions", async () => {
      db.userProfile.findUnique.mockResolvedValue(makeProfileRow({ userId: 'u2' }) as never);

      await service.getProfile('u2');

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.UserProfile, Action.read);
      expect(db.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId: 'u2', AND: [READ_COND] },
        select: PROFILE_SELECT,
      });
    });

    it("answers a closed profile with its owner's username alone (#1909)", async () => {
      db.userProfile.findUnique.mockResolvedValue(null);
      db.userProfile.findFirst.mockResolvedValue({ id: 'p2', userId: 'u2', user: { username: 'ada' } } as never);

      await expect(service.getProfile('u2')).resolves.toStrictEqual({ closed: true, userId: 'u2', username: 'ada' });
    });

    // An API key scoped to its owner's own profile, say. A stranger's `Public`
    // profile is 404 to it, so a closed one can't be what gives it a username.
    it("answers 404 for a closed profile to a caller that couldn't read it if it were Public (#1909)", async () => {
      db.userProfile.findUnique.mockResolvedValue(null);
      db.userProfile.findFirst.mockResolvedValue({ id: 'p2', userId: 'u2', user: { username: 'ada' } } as never);

      holding(catalogPermission('read:user:profile:own'));
      await expect(service.getProfile('u2')).rejects.toThrow(NotFoundException);

      holding(catalogPermission('read:user:profile:public'));
      await expect(service.getProfile('u2')).resolves.toHaveProperty('closed', true);
    });

    // Closed describes the two people. Without the `NOT`, a key that lacks the
    // key scope for a profile its owner reads would be told it is closed, and
    // given the username. The rest keeps a ban and a block a 404.
    it('asks whether the profile is closed by the two people, a ban or a block aside (#1909)', async () => {
      db.userProfile.findUnique.mockResolvedValue(null);
      db.userProfile.findFirst.mockResolvedValue(null);

      await expect(service.getProfile('u2')).rejects.toThrow(NotFoundException);

      expect(db.userProfile.findFirst).toHaveBeenCalledWith({
        where: {
          userId: 'u2',
          user: { is: { banned: false, NOT: blockWith(MOCK_ACTING_USER_ID) } },
          NOT: profileOpenTo(MOCK_ACTING_USER_ID),
        },
        select: { id: true, userId: true, user: { select: { username: true } } },
      });
    });

    it('marks a profile the caller reads as open (#1909)', async () => {
      db.userProfile.findUnique.mockResolvedValue(makeProfileRow({ userId: 'u2' }) as never);

      await expect(service.getProfile('u2')).resolves.toHaveProperty('closed', false);
      expect(db.userProfile.findFirst).not.toHaveBeenCalled();
    });

    // No relationship to describe, so there is nothing to call closed.
    it('answers an actor with no user 404 without asking whether the profile is closed (#1909)', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException();
      });
      db.userProfile.findUnique.mockResolvedValue(null);

      await expect(service.getProfile('u2')).rejects.toThrow(NotFoundException);
      expect(db.userProfile.findFirst).not.toHaveBeenCalled();
    });

    // A key without the key scope for it, or a user with no profile yet. A
    // profile is never closed to its own owner.
    it("answers the caller's own unreadable profile 404 without asking whether it is closed (#1909)", async () => {
      db.userProfile.findUnique.mockResolvedValue(null);

      await expect(service.getProfile(MOCK_ACTING_USER_ID)).rejects.toThrow(NotFoundException);
      await expect(service.getOwnProfile()).rejects.toThrow(NotFoundException);
      expect(db.userProfile.findFirst).not.toHaveBeenCalled();
    });

    it("serves the owner-only fields only when the profile is the caller's own", async () => {
      db.userProfile.findUnique.mockResolvedValue(makeProfileRow({ userId: 'u2' }) as never);
      await expect(service.getProfile('u2')).resolves.not.toHaveProperty('dietaryRestrictions');

      db.userProfile.findUnique.mockResolvedValue(makeProfileRow({ userId: MOCK_ACTING_USER_ID }) as never);
      await expect(service.getProfile(MOCK_ACTING_USER_ID)).resolves.toHaveProperty('dietaryRestrictions', 'No nuts');
    });

    // An API key acts for its owner, so it is the profile's owner by id
    // whatever its key scopes. The id is for a key scope pinned to this one
    // profile.
    it("leaves the owner-only fields out for a key that can't read its owner's profile by ownership (#1960)", async () => {
      const row = makeProfileRow({ userId: MOCK_ACTING_USER_ID });
      db.userProfile.findUnique.mockResolvedValue(row as never);
      abilityService.currentActorCan.mockReturnValue(false);

      const view = await service.getProfile(MOCK_ACTING_USER_ID);

      for (const field of OWNER_ONLY_PROFILE_FIELDS) {
        expect(view).not.toHaveProperty(field);
      }

      expect(view).toHaveProperty('displayName', 'Ada Lovelace');
      expect(abilityService.currentActorCan).toHaveBeenCalledWith(
        Action.read,
        ResourceType.UserProfile,
        expect.objectContaining({ id: row.id, userId: MOCK_ACTING_USER_ID }),
      );
    });

    // An operator can edit a condition. A negated one matches a check that
    // names no reach, and either of these one that names a single reach.
    it.each([
      { read: 'a Public reach', permission: catalogPermission('read:user:profile:public') },
      { read: 'any reach but Private', permission: readOf({ reach: { not: Reach.Private } }) },
      { read: 'any reach but Public', permission: readOf({ reach: { not: Reach.Public } }) },
    ])('leaves the owner-only fields out for a caller that reads by $read (#1960)', async ({ permission }) => {
      db.userProfile.findUnique.mockResolvedValue(makeProfileRow({ userId: MOCK_ACTING_USER_ID }) as never);
      holding(permission);

      const view = await service.getProfile(MOCK_ACTING_USER_ID);

      for (const field of OWNER_ONLY_PROFILE_FIELDS) {
        expect(view).not.toHaveProperty(field);
      }
    });

    it.each([
      { read: 'ownership', permission: catalogPermission('read:user:profile:own') },
      { read: 'no condition at all', permission: readOf(null) },
    ])('serves the owner-only fields to a caller that reads by $read (#1960)', async ({ permission }) => {
      db.userProfile.findUnique.mockResolvedValue(makeProfileRow({ userId: MOCK_ACTING_USER_ID }) as never);
      holding(permission);

      const view = await service.getProfile(MOCK_ACTING_USER_ID);

      for (const field of OWNER_ONLY_PROFILE_FIELDS) {
        expect(view).toHaveProperty(field);
      }
    });

    // An actor with no user behind it owns no profile. It reads what its
    // rules admit, without the owner-only fields, rather than being refused.
    it('serves an actor with no user the shared fields alone', async () => {
      abilityService.getActingUserId.mockImplementation(() => {
        throw new ForbiddenException();
      });
      db.userProfile.findUnique.mockResolvedValue(makeProfileRow({ userId: 'u2' }) as never);

      const view = await service.getProfile('u2');

      expect(view).toHaveProperty('username', 'ada');
      expect(view).not.toHaveProperty('reach');
    });
  });

  describe('updateOwnProfile', () => {
    /** Stands in for the caller's `UserProfile` update conditions. */
    const UPDATE_COND = { id: 'within-the-update-conditions' };

    const edit = (fields: Partial<UpdateUserProfileDto>) => Object.assign(new UpdateUserProfileDto(), fields);

    const recordToUpdateNotFound = () =>
      new Prisma.PrismaClientKnownRequestError('Record to update not found', { code: 'P2025', clientVersion: 'test' });

    beforeEach(() => {
      abilityService.getCurrentResourceConditions.mockImplementation((_type, action) =>
        action === Action.update ? [UPDATE_COND] : [READ_COND],
      );
      db.userProfile.update.mockResolvedValue(makeProfileRow({ userId: MOCK_ACTING_USER_ID }) as never);
    });

    // A write to another user's profile is refused: the write names the
    // caller's own row and nothing else, under their update conditions.
    it("binds the write to the caller's row and their update conditions", async () => {
      await service.updateOwnProfile(edit({ pronouns: 'they/them', reach: Reach.Private, isSearchable: false }));

      expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.UserProfile, Action.update);
      expect(db.userProfile.update).toHaveBeenCalledWith({
        where: { userId: MOCK_ACTING_USER_ID, AND: [UPDATE_COND] },
        data: { pronouns: 'they/them', reach: Reach.Private, isSearchable: false },
        select: PROFILE_SELECT,
      });
    });

    it('sanitizes the bio as Markdown', async () => {
      await service.updateOwnProfile(edit({ bio: '<script>alert(1)</script>\n\n**Engines** and games' }));

      const bio = db.userProfile.update.mock.calls[0][0].data.bio;
      expect(bio).not.toContain('script');
      expect(bio).toContain('**Engines** and games');
    });

    it('stores a bio that sanitizes to nothing as null', async () => {
      await service.updateOwnProfile(edit({ bio: '<script>alert(1)</script>' }));

      expect(db.userProfile.update.mock.calls[0][0].data).toEqual({ bio: null });
    });

    // Leading spaces can be Markdown: four of them start a code block (#819).
    it('keeps a bio that opens with an indented code block, cutting only blank lines from its start', async () => {
      await service.updateOwnProfile(edit({ bio: '\n\n    rolls 2d6\n\nThen moves.\n' }));

      expect(db.userProfile.update.mock.calls[0][0].data.bio).toBe('    rolls 2d6\n\nThen moves.');
    });

    it.each([
      ['a no-break space at its end', '[rules]: /rules "Rules"\u00A0'],
      ['a blank line and a byte order mark at its start', '\n\uFEFF[rules]: /rules'],
    ])('trims a bio before it sanitizes it: %s', async (_, bio) => {
      await service.updateOwnProfile(edit({ bio }));

      expect(db.userProfile.update.mock.calls[0][0].data.bio).toBeNull();
    });

    it('leaves the bio alone when the edit does not name it', async () => {
      await service.updateOwnProfile(edit({ location: 'London' }));

      expect(db.userProfile.update.mock.calls[0][0].data).not.toHaveProperty('bio');
    });

    it('refuses an empty edit with 400', async () => {
      await expect(service.updateOwnProfile(edit({}))).rejects.toThrow(BadRequestException);
      expect(db.userProfile.update).not.toHaveBeenCalled();
    });

    it('answers 403 when the update conditions exclude the row', async () => {
      db.userProfile.update.mockRejectedValue(recordToUpdateNotFound());
      db.userProfile.count.mockResolvedValue(1);

      await expect(service.updateOwnProfile(edit({ location: 'London' }))).rejects.toThrow(ForbiddenException);
    });

    // A key may hold the edit and not the read (#1960).
    it("leaves the owner-only fields out for a key that can't read its owner's profile by ownership (#1960)", async () => {
      abilityService.currentActorCan.mockReturnValue(false);

      const view = await service.updateOwnProfile(edit({ location: 'London' }));

      for (const field of OWNER_ONLY_PROFILE_FIELDS) {
        expect(view).not.toHaveProperty(field);
      }
    });

    // Provisioning writes the profile after signup, detached from it, so a
    // brand-new user can get here first.
    it('answers 404 when the caller has no profile yet', async () => {
      db.userProfile.update.mockRejectedValue(recordToUpdateNotFound());
      db.userProfile.count.mockResolvedValue(0);

      await expect(service.updateOwnProfile(edit({ location: 'London' }))).rejects.toThrow(NotFoundException);
      expect(db.userProfile.count).toHaveBeenCalledWith({ where: { userId: MOCK_ACTING_USER_ID } });
    });

    it('answers with the profile as its owner sees it', async () => {
      const view = await service.updateOwnProfile(edit({ location: 'London' }));

      expect(view).toMatchObject({ userId: MOCK_ACTING_USER_ID, username: 'ada', dietaryRestrictions: 'No nuts' });
    });
  });

  describe('getOwnProfile', () => {
    it("reads the acting user's own profile, owner-only fields included", async () => {
      db.userProfile.findUnique.mockResolvedValue(makeProfileRow({ userId: MOCK_ACTING_USER_ID }) as never);

      const view = await service.getOwnProfile();

      expect(db.userProfile.findUnique).toHaveBeenCalledWith({
        where: { userId: MOCK_ACTING_USER_ID, AND: [READ_COND] },
        select: PROFILE_SELECT,
      });
      expect(view).toHaveProperty('isSearchable', true);
    });
  });
});
