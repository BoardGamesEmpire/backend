import type { Actor } from '@bge/actor-context';
import { AuditContextModule, AuditContextService, PluginActorScope, SystemActorScope } from '@bge/actor-context';
// eslint-disable-next-line no-restricted-imports -- the spec stands in for the HTTP seam, which puts the request's user in scope
import { AuditContextInternalService } from '@bge/actor-context';
import type { AnalyticsBatch, AnalyticsSink } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { ClsModule, ClsService } from 'nestjs-cls';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  ANALYTICS_SHUTDOWN_WAIT_MS,
  AnalyticsDeliveryService,
  MAX_DELIVERIES_PER_SINK,
  SLOW_DELIVERY_WARNING_MS,
} from './analytics-delivery.service';
import type { AnalyticsRecipient } from './analytics-recipients.service';
import { AnalyticsSinkScope } from './analytics-sink-scope';

const DEVICE_ID = 'device-0123456789abcdef';

const batch = (): AnalyticsBatch => ({
  deviceId: DEVICE_ID,
  events: [
    {
      id: 'event-0123456789abcdef',
      name: 'collection.game_added',
      occurredAt: '2026-01-01T00:00:00Z',
      properties: { count: 1 },
    },
  ],
  schemaVersion: 1,
});

const recipient = (slug: string, deliver: AnalyticsSink['deliver']): AnalyticsRecipient => ({
  displayName: slug,
  id: `recipient-${slug}`,
  pluginId: `plugin-${slug}`,
  recipientPrivacyPolicyUrl: null,
  sink: { deliver },
  slug,
});

/** The unfinished deliveries of every held sink, so each test can end them all. */
const held: (() => void)[] = [];

/** A sink whose deliveries stay unfinished until the test ends them. */
function heldSink(slug: string) {
  const own: (() => void)[] = [];
  const deliver = jest.fn<Promise<void>, [AnalyticsBatch]>(
    () =>
      new Promise<void>((resolve) => {
        own.push(resolve);
        held.push(resolve);
      }),
  );

  return { deliver, endOne: () => own.shift()?.(), recipient: recipient(slug, deliver) };
}

/** Lets every settled delivery run its course. */
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn++) {
    await Promise.resolve();
  }
};

