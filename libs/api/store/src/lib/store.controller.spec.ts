import { createTestingModuleWithDb } from '@bge/testing';
import { ListStoresQueryDto } from './dto/list-stores.query.dto';
import { StoreController } from './store.controller';
import { StoreService } from './store.service';

describe('StoreController', () => {
  let controller: StoreController;
  let service: { list: jest.Mock };

  beforeEach(async () => {
    service = { list: jest.fn() };

    const { module } = await createTestingModuleWithDb({
      controllers: [StoreController],
      providers: [{ provide: StoreService, useValue: service }],
    });

    controller = module.get(StoreController);
  });

  it('answers the stores under a stores key (#933)', async () => {
    const stores = [{ id: 'a', name: 'GOG', retiredAt: null, siteUrl: 'https://www.gog.com/' }];
    service.list.mockResolvedValue(stores);
    const query = new ListStoresQueryDto();

    await expect(controller.list(query)).resolves.toEqual({ stores });
    expect(service.list).toHaveBeenCalledWith(query);
  });
});
