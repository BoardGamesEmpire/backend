import { Action, ResourceType } from '@bge/database';
import { AbilityService } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb, MOCK_ACTING_USER_ID } from '@bge/testing';
import { ForbiddenException } from '@nestjs/common';
import { DefaultHomeLayoutService } from './default-home-layout.service';
import { LAYOUT_SELECT } from './home-layout.rows';
import { UserHomeLayoutService } from './user-home-layout.service';

/** Stands in for each action's conditions, so the assertions can tell them apart. */
const CONDITIONS: Record<string, object> = {
  [Action.delete]: { id: 'within-the-delete-conditions' },
  [Action.read]: { id: 'within-the-read-conditions' },
  [Action.update]: { id: 'within-the-update-conditions' },
};

const ROW = {
  entries: [{ hidden: false, id: 'core.stats' }],
  id: 'layout-1',
  updatedAt: new Date('2026-12-17T12:00:00.000Z'),
  version: 3,
};

describe('UserHomeLayoutService', () => {
  let service: UserHomeLayoutService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  const readDefault = jest.fn();

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockImplementation((_, action) => [CONDITIONS[action]] as never);
    readDefault.mockResolvedValue(null);

    const ctx = await createTestingModuleWithDb({
      providers: [
        UserHomeLayoutService,
        { provide: AbilityService, useValue: abilityService },
        { provide: DefaultHomeLayoutService, useValue: { read: readDefault } },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(UserHomeLayoutService);
  });

  afterEach(() => jest.clearAllMocks());

  it("reads the caller's own layout under their read conditions, beside the default (#1830)", async () => {
    db.userHomeLayout.findUnique.mockResolvedValue(ROW as never);
    readDefault.mockResolvedValue({ ...ROW, id: 'default', version: 7 });

    await expect(service.getOwn()).resolves.toMatchObject({ default: { version: 7 }, layout: { version: 3 } });
    expect(db.userHomeLayout.findUnique).toHaveBeenCalledWith({
      select: LAYOUT_SELECT,
      where: { AND: [CONDITIONS[Action.read]], userId: MOCK_ACTING_USER_ID },
    });
    expect(abilityService.getCurrentResourceConditions).toHaveBeenCalledWith(ResourceType.UserHomeLayout, Action.read);
  });

  it('authorizes update and read on the prospective row before creating a first layout (#1830)', async () => {
    db.userHomeLayout.findUnique.mockResolvedValue(null);
    db.$queryRaw.mockResolvedValue([{ version: 5 }] as never);
    db.userHomeLayout.create.mockResolvedValue({ ...ROW, version: 5 } as never);

    await expect(service.replaceOwn([{ hidden: true, id: 'core.stats' }], null)).resolves.toMatchObject({ version: 5 });
    const prospective = { entries: [{ hidden: true, id: 'core.stats' }], userId: MOCK_ACTING_USER_ID };
    expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(
      Action.update,
      ResourceType.UserHomeLayout,
      prospective,
    );
    expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(
      Action.read,
      ResourceType.UserHomeLayout,
      prospective,
    );
    expect(db.userHomeLayout.create).toHaveBeenCalledWith({
      data: { entries: [{ hidden: true, id: 'core.stats' }], userId: MOCK_ACTING_USER_ID, version: 5 },
      select: LAYOUT_SELECT,
    });
  });

  it('refuses a first layout when update or read conditions exclude the caller (#1830)', async () => {
    db.userHomeLayout.findUnique.mockResolvedValue(null);
    abilityService.assertCurrentActorCan.mockImplementationOnce(() => {
      throw new ForbiddenException();
    });

    await expect(service.replaceOwn([{ hidden: true, id: 'core.stats' }], null)).rejects.toThrow(ForbiddenException);
    expect(db.userHomeLayout.create).not.toHaveBeenCalled();
  });

  // Prisma drops a deny-all `OR: []` nested inside `AND`, so the write names
  // the caller's id itself and can never reach another user's row (#1830).
  it("updates only the caller's own row at the base version, naming their id beside the conditions (#1830)", async () => {
    db.userHomeLayout.findUnique.mockResolvedValue(ROW as never);
    db.$queryRaw.mockResolvedValue([{ version: 11 }] as never);
    db.userHomeLayout.updateManyAndReturn.mockResolvedValue([{ ...ROW, version: 11 }] as never);

    await expect(
      service.replaceOwn([{ hidden: true, id: 'core.stats', settings: { n: 5 } }], 3),
    ).resolves.toMatchObject({ version: 11 });

    expect(db.userHomeLayout.updateManyAndReturn).toHaveBeenCalledWith({
      data: { entries: [{ hidden: true, id: 'core.stats', settings: { n: 5 } }], version: 11 },
      select: LAYOUT_SELECT,
      where: { AND: [CONDITIONS[Action.update]], userId: MOCK_ACTING_USER_ID, version: 3 },
    });
  });

  it("removes only the caller's own row at the base version, naming their id beside the conditions (#1830)", async () => {
    db.userHomeLayout.findUnique.mockResolvedValue(ROW as never);
    db.userHomeLayout.deleteMany.mockResolvedValue({ count: 1 } as never);

    await service.removeOwn(3);

    expect(db.userHomeLayout.deleteMany).toHaveBeenCalledWith({
      where: { AND: [CONDITIONS[Action.delete]], userId: MOCK_ACTING_USER_ID, version: 3 },
    });
  });

  // Looked up under the read conditions, a row they exclude would seem to be
  // no layout at all, and the removal would answer as done with it still stored.
  it.each([Action.read, Action.delete])(
    'refuses a removal, rather than answering as done, when the %s conditions exclude the stored layout (#1830)',
    async (denied) => {
      db.userHomeLayout.findUnique.mockImplementation((({ where }: { where: object }) =>
        Promise.resolve('AND' in where ? null : ROW)) as never);
      abilityService.assertCurrentActorCan.mockImplementation((action) => {
        if (action === denied) {
          throw new ForbiddenException();
        }
      });

      await expect(service.removeOwn(3)).rejects.toThrow(ForbiddenException);
      expect(db.userHomeLayout.deleteMany).not.toHaveBeenCalled();
    },
  );

  it.each([Action.read, Action.update])(
    'refuses a save when the %s conditions exclude the stored layout (#1830)',
    async (denied) => {
      db.userHomeLayout.findUnique.mockImplementation((({ where }: { where: object }) =>
        Promise.resolve('AND' in where ? null : ROW)) as never);
      abilityService.assertCurrentActorCan.mockImplementation((action) => {
        if (action === denied) {
          throw new ForbiddenException();
        }
      });

      await expect(service.replaceOwn([{ hidden: true, id: 'core.stats' }], 3)).rejects.toThrow(ForbiddenException);
      expect(db.userHomeLayout.updateManyAndReturn).not.toHaveBeenCalled();
    },
  );

  it('answers a removal as done when no layout is stored (#1830)', async () => {
    db.userHomeLayout.findUnique.mockResolvedValue(null);

    await expect(service.removeOwn(3)).resolves.toBeUndefined();
    expect(db.userHomeLayout.findUnique).toHaveBeenCalledWith({
      select: LAYOUT_SELECT,
      where: { userId: MOCK_ACTING_USER_ID },
    });
    expect(db.userHomeLayout.deleteMany).not.toHaveBeenCalled();
  });

  it('leaves out a stored entry of another shape rather than failing the read (#1830)', async () => {
    db.userHomeLayout.findUnique.mockResolvedValue({
      ...ROW,
      entries: [{ hidden: false, id: 'core.stats' }, 'junk', { id: 'core.a' }],
    } as never);

    await expect(service.getOwn()).resolves.toMatchObject({
      layout: { entries: [{ hidden: false, id: 'core.stats' }] },
    });
  });
});
