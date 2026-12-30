import { GatewayGameSearchService, GatewayProductSearchService } from '@bge/gateway-game-search';
import { createTestingModuleWithDb } from '@bge/testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { lastValueFrom, of } from 'rxjs';
import { CoordinatorController } from './coordinator.controller';
import { CoordinatorService } from './coordinator.service';
import { GameImportEnqueuerService } from './services/game-import-enqueuer.service';
import { ProductImportEnqueuerService } from './services/product-import-enqueuer.service';

describe('CoordinatorController', () => {
  let controller: CoordinatorController;
  let coordinatorService: jest.Mocked<Pick<CoordinatorService, 'reinterviewGateway'>>;
  let gameSearchService: jest.Mocked<Pick<GatewayGameSearchService, 'findUpstreamAccount' | 'fetchFamilyGames'>>;
  let productSearchService: jest.Mocked<Pick<GatewayProductSearchService, 'searchProducts' | 'fetchProductsForGame'>>;

  beforeEach(async () => {
    const { module } = await createTestingModuleWithDb({
      controllers: [CoordinatorController],
      providers: [
        {
          provide: CoordinatorService,
          useValue: {
            ping: jest.fn(),
            healthCheck: jest.fn(),
            connectGateway: jest.fn(),
            disconnectGateway: jest.fn(),
            reinterviewGateway: jest.fn().mockResolvedValue({ success: true }),
          } satisfies Partial<jest.Mocked<CoordinatorService>>,
        },
        {
          provide: GatewayGameSearchService,
          useValue: {
            searchGames: jest.fn(),
            fetchGame: jest.fn(),
            fetchExpansions: jest.fn(),
            fetchFamilyGames: jest.fn(),
            findUpstreamAccount: jest.fn(),
          } satisfies Partial<jest.Mocked<GatewayGameSearchService>>,
        },
        {
          provide: GatewayProductSearchService,
          useValue: {
            searchProducts: jest.fn(),
            fetchProductsForGame: jest.fn(),
          } satisfies Partial<jest.Mocked<GatewayProductSearchService>>,
        },
        {
          provide: GameImportEnqueuerService,
          useValue: {
            enqueue: jest.fn(),
          } satisfies Partial<jest.Mocked<GameImportEnqueuerService>>,
        },
        {
          provide: ProductImportEnqueuerService,
          useValue: {
            enqueue: jest.fn(),
          } satisfies Partial<jest.Mocked<ProductImportEnqueuerService>>,
        },
      ],
    });

    controller = module.get<CoordinatorController>(CoordinatorController);
    coordinatorService = module.get(CoordinatorService);
    gameSearchService = module.get(GatewayGameSearchService);
    productSearchService = module.get(GatewayProductSearchService);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('hands a re-interview to the coordinator service (#715)', async () => {
    await expect(controller.reinterviewGateway({ gatewayId: 'gw-1' })).resolves.toEqual({ success: true });

    expect(coordinatorService.reinterviewGateway).toHaveBeenCalledWith({ gatewayId: 'gw-1' });
  });

  it('hands an upstream account lookup to the DataGateway search service, and relays its answer (#1226)', async () => {
    const request: proto.CoordinatorFindUpstreamAccountRequest = {
      correlationId: 'c',
      gatewayId: 'bgg',
      username: 'Ada',
    };
    const answer: proto.CoordinatorFindUpstreamAccountResponse = {
      correlationId: 'c',
      gatewayId: 'bgg',
      status: proto.ResultStatus.RESULT_STATUS_RESULT,
      account: { externalId: 'Ada', displayName: 'Ada' },
    };
    gameSearchService.findUpstreamAccount.mockReturnValue(of(answer));

    await expect(lastValueFrom(controller.findUpstreamAccount(request))).resolves.toEqual(answer);
    expect(gameSearchService.findUpstreamAccount).toHaveBeenCalledWith(request);
  });

  it('hands a family page to the DataGateway search service, and relays its frames (#1450)', async () => {
    const request: proto.CoordinatorFetchFamilyGamesRequest = {
      correlationId: 'c',
      gatewayId: 'bgg',
      familyExternalId: '3',
      limit: 20,
      offset: 0,
    };
    const done: proto.SearchGameResult = {
      correlationId: 'c',
      gatewayId: 'bgg',
      status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      total: 37,
    };
    gameSearchService.fetchFamilyGames.mockReturnValue(of(done));

    await expect(lastValueFrom(controller.fetchFamilyGames(request))).resolves.toEqual(done);
    expect(gameSearchService.fetchFamilyGames).toHaveBeenCalledWith(request);
  });

  it.each([
    ['searchProducts', { correlationId: 'c', query: 'handbook', gatewayIds: [], limit: 20, offset: 0 }],
    ['fetchProductsForGame', { correlationId: 'c', gatewayId: 'bgg', gameExternalId: '13', limit: 20, offset: 0 }],
  ] as const)(
    'hands %s to the DataGateway product search service, and relays its frames (#1574)',
    async (method, ask) => {
      const request = { ...ask, productKinds: [] };
      const done: proto.SearchProductResult = {
        correlationId: 'c',
        gatewayId: 'bgg',
        status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
        hasMore: true,
      };
      productSearchService[method].mockReturnValue(of(done));

      await expect(lastValueFrom(controller[method](request as never))).resolves.toEqual(done);
      expect(productSearchService[method]).toHaveBeenCalledWith(request);
    },
  );
});
