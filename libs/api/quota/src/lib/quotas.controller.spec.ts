import type { DatabaseService } from '@bge/database';
import { QuotaPeriod, QuotaScope, ResourceType } from '@bge/database';
import { t } from '@bge/i18n';
import { PoliciesGuard } from '@bge/permissions';
import type { QuotaView } from '@bge/quota';
import { ListQuotasQueryDto, QUOTA_RESOURCES, QuotaResourceRegistry, QuotaService } from '@bge/quota';
import { ListScopeNotComposedError } from '@bge/shared';
import type { TestingModuleWithDb } from '@bge/testing';
import { createTestingModuleWithDb } from '@bge/testing';
import { BadRequestException } from '@nestjs/common';
import { ClsServiceManager } from 'nestjs-cls';
import { firstValueFrom } from 'rxjs';
import { QuotasController } from './quotas.controller';

const QUERY = Object.assign(new ListQuotasQueryDto(), { page: 2, limit: 10, scope: QuotaScope.Household });

describe('QuotasController', () => {
  let moduleRef: TestingModuleWithDb;
  let controller: QuotasController;
  let quotas: jest.Mocked<Pick<QuotaService, 'getQuotas' | 'setQuota'>>;

  beforeEach(async () => {
    quotas = { getQuotas: jest.fn(), setQuota: jest.fn() };

    moduleRef = await createTestingModuleWithDb({
      controllers: [QuotasController],
      providers: [
        { provide: QuotaService, useValue: quotas },
        // The real registry, which reads no database until something is measured.
        { provide: QuotaResourceRegistry, useValue: new QuotaResourceRegistry({} as DatabaseService) },
      ],
      overrideGuards: [PoliciesGuard],
    });
    controller = moduleRef.module.get(QuotasController);
  });

  afterEach(() => jest.clearAllMocks());

  it('list forwards the query and answers the page in the shared envelope', async () => {
    quotas.getQuotas.mockResolvedValue({ rows: [stubQuotaView()], total: 21 });

    const result = await firstValueFrom(controller.list(QUERY));

    expect(quotas.getQuotas).toHaveBeenCalledWith(QUERY);
    expect(result).toEqual({
      quotas: [stubQuotaView()],
      pagination: { page: 2, limit: 10, total: 21, totalPages: 3, hasMore: true },
    });
  });

  // The service composes the `Quota` scope; the envelope is where the guard
  // checks for it. Built inside a request with nothing composed, it must fail,
  // and must name `Quota`: an `Unscoped` envelope would switch the guard off
  // for the route.
  it('list builds its envelope under the Quota scope guard', async () => {
    quotas.getQuotas.mockResolvedValue({ rows: [], total: 0 });
    const envelope = ClsServiceManager.getClsService().runWith({}, () => firstValueFrom(controller.list(QUERY)));

    await expect(envelope).rejects.toThrow(ListScopeNotComposedError);
    await expect(envelope).rejects.toThrow(`intrinsic scope for '${ResourceType.Quota}'`);
  });

  describe('resources (#1922)', () => {
    const named = (name: string) => controller.resources().resources.find(({ resource }) => resource === name);

    it('lists every quota resource once', () => {
      expect(
        controller
          .resources()
          .resources.map(({ resource }) => resource)
          .sort(),
      ).toEqual([...QUOTA_RESOURCES].sort());
    });

    it('describes a total, which takes no period', () => {
      expect(named('storage_bytes')).toEqual({
        resource: 'storage_bytes',
        scopes: [QuotaScope.Server, QuotaScope.User],
        unit: 'Bytes',
        kind: 'Total',
        periods: [],
        defaultPeriod: null,
        enforced: true,
      });
    });

    it('describes a rolling one, with the periods it takes, shortest first', () => {
      expect(named('household_invite_count')).toEqual({
        resource: 'household_invite_count',
        scopes: [QuotaScope.User, QuotaScope.Household],
        unit: 'Count',
        kind: 'Rolling',
        periods: [QuotaPeriod.Day, QuotaPeriod.Week, QuotaPeriod.ThirtyDays],
        defaultPeriod: QuotaPeriod.Day,
        enforced: true,
      });
    });

    it('says which one nothing can measure yet', () => {
      expect(named('plugin_install_count')).toMatchObject({ enforced: false });
    });
  });

  it('maps a "*" scopeId to the type-level default (null) when setting', async () => {
    quotas.setQuota.mockResolvedValue(stubQuotaView());

    const result = await firstValueFrom(
      controller.set(QuotaScope.Household, '*', 'household_member_count', { limit: '8' }),
    );

    expect(quotas.setQuota).toHaveBeenCalledWith(QuotaScope.Household, null, 'household_member_count', { limit: '8' });
    // The controller returns a deferred marker; the I18nResponseInterceptor renders it at the edge.
    expect(result).toEqual({ message: t('success.quota.set'), quota: stubQuotaView() });
  });

  it('passes a concrete scopeId through unchanged', async () => {
    quotas.setQuota.mockResolvedValue(stubQuotaView());

    await firstValueFrom(controller.set(QuotaScope.HouseholdMember, 'hm_1', 'storage_bytes', { limit: '1024' }));

    expect(quotas.setQuota).toHaveBeenCalledWith(QuotaScope.HouseholdMember, 'hm_1', 'storage_bytes', {
      limit: '1024',
    });
  });

  it('rejects an unknown resource before touching the service', () => {
    expect(() => controller.set(QuotaScope.User, 'user_1', 'bogus_resource', { limit: '1' })).toThrow(
      BadRequestException,
    );
    expect(quotas.setQuota).not.toHaveBeenCalled();
  });
});

function stubQuotaView(overrides?: Partial<QuotaView>): QuotaView {
  return {
    id: 'q_1',
    scope: QuotaScope.Household,
    scopeId: null,
    householdId: null,
    resource: 'household_member_count',
    limit: '8',
    period: null,
    softOverage: false,
    enforced: true,
    description: null,
    createdById: 'admin_1',
    updatedById: 'admin_1',

    ...overrides,
  };
}
