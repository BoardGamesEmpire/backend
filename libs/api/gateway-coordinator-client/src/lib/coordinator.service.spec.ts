import type { SystemActorScope } from '@bge/actor-context';
import { AuditContextModule } from '@bge/actor-context';
import { createTestingModuleWithDb } from '@bge/testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { Logger } from '@nestjs/common';
import type { ClientGrpc } from '@nestjs/microservices';
import { ClientGrpcProxy } from '@nestjs/microservices';
import { ClsModule } from 'nestjs-cls';
import { firstValueFrom, of } from 'rxjs';
import { COORDINATOR_SERVICE_TOKEN } from './constants';
import { GatewayCoordinatorClientService } from './coordinator.service';

describe('GatewayCoordinatorClientService', () => {
  let service: GatewayCoordinatorClientService;

  beforeEach(async () => {
    const { module } = await createTestingModuleWithDb({
      imports: [AuditContextModule, ClsModule.forRoot({ global: true })],
      providers: [
        GatewayCoordinatorClientService,
        {
          provide: COORDINATOR_SERVICE_TOKEN,
          useValue: ClientGrpcProxy,
        },
      ],
    });

    service = module.get(GatewayCoordinatorClientService);
  });

  it('should be defined', () => {
    expect(service).toBeTruthy();
  });
});

describe('GatewayCoordinatorClientService.findUpstreamAccount', () => {
  it('sends the lookup to the coordinator and answers what it answers (#1226)', async () => {
    const answer = {
      correlationId: 'c',
      gatewayId: 'gw-1',
      status: proto.ResultStatus.RESULT_STATUS_NOT_FOUND,
    } satisfies proto.CoordinatorFindUpstreamAccountResponse;
    const stub = { findUpstreamAccount: jest.fn().mockReturnValue(of(answer)) };
    const client = { getService: jest.fn().mockReturnValue(stub) } as unknown as ClientGrpc;
    const service = new GatewayCoordinatorClientService(client, {} as SystemActorScope);
    const request = { correlationId: 'c', gatewayId: 'gw-1', username: 'Ada' };

    service.onModuleInit();
    try {
      await expect(firstValueFrom(service.findUpstreamAccount(request))).resolves.toEqual(answer);
      expect(stub.findUpstreamAccount).toHaveBeenCalledWith(request);
    } finally {
      service.onModuleDestroy();
    }
  });
});

describe('GatewayCoordinatorClientService.fetchFamilyGames', () => {
  it('sends the family page request to the coordinator and relays its frames (#1450)', async () => {
    const done = {
      correlationId: 'c',
      gatewayId: 'gw-1',
      status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      total: 37,
    } satisfies proto.SearchGameResult;
    const stub = { fetchFamilyGames: jest.fn().mockReturnValue(of(done)) };
    const client = { getService: jest.fn().mockReturnValue(stub) } as unknown as ClientGrpc;
    const service = new GatewayCoordinatorClientService(client, {} as SystemActorScope);
    const request = { correlationId: 'c', gatewayId: 'gw-1', familyExternalId: '3', limit: 20, offset: 0 };

    service.onModuleInit();
    try {
      await expect(firstValueFrom(service.fetchFamilyGames(request))).resolves.toEqual(done);
      expect(stub.fetchFamilyGames).toHaveBeenCalledWith(request);
    } finally {
      service.onModuleDestroy();
    }
  });
});

describe('GatewayCoordinatorClientService product lists', () => {
  it.each([
    ['searchProducts', { correlationId: 'c', query: 'handbook', gatewayIds: [], limit: 20, offset: 0 }],
    ['fetchProductsForGame', { correlationId: 'c', gatewayId: 'gw-1', gameExternalId: '13', limit: 20, offset: 0 }],
  ] as const)('sends %s to the coordinator and relays its frames (#1574)', async (method, ask) => {
    const request = { ...ask, productKinds: [] };
    const done = {
      correlationId: 'c',
      gatewayId: 'gw-1',
      status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE,
      hasMore: false,
    } satisfies proto.SearchProductResult;
    const stub = { [method]: jest.fn().mockReturnValue(of(done)) };
    const client = { getService: jest.fn().mockReturnValue(stub) } as unknown as ClientGrpc;
    const service = new GatewayCoordinatorClientService(client, {} as SystemActorScope);

    service.onModuleInit();
    try {
      await expect(firstValueFrom(service[method](request as never))).resolves.toEqual(done);
      expect(stub[method]).toHaveBeenCalledWith(request);
    } finally {
      service.onModuleDestroy();
    }
  });
});

describe('GatewayCoordinatorClientService.reinterviewGateway', () => {
  it('sends the request to the coordinator (#715)', async () => {
    const stub = { reinterviewGateway: jest.fn().mockReturnValue(of({ success: true })) };
    const client = { getService: jest.fn().mockReturnValue(stub) } as unknown as ClientGrpc;
    const service = new GatewayCoordinatorClientService(client, {} as SystemActorScope);

    service.onModuleInit();
    try {
      await expect(firstValueFrom(service.reinterviewGateway({ gatewayId: 'gw-1' }))).resolves.toEqual({
        success: true,
      });
      expect(stub.reinterviewGateway).toHaveBeenCalledWith({ gatewayId: 'gw-1' });
    } finally {
      service.onModuleDestroy();
    }
  });
});

describe('GatewayCoordinatorClientService ping', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  // nestjs-pino drops an argument after the message, so the response passed
  // there never reached the log: it goes in the line.
  it("logs the coordinator's answer in the line", async () => {
    jest.useFakeTimers();
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    const answer = { correlationId: 'c-1', timestampMs: '1765000000000', coordinatorVersion: '1.2.3' };
    const stub = { ping: jest.fn().mockReturnValue(of(answer)) };
    const client = { getService: jest.fn().mockReturnValue(stub) } as unknown as ClientGrpc;
    const scope = { runObservable: (_reason: string, run: () => unknown) => run() } as unknown as SystemActorScope;
    const service = new GatewayCoordinatorClientService(client, scope);

    service.onModuleInit();
    try {
      await jest.advanceTimersByTimeAsync(60_000);

      expect(log).toHaveBeenCalledWith(
        'Coordinator ping: correlationId=c-1 coordinatorVersion=1.2.3 timestampMs=1765000000000',
      );
    } finally {
      service.onModuleDestroy();
    }
  });
});
