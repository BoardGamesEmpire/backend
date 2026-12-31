import { AuditContextService } from '@bge/actor-context';
import { ImportDispatcherService } from '@bge/game-import';
import { GatewayRegistryService, GatewayRoutingRefusedError } from '@bge/gateway-registry';
import { createTestingModuleWithDb } from '@bge/testing';
import { Logger } from '@nestjs/common';
import { CoordinatorService } from './coordinator.service';
import { GameImportEnqueuerService } from './services/game-import-enqueuer.service';
import { ImportBatchStarterService } from './services/import-batch-starter.service';

// Mocked, so these specs hold whatever version the workspace is at.
jest.mock('@bge/version', () => ({ BGE_VERSION: '0.4.1' }));

describe('CoordinatorService', () => {
  let service: CoordinatorService;
  let registry: jest.Mocked<Pick<GatewayRegistryService, 'connect' | 'reinterview'>>;

  beforeEach(async () => {
    const { module } = await createTestingModuleWithDb({
      providers: [
        CoordinatorService,
        {
          provide: GatewayRegistryService,
          useValue: {
            connect: jest.fn(),
            disconnect: jest.fn(),
            isConnected: jest.fn(),
            connectedGatewayIds: jest.fn().mockReturnValue([]),
            reportSuccess: jest.fn(),
            reportFailure: jest.fn(),
            reinterview: jest.fn().mockResolvedValue(undefined),
          } satisfies Partial<jest.Mocked<GatewayRegistryService>>,
        },
        GameImportEnqueuerService,
        ImportBatchStarterService,
        { provide: AuditContextService, useValue: { getActor: jest.fn().mockReturnValue(null) } },
        {
          provide: ImportDispatcherService,
          useValue: {
            dispatch: jest.fn(),
            plan: jest.fn(),
          } satisfies Partial<jest.Mocked<ImportDispatcherService>>,
        },
      ],
    });

    service = module.get<CoordinatorService>(CoordinatorService);
    registry = module.get(GatewayRegistryService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('answers Ping with the server version the build was stamped with (#2018)', () => {
    expect(service.ping({ correlationId: 'c-1' })).toMatchObject({
      correlationId: 'c-1',
      coordinatorVersion: '0.4.1',
    });
  });

  // #715: an admin asks for an interview now. The answer's error is for the
  // api's logs; the api sends its client a translated message instead.
  describe('reinterviewGateway', () => {
    afterEach(() => jest.restoreAllMocks());

    it('interviews the DataGateway through the registry', async () => {
      await expect(service.reinterviewGateway({ gatewayId: 'gw-1' })).resolves.toEqual({ success: true });

      expect(registry.reinterview).toHaveBeenCalledWith('gw-1');
    });

    it("answers the registry's refusal as a failure, and logs it", async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      registry.reinterview.mockRejectedValue(new GatewayRoutingRefusedError('gw-1', 'disabled'));

      await expect(service.reinterviewGateway({ gatewayId: 'gw-1' })).resolves.toEqual({
        success: false,
        error: 'DataGateway gw-1 is disabled',
        refusalReason: 'disabled',
      });
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('DataGateway gw-1 is disabled'));
    });

    it("answers a failed interview as a failure carrying the interview's error", async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      registry.reinterview.mockRejectedValue(new Error('Describe failed'));

      await expect(service.reinterviewGateway({ gatewayId: 'gw-1' })).resolves.toEqual({
        success: false,
        error: 'Describe failed',
      });
    });

    // The api turns the reason into copy that names the admin's fix, which
    // differs between a plugin that isn't served and one that isn't loaded.
    it('reports the refusal reason when the registry refuses an interview (#1083)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      registry.reinterview.mockRejectedValue(new GatewayRoutingRefusedError('gw-1', 'plugin_not_loaded'));

      const answer = await service.reinterviewGateway({ gatewayId: 'gw-1' });

      expect(answer).toEqual(expect.objectContaining({ success: false, refusalReason: 'plugin_not_loaded' }));
    });

    it('reports no refusal reason when the interview fails for another cause (#1083)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      registry.reinterview.mockRejectedValue(new Error('Describe failed'));

      const answer = await service.reinterviewGateway({ gatewayId: 'gw-1' });

      expect(answer).not.toHaveProperty('refusalReason');
    });
  });

  describe('connectGateway', () => {
    const request = {
      gatewayId: 'gw-1',
      connectionUrl: 'gateway.example',
      connectionPort: 50051,
      authType: 'None',
    };

    afterEach(() => jest.restoreAllMocks());

    it('reports the refusal reason when the registry refuses a connect (#1083)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      registry.connect.mockRejectedValue(new GatewayRoutingRefusedError('gw-1', 'unknown'));

      await expect(service.connectGateway(request)).resolves.toEqual({
        success: false,
        error: "DataGateway gw-1 doesn't exist, or was deleted",
        refusalReason: 'unknown',
      });
    });

    it('reports no refusal reason when the connect fails for another cause (#1083)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      registry.connect.mockRejectedValue(new Error('14 UNAVAILABLE'));

      const answer = await service.connectGateway(request);

      expect(answer).toEqual({ success: false, error: '14 UNAVAILABLE' });
      expect(answer).not.toHaveProperty('refusalReason');
    });

    // The api sends the DataGateway's auth parameters as JSON text, and the
    // registry stores them as an object. Valid JSON that isn't an object
    // stops here instead of reaching the registry (#1322).
    it.each([
      ['a number', '5'],
      ['null', 'null'],
      ['an array', '[]'],
    ])(
      'refuses auth parameters that are JSON but not an object, without calling the registry (#1322): %s',
      async (_label, authParametersJson) => {
        jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

        const answer = await service.connectGateway({ ...request, authParametersJson });

        expect(answer).toEqual({ success: false, error: 'authParametersJson must be a JSON object' });
        expect(answer).not.toHaveProperty('refusalReason');
        expect(registry.connect).not.toHaveBeenCalled();
      },
    );

    it('answers auth parameters that are not JSON with the parse error, without calling the registry (#1322)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      const answer = await service.connectGateway({ ...request, authParametersJson: '{' });

      expect(answer).toEqual({ success: false, error: expect.stringContaining('JSON') });
      expect(registry.connect).not.toHaveBeenCalled();
    });

    it('passes object auth parameters to the registry (#1322)', async () => {
      registry.connect.mockResolvedValue(undefined);

      await expect(service.connectGateway({ ...request, authParametersJson: '{"token":"t"}' })).resolves.toEqual({
        success: true,
      });

      expect(registry.connect).toHaveBeenCalledWith(expect.objectContaining({ authParameters: { token: 't' } }));
    });
  });
});