describe('AnalyticsDeliveryService (#49)', () => {
  let contextManager: AsyncLocalStorageContextManager;
  let module: TestingModule;
  let service: AnalyticsDeliveryService;
  let audit: AuditContextService;
  let cls: ClsService;
  let lines: string[];

  beforeAll(() => {
    // A real context manager: the default one carries nothing across a call,
    // so the trace spec would pass for nothing.
    contextManager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(contextManager);
  });

  afterAll(() => {
    contextManager.disable();
    context.disable();
  });

  beforeEach(async () => {
    lines = [];

    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }

    module = await Test.createTestingModule({
      imports: [ClsModule.forRoot({ global: true, middleware: { mount: false } }), AuditContextModule],
      providers: [AnalyticsDeliveryService, AnalyticsSinkScope],
    }).compile();

    service = module.get(AnalyticsDeliveryService);
    audit = module.get(AuditContextService);
    cls = module.get(ClsService);
    // Nest's own lines about building the module.
    lines = [];
  });

  afterEach(async () => {
    jest.useRealTimers();
    // Closing the module waits for what is still running.
    held.splice(0).forEach((end) => end());
    await module.close();
    jest.restoreAllMocks();
  });

  /** Runs `work` in the scope a signed-in user's request has. */
  const asUser = (work: () => void): void => {
    const user: Actor = { kind: 'user', userId: 'user-secret-1' };

    module
      .get(AuditContextInternalService)
      .runWith({ actor: user, correlationId: 'request-1', locale: 'de-request', source: 'http' }, work);
  };

  /** A service of its own, built in whatever context the caller is in. */
  const buildHere = (): AnalyticsDeliveryService =>
    new AnalyticsDeliveryService(new AnalyticsSinkScope(module.get(SystemActorScope), module.get(PluginActorScope)));

  /** Everything the current scope holds, as text. */
  const scopeText = (): string => JSON.stringify(cls.get() ?? {});

  it('tells a sink nothing about the user who sent the batch (#49)', async () => {
    let seen: { actor: Actor | null; correlationId: string | null; scope: string } | undefined;
    const sink = recipient('a', async () => {
      seen = { actor: audit.getActor(), correlationId: audit.getCorrelationId(), scope: scopeText() };
    });

    asUser(() => {
      // The request's scope really does hold what the sink must not see.
      expect(scopeText()).toContain('user-secret-1');
      service.accept(batch(), [sink]);
    });
    await settle();

    expect(seen?.actor).toEqual({
      kind: 'plugin',
      pluginId: 'plugin-a',
      trigger: { kind: 'system', reason: 'analytics-delivery' },
      unit: { scopeType: 'Server' },
    });
    expect(seen?.correlationId).toEqual(expect.any(String));
    expect(seen?.correlationId).not.toBe('request-1');
    expect(seen?.scope).not.toContain('user-secret-1');
    // Nothing else the request resolved, such as the user's locale, either.
    expect(seen?.scope).not.toContain('de-request');
  });

  it('runs as a system task of its own, wherever the server built the service (#49)', async () => {
    let seen: { actor: Actor | null; correlationId: string | null } | undefined;
    const sink = recipient('a', async () => {
      seen = { actor: audit.getActor(), correlationId: audit.getCorrelationId() };
    });

    // Built inside a user's scope, so that is the context a delivery goes back
    // to, and only the system scope stands between the sink and the user.
    asUser(() => {
      buildHere().accept(batch(), [sink]);
    });
    await settle();

    expect(seen?.actor).toEqual(expect.objectContaining({ trigger: { kind: 'system', reason: 'analytics-delivery' } }));
    expect(seen?.correlationId).not.toBe('request-1');
  });

  it('does not join the trace of the request that sent the batch (#49)', async () => {
    const span = trace.wrapSpanContext({ spanId: '1'.repeat(16), traceFlags: 1, traceId: '2'.repeat(32) });
    const seen: unknown[] = [];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {
      seen.push(trace.getActiveSpan());
    });
    const sink = recipient('a', async () => {
      seen.push(trace.getActiveSpan());
      await Promise.resolve();
      seen.push(trace.getActiveSpan());

      throw new Error('broken');
    });

    context.with(trace.setSpan(context.active(), span), () => {
      expect(trace.getActiveSpan()).toBe(span);
      // Built inside the span as well: wherever the server was when it built
      // the service, a delivery is part of no trace.
      buildHere().accept(batch(), [sink]);
    });
    await settle();

    // In the sink, after an await there, and in the server's own line about it.
    expect(seen).toEqual([undefined, undefined, undefined]);
  });

  it('carries nothing else the request holds in async storage, such as its logger (#49)', async () => {
    // Stands for the request logger's store, whose lines carry the request.
    const requestStore = new AsyncLocalStorage<string>();
    const seen: (string | undefined)[] = [];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {
      seen.push(requestStore.getStore());
    });
    const sink = recipient('a', async () => {
      seen.push(requestStore.getStore());
      await Promise.resolve();
      seen.push(requestStore.getStore());

      throw new Error('broken');
    });

    requestStore.run('the request', () => service.accept(batch(), [sink]));
    await settle();

    // In the sink, after an await there, and in the server's own line about it.
    expect(seen).toEqual([undefined, undefined, undefined]);
  });

  it('returns before a sink has finished', () => {
    const sink = heldSink('a');

    expect(service.accept(batch(), [sink.recipient])).toBe(true);
    expect(sink.deliver).toHaveBeenCalledTimes(1);
  });

  it('takes a batch that has no recipient left', () => {
    expect(service.accept(batch(), [])).toBe(true);
  });

  it.each([
    [
      'at once',
      (): Promise<void> => {
        throw new Error('broken');
      },
    ],
    ['later', (): Promise<void> => Promise.reject(new Error('broken'))],
  ])('delivers to the others when one sink throws %s', async (_case, broken) => {
    const healthy = heldSink('b');

    expect(service.accept(batch(), [recipient('a', broken), healthy.recipient])).toBe(true);
    await settle();

    expect(healthy.deliver).toHaveBeenCalledTimes(1);
    expect(lines).toEqual(["Analytics sink 'a' did not take a batch: Error"]);
  });

  it('gives each sink its own copy of the batch', async () => {
    const seen: AnalyticsBatch[] = [];
    const sent = batch();
    const meddling = recipient('a', async (copy) => {
      Object.assign(copy.events[0].properties, { count: 99 });
      Object.assign(copy, { deviceId: 'changed' });
    });
    const second = recipient('b', async (copy) => {
      seen.push(copy);
    });

    service.accept(sent, [meddling, second]);
    await settle();

    expect(seen).toEqual([batch()]);
    expect(sent).toEqual(batch());
  });

  it('a full sink takes no room from another', () => {
    const full = heldSink('a');
    const healthy = heldSink('b');

    for (let sent = 0; sent < MAX_DELIVERIES_PER_SINK; sent++) {
      expect(service.accept(batch(), [full.recipient])).toBe(true);
    }

    expect(service.accept(batch(), [full.recipient, healthy.recipient])).toBe(true);
    expect(full.deliver).toHaveBeenCalledTimes(MAX_DELIVERIES_PER_SINK);
    expect(healthy.deliver).toHaveBeenCalledTimes(1);

    expect(service.accept(batch(), [full.recipient])).toBe(false);
    expect(full.deliver).toHaveBeenCalledTimes(MAX_DELIVERIES_PER_SINK);
  });

  it('takes a batch again once a delivery ends, and warns each time the sink fills up', async () => {
    const sink = heldSink('a');
    const fullWarnings = () => lines.filter((line) => line.includes('gets no more'));

    for (let sent = 0; sent < MAX_DELIVERIES_PER_SINK; sent++) {
      service.accept(batch(), [sink.recipient]);
    }

    expect(service.accept(batch(), [sink.recipient])).toBe(false);
    expect(service.accept(batch(), [sink.recipient])).toBe(false);
    expect(fullWarnings()).toHaveLength(1);

    sink.endOne();
    await settle();

    expect(service.accept(batch(), [sink.recipient])).toBe(true);
    expect(sink.deliver).toHaveBeenCalledTimes(MAX_DELIVERIES_PER_SINK + 1);
    expect(fullWarnings()).toHaveLength(2);
  });

  it('keeps the place of a delivery that is still running after 30 seconds, and warns once', async () => {
    jest.useFakeTimers();
    const sink = heldSink('a');
    const slowWarnings = () => lines.filter((line) => line.includes('has not finished'));

    service.accept(batch(), [sink.recipient]);
    await jest.advanceTimersByTimeAsync(SLOW_DELIVERY_WARNING_MS - 1);
    expect(slowWarnings()).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(SLOW_DELIVERY_WARNING_MS * 4);
    expect(slowWarnings()).toHaveLength(1);

    for (let sent = 1; sent < MAX_DELIVERIES_PER_SINK; sent++) {
      service.accept(batch(), [sink.recipient]);
    }

    expect(service.accept(batch(), [sink.recipient])).toBe(false);
  });

  it('does not warn about a delivery that ended in time', async () => {
    jest.useFakeTimers();

    service.accept(batch(), [recipient('a', async () => undefined)]);
    await jest.advanceTimersByTimeAsync(SLOW_DELIVERY_WARNING_MS * 2);

    expect(lines).toEqual([]);
  });

  it('logs a failure without the device id', async () => {
    const sink = recipient('a', async (copy) => {
      throw new TypeError(`cannot send ${copy.deviceId}`);
    });

    service.accept(batch(), [sink]);
    await settle();

    expect(lines).toEqual(["Analytics sink 'a' did not take a batch: TypeError"]);
    expect(lines.join('\n')).not.toContain(DEVICE_ID);
  });

  it.each([
    ['a thrown value that is no error', DEVICE_ID],
    [
      'an error whose name cannot be read',
      Object.defineProperty(new Error(), 'name', {
        get: () => {
          throw new Error(DEVICE_ID);
        },
      }),
    ],
  ])('logs %s as an unknown error', async (_case, thrown) => {
    service.accept(batch(), [recipient('a', () => Promise.reject(thrown))]);
    await settle();

    expect(lines).toEqual(["Analytics sink 'a' did not take a batch: unknown error"]);
  });

  it.each(['AbortError', 'Error', 'TimeoutError', 'VendorHTTP2Error'])(
    'logs a failure by its error name, %s',
    async (name) => {
      service.accept(batch(), [recipient('a', () => Promise.reject(Object.assign(new Error('broken'), { name })))]);
      await settle();

      expect(lines).toEqual([`Analytics sink 'a' did not take a batch: ${name}`]);
    },
  );

  // A sink can name its error anything, so the name can carry the batch too.
  it.each([
    ['the device id', DEVICE_ID],
    ['a sentence', `Error sending ${DEVICE_ID}`],
    ['a second line', `Error\n${DEVICE_ID}Error`],
    ['nothing', ''],
    ['a very long name', `${'A'.repeat(100)}Error`],
  ])('logs an error named after %s as an unknown error', async (_case, name) => {
    service.accept(batch(), [recipient('a', () => Promise.reject(Object.assign(new Error('broken'), { name })))]);
    await settle();

    expect(lines).toEqual(["Analytics sink 'a' did not take a batch: unknown error"]);
  });

  it('gives the place back when an error answers its name differently each time', async () => {
    let reads = 0;
    const odd = Object.defineProperty(new Error(), 'name', {
      get: () => {
        reads++;

        return reads === 1 ? 'TypeError' : Object.create(null);
      },
    });
    const failing = recipient('a', () => Promise.reject(odd));

    service.accept(batch(), [failing]);
    await settle();
    expect(lines).toEqual(["Analytics sink 'a' did not take a batch: TypeError"]);

    const next = heldSink('a');

    for (let sent = 0; sent < MAX_DELIVERIES_PER_SINK; sent++) {
      expect(service.accept(batch(), [next.recipient])).toBe(true);
    }
  });

  it('refuses new batches while shutting down, and waits up to 5 seconds for those running', async () => {
    jest.useFakeTimers();
    const sink = heldSink('a');
    service.accept(batch(), [sink.recipient]);

    let ended = false;
    const shutdown = service.beforeApplicationShutdown().then(() => (ended = true));

    expect(service.accept(batch(), [sink.recipient])).toBe(false);
    expect(service.accept(batch(), [])).toBe(false);
    expect(sink.deliver).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(ANALYTICS_SHUTDOWN_WAIT_MS - 1);
    expect(ended).toBe(false);

    await jest.advanceTimersByTimeAsync(1);
    await shutdown;
    expect(ended).toBe(true);
    expect(lines).toContain('Shutting down with 1 analytics deliveries unfinished');
  });

  it('stops waiting at shutdown as soon as the running deliveries end', async () => {
    jest.useFakeTimers();
    const sink = heldSink('a');
    service.accept(batch(), [sink.recipient]);

    const shutdown = service.beforeApplicationShutdown();
    sink.endOne();

    await shutdown;
    expect(lines).toEqual([]);
  });
});
