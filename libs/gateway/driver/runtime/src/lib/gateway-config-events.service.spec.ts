import { AuthType } from '@bge/database';
import type { Redis } from '@bge/redis';
import { Logger } from '@nestjs/common';
import { GATEWAY_CONFIG_UPDATE_CHANNEL } from './constants/gateway-registry.constants';
import { GatewayConfigEventsService } from './gateway-config-events.service';
import type { GatewayConfigEvent } from './interfaces/gateway-config-event.interface';
import { hashGatewayConfig } from './utils/hash-config';

type MessageHandler = (channel: string, message: string) => Promise<void> | void;

interface MockSubscriber {
  on: jest.Mock;
  quit: jest.Mock;
  subscribe: jest.Mock;
  unsubscribe: jest.Mock;
}

describe('GatewayConfigEventsService', () => {
  let errorSpy: jest.SpyInstance;
  let publish: jest.Mock;
  let subscriber: MockSubscriber;
  let service: GatewayConfigEventsService;

  const validEvent: GatewayConfigEvent = {
    changeType: 'updated',
    configHash: 'hash-1',
    gatewayId: 'gateway-1',
    timestamp: 1_763_380_800_000,
  };

  const deliveredHandler = (): MessageHandler => {
    const call = subscriber.on.mock.calls.find(([eventName]) => eventName === 'message');
    if (!call) {
      throw new Error("no 'message' handler registered");
    }

    return call[1] as MessageHandler;
  };

  beforeEach(() => {
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    subscriber = {
      on: jest.fn(),
      quit: jest.fn().mockResolvedValue('OK'),
      subscribe: jest.fn().mockResolvedValue(1),
      unsubscribe: jest.fn().mockResolvedValue(1),
    };
    publish = jest.fn().mockResolvedValue(1);
    const redis = {
      duplicate: jest.fn().mockReturnValue(subscriber),
      publish,
    } as unknown as Redis;

    service = new GatewayConfigEventsService(redis);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('publish', () => {
    // The hash is of a config that holds the credentials, and it goes to a
    // Redis channel. A log line leaves the hash out too: it has no key, so
    // whoever reads it could test guesses of a weak credential (#1963).
    it("publishes a DataGateway's config hash without its credentials, and logs neither (#1963)", async () => {
      const debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      const configHash = hashGatewayConfig({
        connectionUrl: 'gateway.example',
        connectionPort: 50051,
        authType: AuthType.Bearer,
        authParameters: { token: 'sekret' },
      });

      await service.publish({ ...validEvent, configHash });

      expect(publish).toHaveBeenCalledTimes(1);
      expect(publish.mock.calls[0][1]).not.toContain('sekret');
      expect(JSON.parse(publish.mock.calls[0][1])).toMatchObject({ configHash });
      expect(debugSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy.mock.calls[0][0]).not.toContain('sekret');
      expect(debugSpy.mock.calls[0][0]).toContain(validEvent.gatewayId);
      expect(debugSpy.mock.calls[0][0]).not.toContain(configHash);
    });
  });

  describe('subscribe', () => {
    // A message on the channel is outside data until a schema says otherwise:
    // a wrong-typed field must not reach the registry's invalidation (#1322).
    it('drops a message that fails its schema, logging the channel, and still handles the next (#1322)', async () => {
      const handler = jest.fn<Promise<void>, [GatewayConfigEvent]>().mockResolvedValue(undefined);
      await service.subscribe(handler);

      await deliveredHandler()(GATEWAY_CONFIG_UPDATE_CHANNEL, JSON.stringify({ ...validEvent, timestamp: 'now' }));
      await deliveredHandler()(GATEWAY_CONFIG_UPDATE_CHANNEL, JSON.stringify(validEvent));

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith(validEvent);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(GATEWAY_CONFIG_UPDATE_CHANNEL));
    });

    // Invalid JSON takes the same path as a failed schema: one error line
    // naming the channel, and the listener keeps serving (#1322).
    it('drops a message that is not JSON (#1322)', async () => {
      const handler = jest.fn<Promise<void>, [GatewayConfigEvent]>().mockResolvedValue(undefined);
      await service.subscribe(handler);

      await deliveredHandler()(GATEWAY_CONFIG_UPDATE_CHANNEL, 'not-json{');
      await deliveredHandler()(GATEWAY_CONFIG_UPDATE_CHANNEL, JSON.stringify(validEvent));

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith(validEvent);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(GATEWAY_CONFIG_UPDATE_CHANNEL));
    });
  });
});
