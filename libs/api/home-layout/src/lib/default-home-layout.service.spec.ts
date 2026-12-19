import { Action, ResourceType } from '@bge/database';
import { AbilityService } from '@bge/permissions';
import type { MockAbilityService, MockDatabaseService } from '@bge/testing';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
import { ForbiddenException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DefaultHomeLayoutService } from './default-home-layout.service';
import {
  DefaultHomeLayoutEvents,
  DefaultHomeLayoutRemovedEvent,
  DefaultHomeLayoutReplacedEvent,
} from './home-layout.events';
import { LAYOUT_SELECT } from './home-layout.rows';

const MANAGE_CONDITION = { id: 'within-the-manage-conditions' };

const ROW = {
  entries: [{ hidden: false, id: 'core.stats' }],
  id: 'default-1',
  updatedAt: new Date('2026-12-17T12:00:00.000Z'),
  version: 2,
};

describe('DefaultHomeLayoutService', () => {
  let service: DefaultHomeLayoutService;
  let db: MockDatabaseService;
  let abilityService: MockAbilityService;
  const emit = jest.fn();

  beforeEach(async () => {
    abilityService = createMockAbilityService();
    abilityService.getCurrentResourceConditions.mockReturnValue([MANAGE_CONDITION] as never);

    const ctx = await createTestingModuleWithDb({
      providers: [
        DefaultHomeLayoutService,
        { provide: AbilityService, useValue: abilityService },
        { provide: EventEmitter2, useValue: { emit } },
      ],
    });

    db = ctx.db;
    service = ctx.module.get(DefaultHomeLayoutService);
  });

  afterEach(() => jest.clearAllMocks());

  it('reads the one row unconditionally for any signed-in user (#1830)', async () => {
    db.defaultHomeLayout.findUnique.mockResolvedValue(ROW as never);

    await expect(service.read()).resolves.toMatchObject({ id: 'default-1', version: 2 });
    expect(db.defaultHomeLayout.findUnique).toHaveBeenCalledWith({ select: LAYOUT_SELECT, where: { singleton: true } });
    expect(abilityService.getCurrentResourceConditions).not.toHaveBeenCalled();
    expect(abilityService.assertCurrentActorCan).not.toHaveBeenCalled();
  });

  it('authorizes the prospective row before creating a first default and audits it (#1830)', async () => {
    db.defaultHomeLayout.findUnique.mockResolvedValue(null);
    db.defaultHomeLayout.create.mockResolvedValue({ ...ROW, version: 1 } as never);

    await service.replace([{ hidden: false, id: 'core.stats' }], null);

    expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.manage, ResourceType.DefaultHomeLayout, {
      entries: [{ hidden: false, id: 'core.stats' }],
      singleton: true,
      version: 1,
    });
    expect(emit).toHaveBeenCalledTimes(1);
    const [name, event] = emit.mock.calls[0];
    expect(name).toBe(DefaultHomeLayoutEvents.Replaced);
    expect(event).toBeInstanceOf(DefaultHomeLayoutReplacedEvent);
    expect(event).toMatchObject({ after: { version: 1 }, before: null, subjectId: 'default-1' });
  });

  it('refuses a first default when manage conditions exclude the prospective row (#1830)', async () => {
    db.defaultHomeLayout.findUnique.mockResolvedValue(null);
    abilityService.assertCurrentActorCan.mockImplementationOnce(() => {
      throw new ForbiddenException();
    });

    await expect(service.replace([{ hidden: false, id: 'core.stats' }], null)).rejects.toThrow(ForbiddenException);
    expect(db.defaultHomeLayout.create).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('audits a later save with the layout it replaced and applies manage conditions (#1830)', async () => {
    db.defaultHomeLayout.findUnique.mockResolvedValue(ROW as never);
    db.defaultHomeLayout.updateManyAndReturn.mockResolvedValue([
      { ...ROW, entries: [{ hidden: true, id: 'core.stats' }], version: 3 },
    ] as never);

    await service.replace([{ hidden: true, id: 'core.stats' }], 2);

    expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.manage, ResourceType.DefaultHomeLayout, {
      entries: ROW.entries,
      id: ROW.id,
      singleton: true,
      updatedAt: ROW.updatedAt,
      version: ROW.version,
    });
    expect(db.defaultHomeLayout.updateManyAndReturn).toHaveBeenCalledWith({
      data: { entries: [{ hidden: true, id: 'core.stats' }], version: 3 },
      select: LAYOUT_SELECT,
      where: { AND: [MANAGE_CONDITION], singleton: true, version: 2 },
    });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0][1]).toMatchObject({ after: { version: 3 }, before: { version: 2 } });
  });

  it('emits nothing for a save that changes nothing (#1830)', async () => {
    db.defaultHomeLayout.findUnique.mockResolvedValue(ROW as never);

    await service.replace([{ hidden: false, id: 'core.stats' }], 1);

    expect(db.defaultHomeLayout.updateManyAndReturn).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('audits a removal with the layout it removed and applies manage conditions (#1830)', async () => {
    db.defaultHomeLayout.findUnique.mockResolvedValue(ROW as never);
    db.defaultHomeLayout.deleteMany.mockResolvedValue({ count: 1 } as never);

    await service.remove(2);

    expect(abilityService.assertCurrentActorCan).toHaveBeenCalledWith(Action.manage, ResourceType.DefaultHomeLayout, {
      entries: ROW.entries,
      id: ROW.id,
      singleton: true,
      updatedAt: ROW.updatedAt,
      version: ROW.version,
    });
    expect(db.defaultHomeLayout.deleteMany).toHaveBeenCalledWith({
      where: { AND: [MANAGE_CONDITION], singleton: true, version: 2 },
    });
    expect(emit).toHaveBeenCalledTimes(1);
    const [name, event] = emit.mock.calls[0];
    expect(name).toBe(DefaultHomeLayoutEvents.Removed);
    expect(event).toBeInstanceOf(DefaultHomeLayoutRemovedEvent);
    expect(event).toMatchObject({ after: null, before: { version: 2 }, subjectId: 'default-1' });
  });

  it('refuses a removal when manage conditions exclude the existing default (#1830)', async () => {
    db.defaultHomeLayout.findUnique.mockResolvedValue(ROW as never);
    abilityService.assertCurrentActorCan.mockImplementationOnce(() => {
      throw new ForbiddenException();
    });

    await expect(service.remove(2)).rejects.toThrow(ForbiddenException);
    expect(db.defaultHomeLayout.deleteMany).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('emits nothing for a removal that finds no default (#1830)', async () => {
    db.defaultHomeLayout.findUnique.mockResolvedValue(null);

    await service.remove(2);

    expect(db.defaultHomeLayout.deleteMany).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });
});
