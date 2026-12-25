import type { DatabaseService } from '@bge/database';
import { Action, QuotaScope, ResourceType } from '@bge/database';
import type { AbilityService, AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import type { QuotaService, QuotaView } from '@bge/quota';
import { DefaultPaginationQueryDto, ListScopeNotComposedError } from '@bge/shared';
import type { ExecutionContext } from '@nestjs/common';
import { NotFoundException, RequestMethod } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ClsServiceManager } from 'nestjs-cls';
import 'reflect-metadata';
import { firstValueFrom } from 'rxjs';
import { HouseholdLivenessGuard } from '../guards/household-liveness.guard';
import { HouseholdQuotaController } from './household-quota.controller';

const VIEW = {
  id: 'q-1',
  scope: QuotaScope.Household,
  scopeId: 'hh-1',
  householdId: 'hh-1',
  resource: 'household_member_count',
  limit: '8',
  softOverage: false,
  enforced: true,
} as unknown as QuotaView;

const PAGINATION = Object.assign(new DefaultPaginationQueryDto(), { page: 1, limit: 10 });

describe('HouseholdQuotaController', () => {
  let controller: HouseholdQuotaController;
  let quotas: jest.Mocked<Pick<QuotaService, 'getHouseholdQuotas'>>;

  beforeEach(() => {
    quotas = { getHouseholdQuotas: jest.fn().mockResolvedValue({ rows: [VIEW], total: 1 }) };
    controller = new HouseholdQuotaController(quotas as unknown as QuotaService);
  });

  afterEach(() => jest.clearAllMocks());

  it('list forwards the path household and the page, and answers in the shared envelope', async () => {
    const result = await firstValueFrom(controller.list('hh-1', PAGINATION));

    expect(quotas.getHouseholdQuotas).toHaveBeenCalledWith('hh-1', PAGINATION);
    expect(result).toEqual({
      quotas: [VIEW],
      pagination: { page: 1, limit: 10, total: 1, totalPages: 1, hasMore: false },
    });
  });

  // The service composes the `Quota` scope; the envelope is where the guard
  // checks for it. Built inside a request with nothing composed, it must fail,
  // and must name `Quota`: an `Unscoped` envelope would switch the guard off
  // for the route.
  it('list builds its envelope under the Quota scope guard', async () => {
    const envelope = ClsServiceManager.getClsService().runWith({}, () =>
      firstValueFrom(controller.list('hh-1', PAGINATION)),
    );

    await expect(envelope).rejects.toThrow(ListScopeNotComposedError);
    await expect(envelope).rejects.toThrow(`intrinsic scope for '${ResourceType.Quota}'`);
  });

  it('binds GET under /households/:householdId/quotas', () => {
    expect(Reflect.getMetadata('path', HouseholdQuotaController)).toBe('households/:householdId/quotas');
    expect(Reflect.getMetadata('method', HouseholdQuotaController.prototype.list)).toBe(RequestMethod.GET);
  });

  // Read from the decorators, not the instance: this spec constructs the
  // controller directly, so a deleted @CheckPolicies would be invisible to the
  // delegation test above.
  it('gates on read:Quota', () => {
    const handlers = Reflect.getMetadata(CHECK_POLICIES_KEY, HouseholdQuotaController.prototype.list) as
      Array<(ability: AppAbility) => boolean> | undefined;
    expect(handlers).toHaveLength(1);

    const gate = jest.fn().mockReturnValue(true);
    handlers?.[0]({ can: gate } as unknown as AppAbility);

    expect(gate).toHaveBeenCalledWith(Action.read, ResourceType.Quota);
  });

  /**
   * The route names a household, so a missing or soft-deleted one answers 404
   * here as on the other household routes (#299), through the same guard.
   */
  describe('household liveness', () => {
    it('runs the household liveness guard before PoliciesGuard', () => {
      // Order is the mechanism: after PoliciesGuard, the 403 it answers an
      // actor whose deleted household took its only rule would still win.
      expect(Reflect.getMetadata('__guards__', HouseholdQuotaController)).toEqual([
        HouseholdLivenessGuard,
        PoliciesGuard,
      ]);
    });

    it('probes the route household, and answers 404 when it is gone', async () => {
      const count = jest.fn().mockResolvedValue(0);
      const guard = new HouseholdLivenessGuard(
        new Reflector(),
        { household: { count } } as unknown as DatabaseService,
        { getCurrentAbilities: () => [{ can: () => true }] } as unknown as AbilityService,
      );
      const context = {
        getClass: () => HouseholdQuotaController,
        getHandler: () => HouseholdQuotaController.prototype.list,
        switchToHttp: () => ({ getRequest: () => ({ params: { householdId: 'hh-gone' } }) }),
      } as unknown as ExecutionContext;

      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(NotFoundException);
      expect(count).toHaveBeenCalledWith({ where: { id: 'hh-gone', deletedAt: null } });
    });
  });
});
