import { GatewayCoordinatorClientService } from '@bge/coordinator';
import { Action, ResourceType } from '@bge/database';
import { CodedHttpException, SEARCH_LANGUAGE_INVALID, t } from '@bge/i18n';
import type { AppAbility, PolicyHandler } from '@bge/permissions';
import { AbilityService, CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { createMockAbilityService, createTestingModuleWithDb } from '@bge/testing';
import { createPrismaAbility } from '@casl/prisma';
import { defer, firstValueFrom, of } from 'rxjs';
import type { ImportProductDto } from './dto/product-import-start.dto';
import { ProductImportController } from './product-import.controller';
import { CORRELATION_ID_REUSED } from './utils/requested-games';

describe('ProductImportController (#1576)', () => {
  let controller: ProductImportController;
  let startProductImport: jest.Mock;

  beforeEach(async () => {
    startProductImport = jest.fn().mockReturnValue(
      of({
        correlationId: 'corr-1',
        batchId: 'batch-1',
        jobs: [{ gatewayId: 'bgg', externalId: 'thing:1', jobId: 'job-1' }],
      }),
    );

    const { module } = await createTestingModuleWithDb({
      controllers: [ProductImportController],
      overrideGuards: [PoliciesGuard],
      providers: [
        {
          provide: GatewayCoordinatorClientService,
          useValue: { startProductImport } satisfies Partial<jest.Mocked<GatewayCoordinatorClientService>>,
        },
        { provide: AbilityService, useValue: createMockAbilityService() },
      ],
    });

    controller = module.get(ProductImportController);
  });

  const handbook: ImportProductDto = { gatewayId: 'bgg', externalId: 'thing:1' };
  const start = (products: ImportProductDto[], searchLanguage: string | null | undefined = 'en') =>
    firstValueFrom(defer(() => controller.startImport({ correlationId: 'corr-1', products, searchLanguage })));

  const refusalOf = async (run: Promise<unknown>) => {
    const refusal: unknown = await run.catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(CodedHttpException);

    return refusal as CodedHttpException;
  };

  it('asks the coordinator to import the products, and answers a job for each', async () => {
    const response = await start([handbook, { gatewayId: 'igdb', externalId: 'thing:1' }], 'PT-br');

    expect(startProductImport).toHaveBeenCalledWith({
      correlationId: 'corr-1',
      products: [handbook, { gatewayId: 'igdb', externalId: 'thing:1' }],
      searchLanguage: 'pt-BR',
      userId: expect.any(String),
    });
    expect(response).toEqual({
      message: t('success.product_import.enqueued'),
      batchId: 'batch-1',
      correlationId: 'corr-1',
      jobs: [{ gatewayId: 'bgg', externalId: 'thing:1', jobId: 'job-1' }],
    });
  });

  it.each([null, '', '  '])('asks in no language unasked, sent %p (#39)', async (sent) => {
    await start([handbook], sent);

    expect(startProductImport.mock.calls[0][0].searchLanguage).toBeUndefined();
  });

  it('refuses what is no language tag, and starts nothing', async () => {
    const refusal = await refusalOf(start([handbook], 'english'));

    expect(refusal.getStatus()).toBe(400);
    expect(refusal.getResponse()).toMatchObject({ code: SEARCH_LANGUAGE_INVALID });
    expect(startProductImport).not.toHaveBeenCalled();
  });

  const productsInAll = (count: number): ImportProductDto[] =>
    Array.from({ length: count }, (_, index) => ({ gatewayId: 'bgg', externalId: `thing:${index}` }));

  it('takes 100 products', async () => {
    await expect(start(productsInAll(100))).resolves.toMatchObject({ batchId: 'batch-1' });
  });

  it('refuses more than 100 products, counting one listed twice, and starts nothing', async () => {
    const refusal = await refusalOf(start([...productsInAll(100), handbook]));

    expect(refusal.getStatus()).toBe(400);
    expect(refusal.getResponse()).toMatchObject({ code: 'IMPORT_TOO_MANY_PRODUCTS', max: 100, requested: 101 });
    expect(startProductImport).not.toHaveBeenCalled();
  });

  it('answers 409 when the correlation id started an import of different products', async () => {
    startProductImport.mockReturnValue(
      of({ correlationId: 'corr-1', batchId: '', jobs: [], refusalReason: CORRELATION_ID_REUSED }),
    );

    const refusal = await refusalOf(start([handbook]));

    expect(refusal.getStatus()).toBe(409);
    expect(refusal.getResponse()).toMatchObject({ code: 'IMPORT_CORRELATION_ID_REUSED' });
  });

  // Importing adds games too, so both are asked for (#1576).
  describe('who may import', () => {
    const handlers: PolicyHandler[] = Reflect.getMetadata(
      CHECK_POLICIES_KEY,
      ProductImportController.prototype.startImport,
    );

    const admits = (...subjects: ResourceType[]) => {
      const ability = createPrismaAbility(
        subjects.map((subject) => ({ action: Action.create, subject })),
      ) as AppAbility;

      return handlers.every((handler) => (typeof handler === 'function' ? handler(ability) : handler.handle(ability)));
    };

    it('admits an actor who may create products and games', () => {
      expect(admits(ResourceType.Product, ResourceType.Game)).toBe(true);
    });

    it('refuses an actor who may create products but not games', () => {
      expect(admits(ResourceType.Product)).toBe(false);
    });

    it('refuses an actor who may create games but not products', () => {
      expect(admits(ResourceType.Game)).toBe(false);
    });
  });
});
