import { Action, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { createTestingModuleWithDb } from '@bge/testing';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AllowAnonymous } from '@thallesp/nestjs-better-auth';
import { ProductController } from './product.controller';
import { ProductService } from './product.service';

describe('ProductController', () => {
  let controller: ProductController;
  let service: Record<'getProduct', jest.Mock>;

  beforeEach(async () => {
    service = { getProduct: jest.fn() };

    const { module } = await createTestingModuleWithDb({
      controllers: [ProductController],
      providers: [{ provide: ProductService, useValue: service }],
      overrideGuards: [PoliciesGuard],
    });

    controller = module.get(ProductController);
  });

  it('answers the product under a product key (#1571)', async () => {
    const product = { id: 'product-1' };
    service.getProduct.mockResolvedValue(product);

    await expect(controller.getProduct('product-1')).resolves.toEqual({ product });
    expect(service.getProduct).toHaveBeenCalledWith('product-1');
  });

  it.each([
    ['getProduct', Action.read],
    ['createProduct', Action.create],
    ['updateProduct', Action.update],
    ['deleteProduct', Action.delete],
    ['setGameLink', Action.update],
    ['removeGameLink', Action.update],
  ] as const)('lets only a holder of the permission through %s, behind PoliciesGuard (#1571)', (route, action) => {
    const handler = ProductController.prototype[route];
    const policies = Reflect.getMetadata(CHECK_POLICIES_KEY, handler) as Array<(ability: AppAbility) => boolean>;
    const can = jest.fn();
    const ability = { can } as unknown as AppAbility;

    expect(Reflect.getMetadata(GUARDS_METADATA, ProductController)).toEqual([PoliciesGuard]);
    expect(Reflect.getMetadata(AllowAnonymous().KEY, handler)).toBeUndefined();
    expect(policies).toHaveLength(1);

    can.mockReturnValue(true);
    expect(policies[0](ability)).toBe(true);
    can.mockReturnValue(false);
    expect(policies[0](ability)).toBe(false);
    expect(can).toHaveBeenNthCalledWith(1, action, ResourceType.Product);
  });
});
