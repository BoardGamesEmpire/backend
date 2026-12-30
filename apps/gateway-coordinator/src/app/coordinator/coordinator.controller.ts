import { SkipActorContext } from '@bge/actor-context-transport';
import { CORRELATION_ID_REUSED } from '@bge/game-import';
import { GatewayGameSearchService, GatewayProductSearchService } from '@bge/gateway-game-search';
import type * as proto from '@boardgamesempire/proto-gateway';
import { CoordinatorServiceController, CoordinatorServiceControllerMethods } from '@boardgamesempire/proto-gateway';
import { Controller, Logger } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { from } from 'rxjs';
import { map } from 'rxjs/operators';
import { CoordinatorService } from './coordinator.service';
import { GameImportEnqueuerService } from './services/game-import-enqueuer.service';
import { ProductImportEnqueuerService } from './services/product-import-enqueuer.service';

@CoordinatorServiceControllerMethods()
@Controller()
export class CoordinatorController implements CoordinatorServiceController {
  private readonly logger = new Logger(CoordinatorController.name);

  constructor(
    private readonly coordinatorService: CoordinatorService,
    private readonly gameSearchService: GatewayGameSearchService,
    private readonly productSearchService: GatewayProductSearchService,
    private readonly gameImportEnqueuer: GameImportEnqueuerService,
    private readonly productImportEnqueuer: ProductImportEnqueuerService,
  ) {}

  ping(request: proto.PingRequest): proto.PingResponse {
    this.logger.log('Ping request received');
    return this.coordinatorService.ping(request);
  }

  // Health probes (k8s, load balancers, grpc_health_probe) call Check with no
  // actor metadata; exempt it from the global GrpcInternalActorInterceptor so
  // the probe doesn't come back UNAUTHENTICATED.
  @SkipActorContext()
  check(request: proto.HealthCheckRequest): proto.HealthCheckResponse {
    return this.coordinatorService.healthCheck(request);
  }

  connectGateway(request: proto.ConnectGatewayRequest): Promise<proto.ConnectGatewayResponse> {
    return this.coordinatorService.connectGateway(request);
  }

  disconnectGateway(request: proto.DisconnectGatewayRequest): proto.DisconnectGatewayResponse {
    return this.coordinatorService.disconnectGateway(request);
  }

  reinterviewGateway(request: proto.ReinterviewGatewayRequest): Promise<proto.ReinterviewGatewayResponse> {
    return this.coordinatorService.reinterviewGateway(request);
  }

  searchGames(request: proto.SearchGamesRequest): Observable<proto.SearchGameResult> {
    return this.gameSearchService.searchGames(request);
  }

  fetchGame(request: proto.CoordinatorFetchGameRequest): Observable<proto.CoordinatorFetchGameResponse> {
    return this.gameSearchService.fetchGame(request);
  }

  fetchExpansions(request: proto.CoordinatorFetchExpansionsRequest): Observable<proto.SearchGameResult> {
    return this.gameSearchService.fetchExpansions(request);
  }

  fetchFamilyGames(request: proto.CoordinatorFetchFamilyGamesRequest): Observable<proto.SearchGameResult> {
    return this.gameSearchService.fetchFamilyGames(request);
  }

  searchProducts(request: proto.CoordinatorSearchProductsRequest): Observable<proto.SearchProductResult> {
    return this.productSearchService.searchProducts(request);
  }

  fetchProductsForGame(request: proto.CoordinatorFetchProductsForGameRequest): Observable<proto.SearchProductResult> {
    return this.productSearchService.fetchProductsForGame(request);
  }

  findUpstreamAccount(
    request: proto.CoordinatorFindUpstreamAccountRequest,
  ): Observable<proto.CoordinatorFindUpstreamAccountResponse> {
    return this.gameSearchService.findUpstreamAccount(request);
  }

  /**
   * Starts one import batch for the requested games, or answers with the one an
   * earlier send of the same request started (#900).
   */
  startGameImport(request: proto.StartGameImportRequest): Observable<proto.StartGameImportResponse> {
    return from(
      this.gameImportEnqueuer.enqueue({
        correlationId: request.correlationId,
        // gRPC leaves an empty list out of a message.
        games: (request.games ?? []).map(({ gatewayId, externalId, expansionExternalIds }) => ({
          gatewayId,
          externalId,
          expansionExternalIds: expansionExternalIds ?? [],
        })),
        searchLanguage: request.searchLanguage ?? undefined,
        userId: request.userId ?? null,
      }),
    ).pipe(
      map((result): proto.StartGameImportResponse =>
        result.kind === 'queued'
          ? { correlationId: request.correlationId, batchId: result.batchId, jobs: result.jobs }
          : {
              correlationId: request.correlationId,
              batchId: '',
              jobs: [],
              refusalReason: CORRELATION_ID_REUSED,
            },
      ),
    );
  }

  /** As {@link startGameImport}, for products (#1576). */
  startProductImport(request: proto.StartProductImportRequest): Observable<proto.StartProductImportResponse> {
    return from(
      this.productImportEnqueuer.enqueue({
        correlationId: request.correlationId,
        // gRPC leaves an empty list out of a message.
        products: (request.products ?? []).map(({ gatewayId, externalId }) => ({ gatewayId, externalId })),
        searchLanguage: request.searchLanguage ?? undefined,
        userId: request.userId ?? null,
      }),
    ).pipe(
      map((result): proto.StartProductImportResponse =>
        result.kind === 'queued'
          ? { correlationId: request.correlationId, batchId: result.batchId, jobs: result.jobs }
          : {
              correlationId: request.correlationId,
              batchId: '',
              jobs: [],
              refusalReason: CORRELATION_ID_REUSED,
            },
      ),
    );
  }
}
