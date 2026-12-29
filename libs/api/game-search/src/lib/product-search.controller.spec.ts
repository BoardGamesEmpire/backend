import { Action, ResourceType } from '@bge/database';
import type { AppAbility } from '@bge/permissions';
import { CHECK_POLICIES_KEY, PoliciesGuard } from '@bge/permissions';
import { createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { firstValueFrom, of } from 'rxjs';
import { ProductSearchQueryDto } from './dto/product-search-query.dto';
import { ProductsForGameQueryDto } from './dto/products-for-game-query.dto';
import { PRODUCT_SEARCH_PATH, PRODUCTS_FOR_GAME_PATH, ProductSearchController } from './product-search.controller';
import { ProductSearchService } from './product-search.service';

const answer = { correlationId: 'c1', resultsBySource: {}, sources: {} };

describe('ProductSearchController (#1574)', () => {
  let controller: ProductSearchController;
  const service = { search: jest.fn(), forGame: jest.fn() };

  beforeEach(async () => {
    const { module } = await createTestingModuleWithDb({
      controllers: [ProductSearchController],
      overrideGuards: [PoliciesGuard],
      providers: [{ provide: ProductSearchService, useValue: service }],
    });

    controller = module.get(ProductSearchController);
    service.search.mockReturnValue(of(answer));
    service.forGame.mockReturnValue(of(answer));
  });

  afterEach(() => jest.clearAllMocks());

  // The api withholds these paths' queries from logs and traces, so they must
  // be the addresses the routes are served at.
  it.each([
    ['search', PRODUCT_SEARCH_PATH],
    ['forGame', PRODUCTS_FOR_GAME_PATH],
  ] as const)('serves %s at the path whose query the api withholds (#876)', (handler, path) => {
    const base = Reflect.getMetadata(PATH_METADATA, ProductSearchController);
    const route = Reflect.getMetadata(PATH_METADATA, ProductSearchController.prototype[handler]);

    expect(`/api/${base}${route === '/' ? '' : `/${route}`}`).toBe(path);
  });

  it.each(['search', 'forGame'] as const)('requires Product read for %s', (handler) => {
    const [policy] = Reflect.getMetadata(CHECK_POLICIES_KEY, ProductSearchController.prototype[handler]);
    const can = jest.fn().mockReturnValue(true);

    policy({ can } as unknown as AppAbility);

    expect(can).toHaveBeenCalledWith(Action.read, ResourceType.Product);
  });

  it('delegates to the service with each query', async () => {
    const search = plainToInstance(ProductSearchQueryDto, { query: 'dice' });
    const forGame = plainToInstance(ProductsForGameQueryDto, { gameId: 'g1' });

    await firstValueFrom(controller.search(search));
    await firstValueFrom(controller.forGame(forGame));

    expect(service.search).toHaveBeenCalledWith(search);
    expect(service.forGame).toHaveBeenCalledWith(forGame);
  });

  // The path's query is withheld for naming what someone looks at, so the log
  // line names the DataGateway alone (#876).
  it('logs only the DataGateway of a request for a game’s products', async () => {
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

    try {
      await firstValueFrom(
        controller.forGame(plainToInstance(ProductsForGameQueryDto, { gatewayId: 'bgg', externalId: 'sekret-id' })),
      );
      await firstValueFrom(controller.forGame(plainToInstance(ProductsForGameQueryDto, { gameId: 'sekret-game' })));

      const logged = JSON.stringify(debug.mock.calls);
      expect(logged).toContain('bgg');
      expect(logged).not.toContain('sekret');
    } finally {
      debug.mockRestore();
    }
  });

  // An Admin can follow this line while the server runs (#876).
  it('leaves the search text out of its log line', async () => {
    const debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);

    try {
      await firstValueFrom(controller.search(plainToInstance(ProductSearchQueryDto, { query: 'sekret-text' })));

      expect(debug).toHaveBeenCalled();
      expect(JSON.stringify(debug.mock.calls)).not.toContain('sekret-text');
    } finally {
      debug.mockRestore();
    }
  });
});
