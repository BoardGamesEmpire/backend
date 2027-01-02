import type { Redis } from '@bge/redis';
import { Logger } from '@nestjs/common';
import type { PluginConfigReloadEvent } from './plugin-config-events.service';
import { PluginConfigEventsService } from './plugin-config-events.service';
import { PLUGIN_CONFIG_UPDATE_CHANNEL } from './plugin-config.constants';

type MessageHandler = (channel: string, message: string) => void;

interface MockSubscriber {
  on: jest.Mock;
  quit: jest.Mock;
  subscribe: jest.Mock;
  unsubscribe: jest.Mock;
}

describe('PluginConfigEventsService', () => {
  let publishMock: jest.Mock;
  let subscriber: MockSubscriber;
  let redis: Redis;
  let service: PluginConfigEventsService;

  const deliveredHandler = (): MessageHandler => {
    const call = subscriber.on.mock.calls.find(([eventName]) => eventName === 'message');
    if (!call) {
      throw new Error("no 'message' handler registered");
    }

    return call[1] as MessageHandler;
  };

  const listener = (eventName: string): ((...args: unknown[]) => void) => {
    const call = subscriber.on.mock.calls.find(([name]) => name === eventName);
    if (!call) {
      throw new Error(`no '${eventName}' listener registered`);
    }

    return call[1];
  };

  const flush = async (): Promise<void> => {
    await new Promise((resolve) => setImmediate(resolve));
  };

  beforeEach(() => {
    publishMock = jest.fn().mockResolvedValue(1);
    subscriber = {
      subscribe: jest.fn().mockResolvedValue(1),
      unsubscribe: jest.fn().mockResolvedValue(1),
      quit: jest.fn().mockResolvedValue('OK'),
      on: jest.fn(),
    };
    redis = {
      publish: publishMock,
      duplicate: jest.fn().mockReturnValue(subscriber),
    } as unknown as Redis;

    service = new PluginConfigEventsService(redis);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('publish', () => {
    it('publishes the reload event as JSON on the config channel', async () => {
      await service.publish({ slug: 'acme.demo-sink' });

      expect(publishMock).toHaveBeenCalledWith(
        PLUGIN_CONFIG_UPDATE_CHANNEL,
        JSON.stringify({ slug: 'acme.demo-sink' }),
      );
    });

    it('logs but does not throw when publish fails — the DB row remains the source of truth', async () => {
      publishMock.mockRejectedValue(new Error('redis down'));

      await expect(service.publish({ slug: 'acme.demo-sink' })).resolves.toBeUndefined();
    });
  });

  describe('subscribe', () => {
    it('subscribes a duplicated connection to the config channel', async () => {
      await service.subscribe(jest.fn());

      expect(redis.duplicate).toHaveBeenCalledTimes(1);
      expect(subscriber.subscribe).toHaveBeenCalledWith(PLUGIN_CONFIG_UPDATE_CHANNEL);
    });

    it('invokes the handler with the parsed event', async () => {
      const handler = jest.fn<Promise<void>, [PluginConfigReloadEvent]>().mockResolvedValue(undefined);
      await service.subscribe(handler);

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();

      expect(handler).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
    });

    it('ignores messages from other channels', async () => {
      const handler = jest.fn();
      await service.subscribe(handler);

      deliveredHandler()('some.other.channel', JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();

      expect(handler).not.toHaveBeenCalled();
    });

    // A message on the channel is outside data until a schema says otherwise:
    // a wrong-typed slug must not reach the config reload (#1322).
    it('drops a message that fails its schema, logging the channel, and still handles the next (#1322)', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const handler = jest.fn<Promise<void>, [PluginConfigReloadEvent]>().mockResolvedValue(undefined);
      await service.subscribe(handler);

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 5 }));
      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(PLUGIN_CONFIG_UPDATE_CHANNEL));
    });

    // Invalid JSON takes the same path as a failed schema: one error line
    // naming the channel, and the listener keeps serving (#1322).
    it('drops a message that is not JSON (#1322)', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const handler = jest.fn<Promise<void>, [PluginConfigReloadEvent]>().mockResolvedValue(undefined);
      await service.subscribe(handler);

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, 'not-json{');
      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();

      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining(PLUGIN_CONFIG_UPDATE_CHANNEL));
    });

    it('drops structurally invalid events (missing slug)', async () => {
      const handler = jest.fn();
      await service.subscribe(handler);

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({}));
      await flush();

      expect(handler).not.toHaveBeenCalled();
    });

    it('survives a throwing handler', async () => {
      const handler = jest.fn().mockRejectedValue(new Error('handler boom'));
      await service.subscribe(handler);

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();

      expect(handler).toHaveBeenCalledTimes(1);
    });

    it('logs a handler that rejects with something other than an Error, and still handles the next (#581)', async () => {
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const handler = jest.fn().mockRejectedValueOnce('handler boom').mockResolvedValue(undefined);
      await service.subscribe(handler);

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();

      expect(error).toHaveBeenCalledWith('Failed to handle config reload message: handler boom');
      expect(handler).toHaveBeenCalledTimes(2);
    });

    // `ready` comes after the first subscribe, so it only answers a reconnect (#2021).
    it('attaches the message handler before subscribing so no message can be missed', async () => {
      const order: string[] = [];
      subscriber.on.mockImplementation((eventName: string) => {
        order.push(`on ${eventName}`);
        return subscriber;
      });
      subscriber.subscribe.mockImplementation(async () => {
        order.push('subscribe');
        return 1;
      });

      await service.subscribe(jest.fn());

      expect(order).toEqual(['on error', 'on message', 'subscribe', 'on ready']);
    });

    // The driver's own resubscribe after a reconnect handles no rejection of
    // it, which ends the process. The service subscribes again on `ready`
    // itself, and a refusal repeated on every reconnect warns once (#2021).
    it('subscribes again after a reconnect, warning once of a refusal however often it repeats (#2021)', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const handler = jest.fn<Promise<void>, [PluginConfigReloadEvent]>().mockResolvedValue(undefined);
      await service.subscribe(handler);

      expect(redis.duplicate).toHaveBeenCalledWith({ autoResubscribe: false });
      expect(() => listener('error')(new Error('ECONNREFUSED'))).not.toThrow();

      subscriber.subscribe.mockRejectedValue(new Error('NOPERM'));
      listener('ready')();
      listener('ready')();
      await flush();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('NOPERM'));

      subscriber.subscribe.mockResolvedValueOnce(1);
      listener('ready')();
      await flush();
      listener('ready')();
      await flush();
      expect(subscriber.subscribe).toHaveBeenCalledTimes(5);
      expect(warnSpy).toHaveBeenCalledTimes(2);

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();
      expect(handler).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
    });

    it('does not subscribe a connection again once it is closed (#2021)', async () => {
      const unsubscribe = await service.subscribe(jest.fn());
      await unsubscribe();

      listener('ready')();
      await flush();

      expect(subscriber.subscribe).toHaveBeenCalledTimes(1);
    });

    it('rethrows a failed subscribe, quits the dead connection, and leaves the instance retryable', async () => {
      subscriber.subscribe.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.subscribe(jest.fn())).rejects.toThrow('redis down');
      expect(subscriber.quit).toHaveBeenCalledTimes(1);

      // No stuck state: a later attempt must be able to establish a real subscription.
      await expect(service.subscribe(jest.fn())).resolves.toBeInstanceOf(Function);
    });

    it('drops the handler of a failed subscribe, so a later connection never calls it (#581)', async () => {
      const failed = jest.fn();
      subscriber.subscribe.mockRejectedValueOnce(new Error('redis down'));
      await expect(service.subscribe(failed)).rejects.toThrow('redis down');

      await service.subscribe(jest.fn());
      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();

      expect(failed).not.toHaveBeenCalled();
    });

    it('does not leave a subscriber to tear down when subscribe failed', async () => {
      subscriber.subscribe.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.subscribe(jest.fn())).rejects.toThrow('redis down');
      subscriber.quit.mockClear();

      await service.onModuleDestroy();

      expect(subscriber.quit).not.toHaveBeenCalled();
    });

    // The server's settings snapshot and its secrets snapshot both refresh on
    // this channel, each on its own, over one Redis connection (#581).
    it('fans one connection out to every subscriber (#581)', async () => {
      const settings = jest.fn<Promise<void>, [PluginConfigReloadEvent]>().mockResolvedValue(undefined);
      const secrets = jest.fn<Promise<void>, [PluginConfigReloadEvent]>().mockResolvedValue(undefined);
      await service.subscribe(settings);
      await service.subscribe(secrets);

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();

      expect(redis.duplicate).toHaveBeenCalledTimes(1);
      expect(subscriber.subscribe).toHaveBeenCalledTimes(1);
      expect(settings).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
      expect(secrets).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
    });

    // Nest runs the module-init hooks of one module together, so the two
    // subscribers can arrive before either connection is up (#581).
    it('shares one connection between subscribers that arrive together (#581)', async () => {
      await Promise.all([service.subscribe(jest.fn()), service.subscribe(jest.fn())]);

      expect(redis.duplicate).toHaveBeenCalledTimes(1);
      expect(subscriber.subscribe).toHaveBeenCalledTimes(1);
    });

    it('hands the message to every subscriber when one of them throws (#581)', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const throwing = jest.fn().mockRejectedValue(new Error('handler boom'));
      const next = jest.fn<Promise<void>, [PluginConfigReloadEvent]>().mockResolvedValue(undefined);
      await service.subscribe(throwing);
      await service.subscribe(next);

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();

      expect(next).toHaveBeenCalledWith({ slug: 'acme.demo-sink' });
    });

    it('keeps the connection until the last subscriber leaves (#581)', async () => {
      const first = await service.subscribe(jest.fn());
      const remaining = jest.fn<Promise<void>, [PluginConfigReloadEvent]>().mockResolvedValue(undefined);
      const last = await service.subscribe(remaining);

      await first();
      expect(subscriber.quit).not.toHaveBeenCalled();

      deliveredHandler()(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify({ slug: 'acme.demo-sink' }));
      await flush();
      expect(remaining).toHaveBeenCalledTimes(1);

      await last();
      expect(subscriber.unsubscribe).toHaveBeenCalledWith(PLUGIN_CONFIG_UPDATE_CHANNEL);
      expect(subscriber.quit).toHaveBeenCalledTimes(1);
    });

    it('returns an unsubscribe function that tears the connection down', async () => {
      const unsubscribe = await service.subscribe(jest.fn());

      await unsubscribe();

      expect(subscriber.unsubscribe).toHaveBeenCalledWith(PLUGIN_CONFIG_UPDATE_CHANNEL);
      expect(subscriber.quit).toHaveBeenCalledTimes(1);
    });
  });

  describe('onModuleDestroy', () => {
    it('is a no-op without an active subscription', async () => {
      await expect(service.onModuleDestroy()).resolves.toBeUndefined();
    });

    it('cleans up the subscriber connection and tolerates cleanup errors', async () => {
      subscriber.quit.mockRejectedValue(new Error('already closed'));
      await service.subscribe(jest.fn());

      await expect(service.onModuleDestroy()).resolves.toBeUndefined();
      expect(subscriber.unsubscribe).toHaveBeenCalled();
    });

    // A shutdown that lands while the first subscribe is still connecting
    // must not leave that connection open once it comes up (#581).
    it('closes a connection that was still being opened when the module is destroyed (#581)', async () => {
      let subscribed: () => void = () => undefined;
      subscriber.subscribe.mockImplementationOnce(
        () =>
          new Promise<number>((resolve) => {
            subscribed = () => resolve(1);
          }),
      );

      const subscribing = service.subscribe(jest.fn());
      const destroying = service.onModuleDestroy();
      subscribed();
      await subscribing;
      await destroying;

      expect(subscriber.unsubscribe).toHaveBeenCalledWith(PLUGIN_CONFIG_UPDATE_CHANNEL);
      expect(subscriber.quit).toHaveBeenCalledTimes(1);
    });

    // A shutdown that lands while the first subscribe is failing has nothing
    // to close, and its own failure is the subscriber's to hear, not the
    // shutdown's (#581).
    it('resolves when the connection it waited on failed to open (#581)', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      let fail: (reason: Error) => void = () => undefined;
      subscriber.subscribe.mockImplementationOnce(
        () =>
          new Promise<number>((_resolve, reject) => {
            fail = reject;
          }),
      );

      const subscribing = service.subscribe(jest.fn());
      const subscribed = expect(subscribing).rejects.toThrow('redis refused');
      const destroying = service.onModuleDestroy();
      fail(new Error('redis refused'));

      await subscribed;
      await expect(destroying).resolves.toBeUndefined();
      expect(subscriber.quit).toHaveBeenCalledTimes(1);
    });

    it('logs a cleanup that rejects with something other than an Error, and finishes the other (#581)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      subscriber.unsubscribe.mockRejectedValue('redis gone');
      subscriber.quit.mockRejectedValue('already closed');
      await service.subscribe(jest.fn());

      await expect(service.onModuleDestroy()).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith('Error unsubscribing during cleanup: redis gone');
      expect(warn).toHaveBeenCalledWith('Error closing subscriber connection: already closed');
    });

    it('still quits the connection when unsubscribe rejects — no leaked subscriber', async () => {
      subscriber.unsubscribe.mockRejectedValue(new Error('redis gone'));
      await service.subscribe(jest.fn());

      await expect(service.onModuleDestroy()).resolves.toBeUndefined();
      expect(subscriber.quit).toHaveBeenCalledTimes(1);
    });
  });
});
