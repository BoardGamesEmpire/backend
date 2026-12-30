import { SystemActorScope } from '@bge/actor-context';
import { logFailure } from '@bge/logger';
import * as proto from '@boardgamesempire/proto-gateway';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { ClientGrpc } from '@nestjs/microservices';
import * as crypto from 'node:crypto';
import { interval, Observable, Subscription } from 'rxjs';
import { map, mergeMap, tap } from 'rxjs/operators';
import { COORDINATOR_SERVICE_TOKEN } from './constants';

@Injectable()
export class GatewayCoordinatorClientService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GatewayCoordinatorClientService.name);
  private coordinatorService!: proto.CoordinatorServiceClient;
  private pingSubscription!: Subscription;

  constructor(
    @Inject(COORDINATOR_SERVICE_TOKEN)
    private readonly client: ClientGrpc,
    private readonly systemActorScope: SystemActorScope,
  ) {}

  onModuleInit(): void {
    this.coordinatorService = this.client.getService<proto.CoordinatorServiceClient>('CoordinatorService');

    // TODO: more robust health check with retries and backoff
    const PING_INTERVAL_MS = 1000 * 60;
    this.pingSubscription = interval(PING_INTERVAL_MS)
      .pipe(
        map(() => crypto.randomUUID()),
        tap((correlationId) => this.logger.debug(`Pinging coordinator with correlationId=${correlationId}`)),
        // Each ping runs in its own system-actor CLS scope. The outbound
        // gRPC interceptor reads the actor from CLS and writes `x-bge-actor`
        // metadata; the coordinator's inbound interceptor accepts the
        // `system` actor with reason `coordinator-ping` and records it in
        // the audit log. This is the sanctioned path for service-level
        // traffic — `mergeMap` would otherwise emit outside any CLS scope.
        mergeMap((correlationId) =>
          this.systemActorScope.runObservable('coordinator-ping', () => this.ping(correlationId)),
        ),
      )
      .subscribe({
        // In the line: nestjs-pino drops an argument after the message.
        next: (response) =>
          this.logger.log(
            `Coordinator ping: correlationId=${response.correlationId} ` +
              `coordinatorVersion=${response.coordinatorVersion} timestampMs=${response.timestampMs}`,
          ),
        error: (err) => logFailure(this.logger, 'Coordinator ping error', err),
      });
  }

  onModuleDestroy(): void {
    this.pingSubscription?.unsubscribe();
  }

  ping(correlationId?: string): Observable<proto.PingResponse> {
    return this.coordinatorService.ping({ correlationId });
  }

  connectGateway(request: proto.ConnectGatewayRequest): Observable<proto.ConnectGatewayResponse> {
    return this.coordinatorService.connectGateway(request);
  }

  disconnectGateway(request: proto.DisconnectGatewayRequest): Observable<proto.DisconnectGatewayResponse> {
    return this.coordinatorService.disconnectGateway(request);
  }

  // Waits for the interview, with no deadline yet (#722).
  reinterviewGateway(request: proto.ReinterviewGatewayRequest): Observable<proto.ReinterviewGatewayResponse> {
    return this.coordinatorService.reinterviewGateway(request);
  }

  searchGames(request: proto.SearchGamesRequest): Observable<proto.SearchGameResult> {
    return this.coordinatorService.searchGames(request);
  }

  fetchGame(request: proto.CoordinatorFetchGameRequest): Observable<proto.CoordinatorFetchGameResponse> {
    return this.coordinatorService.fetchGame(request);
  }

  fetchExpansions(request: proto.CoordinatorFetchExpansionsRequest): Observable<proto.SearchGameResult> {
    return this.coordinatorService.fetchExpansions(request);
  }

  /** Asks one DataGateway, through the coordinator, for a page of a family's games (#1450). */
  fetchFamilyGames(request: proto.CoordinatorFetchFamilyGamesRequest): Observable<proto.SearchGameResult> {
    return this.coordinatorService.fetchFamilyGames(request);
  }

  /** Searches the DataGateways for products, through the coordinator (#1574). */
  searchProducts(request: proto.CoordinatorSearchProductsRequest): Observable<proto.SearchProductResult> {
    return this.coordinatorService.searchProducts(request);
  }

  /** Asks one DataGateway, through the coordinator, for a page of a game's products (#1574). */
  fetchProductsForGame(request: proto.CoordinatorFetchProductsForGameRequest): Observable<proto.SearchProductResult> {
    return this.coordinatorService.fetchProductsForGame(request);
  }

  /** Asks one DataGateway, through the coordinator, for a user's upstream account (#1226). */
  findUpstreamAccount(
    request: proto.CoordinatorFindUpstreamAccountRequest,
  ): Observable<proto.CoordinatorFindUpstreamAccountResponse> {
    return this.coordinatorService.findUpstreamAccount(request);
  }

  startGameImport(request: proto.StartGameImportRequest): Observable<proto.StartGameImportResponse> {
    return this.coordinatorService.startGameImport(request);
  }

  /** Starts an import batch of products, through the coordinator (#1576). */
  startProductImport(request: proto.StartProductImportRequest): Observable<proto.StartProductImportResponse> {
    return this.coordinatorService.startProductImport(request);
  }
}
