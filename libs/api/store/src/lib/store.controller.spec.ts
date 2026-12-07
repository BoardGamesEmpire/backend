import { Action, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { AbilityService, CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { createTestingModuleWithDb } from '@bge/testing';
import { HttpStatus } from '@nestjs/common';
import { GUARDS_METADATA, HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import { ListStoresQueryDto } from './dto/list-stores.query.dto';
import { StoreController } from './store.controller';
import { StoreService } from './store.service';

/**
 * The key better-auth's decorator writes, read off the decorator: the package
 * does not export it, and it is the key the auth guard admits an
 * unauthenticated request by.
 */
const ALLOW_ANONYMOUS_KEY = AllowAnonymous().KEY;

const STORE = { clientRequestId: null, id: 'a', name: 'GOG', retiredAt: null, siteUrl: 'https://www.gog.com/' };

describe('StoreController', () => {
  let controller: StoreController;
  let service: Record<'create' | 'list' | 'restore' | 'retire' | 'update', jest.Mock>;

  beforeEach(async () => {
    service = {
      create: jest.fn().mockResolvedValue(STORE),
      list: jest.fn(),
      restore: jest.fn().mockResolvedValue(STORE),
      retire: jest.fn().mockResolvedValue(STORE),
      update: jest.fn().mockResolvedValue(STORE),
    };

    const { module } = await createTestingModuleWithDb({
      controllers: [StoreController],
      providers: [
        { provide: StoreService, useValue: service },
        { provide: AbilityService, useValue: { getActingUserId: () => 'admin-1' } },
      ],
      overrideGuards: [PoliciesGuard],
    });

    controller = module.get(StoreController);
  });

  it('answers the stores under a stores key (#933)', async () => {
    const stores = [STORE];
    service.list.mockResolvedValue(stores);
    const query = new ListStoresQueryDto();

    await expect(controller.list(query)).resolves.toEqual({ stores });
    expect(service.list).toHaveBeenCalledWith(query);
  });

  // The acting server admin scopes the client request id (ADR 0002).
  it('adds a store for the acting server admin and answers it under a store key, with 201 (#933)', async () => {
    const dto = { name: 'GOG', siteUrl: 'https://www.gog.com/', clientRequestId: 'req-1' };

    await expect(controller.create(dto)).resolves.toEqual({ store: STORE });
    expect(service.create).toHaveBeenCalledWith('admin-1', dto);
    // POST's default, so no HttpCode is set.
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, StoreController.prototype.create)).toBeUndefined();
  });

  it('edits a store and answers it under a store key (#933)', async () => {
    const dto = { siteUrl: null };

    await expect(controller.update('a', dto)).resolves.toEqual({ store: STORE });
    expect(service.update).toHaveBeenCalledWith('a', dto);
  });

  // A retirement is a state change, not a new resource, so its POST answers
  // 200, as taking back a copy does (#933).
  it('retires a store and answers it with 200 (#933)', async () => {
    await expect(controller.retire('a')).resolves.toEqual({ store: STORE });
    expect(service.retire).toHaveBeenCalledWith('a');
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, StoreController.prototype.retire)).toBe(HttpStatus.OK);
  });

  it('brings a store back and answers it (#933)', async () => {
    await expect(controller.restore('a')).resolves.toEqual({ store: STORE });
    expect(service.restore).toHaveBeenCalledWith('a');
  });

  // The class carries no guard, so the list stays open to anyone. Each write
  // binds PoliciesGuard itself: the global auth guard only signs a requester
  // in, and without the guard CheckPolicies is never read, so any signed-in
  // user would pass (#933).
  it.each([
    ['create', Action.create],
    ['update', Action.update],
    ['retire', Action.update],
    ['restore', Action.update],
  ] as const)('%s lets only a holder of %s on Store through, behind PoliciesGuard (#933)', (method, action) => {
    const handler = StoreController.prototype[method];
    const policies = Reflect.getMetadata(CHECK_POLICIES_KEY, handler) as Array<(ability: AppAbility) => boolean>;
    const can = jest.fn();
    const ability = { can } as unknown as AppAbility;

    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([PoliciesGuard]);
    expect(Reflect.getMetadata(ALLOW_ANONYMOUS_KEY, handler)).toBeUndefined();
    expect(policies).toHaveLength(1);

    // The policy's answer is the ability's, both ways, so a policy that asked
    // and ignored the answer would fail here.
    can.mockReturnValue(true);
    expect(policies[0](ability)).toBe(true);
    can.mockReturnValue(false);
    expect(policies[0](ability)).toBe(false);

    expect(can).toHaveBeenCalledTimes(2);
    expect(can).toHaveBeenNthCalledWith(1, action, ResourceType.Store);
    expect(can).toHaveBeenNthCalledWith(2, action, ResourceType.Store);
  });

  it('asks no permission of the list, and puts no guard on the class (#933)', () => {
    expect(Reflect.getMetadata(ALLOW_ANONYMOUS_KEY, StoreController.prototype.list)).toBe(true);
    expect(Reflect.getMetadata(ALLOW_ANONYMOUS_KEY, StoreController)).toBeUndefined();
    expect(Reflect.getMetadata(CHECK_POLICIES_KEY, StoreController.prototype.list)).toBeUndefined();
    expect(Reflect.getMetadata(GUARDS_METADATA, StoreController.prototype.list)).toBeUndefined();
    expect(Reflect.getMetadata(GUARDS_METADATA, StoreController)).toBeUndefined();
  });
});
