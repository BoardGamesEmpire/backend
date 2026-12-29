import type { Actor } from '@bge/actor-context';
import { AuditContextModule, AuditContextService, SystemActorScope } from '@bge/actor-context';
import { PluginActivityCounter, PluginCategory, PluginExecutionMode } from '@bge/database';
import type { RoutedPlugin } from '@bge/gateway-registry';
import { DRIVER_DISPOSE_TIMEOUT_MS, GatewayRoutingRefusedError } from '@bge/gateway-registry';
import type { LoadedPlugin, PluginActivitySample, PluginProcess, ProcessSource } from '@bge/plugin';
import { PluginActivityRecorder, PluginInstanceRegistry, PluginProcessExitedError } from '@bge/plugin';
import type {
  DataGatewayDriver,
  DataGatewayDriverOperation,
  GatewayInboundEvent,
} from '@boardgamesempire/gateway-driver-contract';
import { DATA_GATEWAY_DRIVER_OPERATIONS } from '@boardgamesempire/gateway-driver-contract';
import { InMemoryGatewayDriver } from '@boardgamesempire/gateway-driver-contract-testing';
import * as proto from '@boardgamesempire/proto-gateway';
import { status } from '@grpc/grpc-js';
import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ClsModule } from 'nestjs-cls';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Subscriber } from 'rxjs';
import {
  concatMap,
  defer,
  firstValueFrom,
  lastValueFrom,
  map,
  NEVER,
  Observable,
  of,
  Subject,
  take,
  throwError,
  toArray,
} from 'rxjs';
import { dataGatewayProcessProduct } from './data-gateway-process-product';
import {
  PLUGIN_DRIVER_BUILD_TIMEOUT_MS,
  PLUGIN_DRIVER_CALL_FIRST_ANSWER_MS,
  PLUGIN_DRIVER_CALL_IDLE_MS,
  PluginDataGatewaySource,
  STREAMING_DRIVER_OPERATIONS,
} from './plugin-data-gateway.source';
import {
  PluginDataGatewayBuildError,
  PluginDataGatewayBuildTimeoutError,
  PluginDataGatewayCallTimeoutError,
} from './plugin-host.errors';

/** The plugin DataGateway a driver is built for. */
const GW = 'acme';

const SLUG = 'acme-games';
const PLUGIN_ID = 'plugin-1';
const INSTALLED_AT = '2026-11-01T00:00:00Z';
const REINSTALLED_AT = '2026-11-02T00:00:00Z';

/**
 * The actor whose work reaches the plugin. A spec outside the entry points
 * can put only a system actor in scope, so that is who triggers here.
 */
const TRIGGER: Actor = { kind: 'system', reason: 'a-search-reaches-the-plugin' };

/** What the plugin's code must see as the actor: the plugin as its Server-scope self, with the trigger recorded. */
const THE_PLUGIN_TRIGGERED: Actor = {
  kind: 'plugin',
  pluginId: PLUGIN_ID,
  unit: { scopeType: 'Server' },
  trigger: TRIGGER,
};

const PONG: proto.GatewayPingResponse = {
  correlationId: 'c',
  timestampMs: 0n,
  gatewayName: 'Acme Games',
  gatewayVersion: '1.0.0',
};

const INBOUND: GatewayInboundEvent = {
  topic: 'acme.game.updated',
  kind: 'updated',
  payload: {},
  receivedAt: new Date('2026-11-16T00:00:00Z'),
};

/** Lets work under way go on past one turn of the event loop. */
const settle = () => delay(0);

/** A promise the spec settles itself, to say when a plugin's work ends and how. */
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((settled, failed) => {
    resolve = settled;
    reject = failed;
  });

  return { promise, resolve, reject };
};

/**
 * RxJS loaded a second time, as a plugin that carries its own copy has it:
 * its Observable is another class than the server's.
 */
const anotherCopyOfRxjs = (): typeof import('rxjs') => {
  let copy!: typeof import('rxjs');
  jest.isolateModules(() => {
    copy = jest.requireActual<typeof import('rxjs')>('rxjs');
  });

  return copy;
};

/** Every method a driver must have, as a plain object, so a case can leave one out. */
const driverShape = (): Record<string, unknown> =>
  Object.fromEntries([...DATA_GATEWAY_DRIVER_OPERATIONS, 'dispose'].map((method) => [method, jest.fn()]));

/** A sample the activity recorder was handed, and the actor in scope when it was: the recorder reads the consent unit from that actor. */
interface Recorded {
  readonly actor: Actor | null;
  readonly sample: PluginActivitySample;
}

/** The plugin as a routing decision reads it from its row. */
const routedPlugin = (overrides: Partial<RoutedPlugin> = {}): RoutedPlugin => ({
  id: PLUGIN_ID,
  slug: SLUG,
  category: PluginCategory.DataGateway,
  enabled: true,
  uninstalledAt: null,
  loadFailed: false,
  installedAt: new Date(INSTALLED_AT),
  ...overrides,
});

/**
 * The coordinator's plugin driver source: it answers the gateway registry
 * from the plugins this process loaded, and builds each driver through the
 * plugin's driver factory (#1083).
 */
describe('PluginDataGatewaySource', () => {
  let source: PluginDataGatewaySource;
  let plugins: PluginInstanceRegistry;
  let audit: AuditContextService;
  let system: SystemActorScope;
  let recorded: Recorded[];
  let record: jest.Mock<void, [PluginActivitySample]>;

  /** Runs `work` with the trigger as the actor in scope, as a request that reaches the plugin does. */
  const triggered = <T>(work: () => T): T => system.run(TRIGGER.reason, work);

  /** An error whose `message` getter records the actor in scope each time it is read, as a plugin's own error can. */
  const messageReadAs = (readAs: Array<Actor | null>, message: string): Error => {
    const thrown = new Error();
    Object.defineProperty(thrown, 'message', {
      get: () => {
        readAs.push(audit.getActor());

        return message;
      },
    });

    return thrown;
  };

  /**
   * Registers the plugin as the loader does once its factory returned
   * `product`. The source reads which install the copy is of and the
   * product, so the rest of what the loader records is left out, except
   * what the registry itself calls when it drops the plugin (#1686).
   */
  const load = (product: unknown, overrides: Partial<LoadedPlugin> = {}): void =>
    plugins.register(
      SLUG,
      {
        pluginId: PLUGIN_ID,
        slug: SLUG,
        category: PluginCategory.DataGateway,
        installedAt: new Date(INSTALLED_AT),
        instance: product,
        executionMode: PluginExecutionMode.InProcess,
        dispose: async () => undefined,
        ...overrides,
      } as LoadedPlugin,
      { enabled: true },
    );

  /** A driver built from a plugin whose `ping` is `operation`. */
  const driverWhosePing = async (
    operation: (request: proto.GatewayPingRequest) => unknown,
  ): Promise<DataGatewayDriver> => {
    const pluginDriver = new InMemoryGatewayDriver();
    // The plugin's operation may return anything: several cases are about what it does return.
    jest.spyOn(pluginDriver, 'ping').mockImplementation(operation as never);
    load(() => pluginDriver);

    return source.build(GW, routedPlugin());
  };

  beforeEach(async () => {
    recorded = [];
    record = jest.fn((sample: PluginActivitySample) => {
      recorded.push({ sample, actor: audit.getActor() });
    });

    const module = await Test.createTestingModule({
      imports: [ClsModule.forRoot({ global: true, middleware: { mount: false } }), AuditContextModule],
      providers: [
        PluginDataGatewaySource,
        PluginInstanceRegistry,
        { provide: PluginActivityRecorder, useValue: { record } },
      ],
    }).compile();

    source = module.get(PluginDataGatewaySource);
    plugins = module.get(PluginInstanceRegistry);
    audit = module.get(AuditContextService);
    system = module.get(SystemActorScope);
  });

  describe('isLoaded', () => {
    // The row's installedAt and the loaded copy's are two Date objects, read
    // at different times, so the install is matched by the time they hold.
    it('is loaded only for the install it loaded (#1083)', async () => {
      load(() => new InMemoryGatewayDriver());

      await expect(source.isLoaded(routedPlugin())).resolves.toBe(true);
      await expect(source.isLoaded(routedPlugin({ installedAt: new Date(REINSTALLED_AT) }))).resolves.toBe(false);
    });

    it('is not loaded when this process holds no plugin by that slug (#1083)', async () => {
      await expect(source.isLoaded(routedPlugin())).resolves.toBe(false);
    });

    it("is not loaded when the copy it holds by that slug is another plugin row's (#1083)", async () => {
      load(() => new InMemoryGatewayDriver(), { pluginId: 'plugin-of-another-row' });

      await expect(source.isLoaded(routedPlugin())).resolves.toBe(false);
    });
  });

  describe('build', () => {
    // The gateway registry asked whether the plugin was loaded before it
    // asked for the driver. A refusal says the copy went in between, which
    // the registry counts as no failure of the DataGateway's.
    it('refuses to build from a copy loaded before a reinstall (#1083)', async () => {
      const factory = jest.fn(() => new InMemoryGatewayDriver());
      load(factory);

      const refusal = await source
        .build(GW, routedPlugin({ installedAt: new Date(REINSTALLED_AT) }))
        .catch((err: unknown) => err);

      expect(refusal).toBeInstanceOf(GatewayRoutingRefusedError);
      expect(refusal).toMatchObject({ gatewayId: GW, reason: 'plugin_not_loaded' });
      expect(factory).not.toHaveBeenCalled();
    });

    it('refuses to build for a plugin this process never loaded (#1083)', async () => {
      await expect(source.build(GW, routedPlugin())).rejects.toMatchObject({
        name: GatewayRoutingRefusedError.name,
        gatewayId: GW,
        reason: 'plugin_not_loaded',
      });
    });

    it("answers an operation from the driver the plugin's factory built, a stream frame by frame (#1083)", async () => {
      const found = { externalId: '13', title: 'Catan' } as proto.GameSearchData;
      load(() => new InMemoryGatewayDriver({ gatewayName: 'Acme Games', searchResults: [found] }));

      const driver = await source.build(GW, routedPlugin());

      await expect(firstValueFrom(driver.ping({ correlationId: 'c' }))).resolves.toMatchObject({
        correlationId: 'c',
        gatewayName: 'Acme Games',
      });
      await expect(
        lastValueFrom(driver.searchGames({ correlationId: 'c', query: 'catan' }).pipe(toArray())),
      ).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RESULT, game: found },
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
      ]);
    });

    it('awaits an async driver factory (#1083)', async () => {
      load(async () => {
        await settle();

        return new InMemoryGatewayDriver({ gatewayName: 'Started first' });
      });

      const driver = await source.build(GW, routedPlugin());

      await expect(firstValueFrom(driver.ping({ correlationId: 'c' }))).resolves.toMatchObject({
        gatewayName: 'Started first',
      });
    });

    // The gateway registry asks again after it disposes a driver, or after a
    // first interview fails: each driver it holds is one the plugin built for it.
    it('a second build calls the factory again (#1083)', async () => {
      const factory = jest.fn(() => new InMemoryGatewayDriver());
      load(factory);

      const first = await source.build(GW, routedPlugin());
      const second = await source.build(GW, routedPlugin());

      expect(factory).toHaveBeenCalledTimes(2);
      expect(second).not.toBe(first);
    });

    // The registry counts a rejected build as a failed connect, toward
    // disabling the DataGateway. A non-driver it was handed instead would
    // fail only in the first interview, which is not counted.
    it("fails the build when the factory returns something that isn't a driver (#1083)", async () => {
      const notDrivers: Record<string, unknown> = {
        nothing: undefined,
        'a driver with an operation missing': { ...driverShape(), listMechanics: undefined },
        'a driver with no dispose': { ...driverShape(), dispose: undefined },
      };

      for (const [what, product] of Object.entries(notDrivers)) {
        plugins.clear();
        load(() => product);

        const failure = await source.build(GW, routedPlugin()).catch((err: unknown) => err);

        expect({ what, failure }).toEqual({ what, failure: expect.any(PluginDataGatewayBuildError) });
      }

      // The shape those cases take from is itself a driver, so each fails for what it lacks.
      plugins.clear();
      load(() => driverShape());
      await expect(source.build(GW, routedPlugin())).resolves.toBeDefined();
    });

    // The loader's product check refuses such a plugin when it loads. A copy
    // loaded without the check still never reaches the registry as a driver.
    it('fails the build when what the plugin loaded with is no driver factory (#1083)', async () => {
      load(new InMemoryGatewayDriver());

      await expect(source.build(GW, routedPlugin())).rejects.toBeInstanceOf(PluginDataGatewayBuildError);
    });

    // A failed build's message is the last error an auto-disable keeps, and
    // the server admins are shown it.
    it('says which plugin failed to build a driver, by its slug, in words for a server admin (#1083)', async () => {
      load(() => undefined);

      await expect(source.build(GW, routedPlugin())).rejects.toThrow(
        "Plugin 'acme-games' did not provide a DataGateway driver the server can use. " +
          'The fault is in the plugin: look for an update to it, or report this to the plugin author.',
      );
    });

    it.each<[string, () => unknown]>([
      [
        'throws',
        () => {
          throw new Error('The upstream key is missing');
        },
      ],
      ['rejects', () => Promise.reject(new Error('The upstream key is missing'))],
    ])("fails the build with the plugin's own error when its factory %s (#1083)", async (_how, factory) => {
      load(factory);

      await expect(source.build(GW, routedPlugin())).rejects.toThrow('The upstream key is missing');
    });
  });

  // A plugin in a separate process stays loaded while the server starts its
  // process again after a crash. A build asked for meanwhile finds no
  // process to build in, which is nothing the DataGateway did: refused, the
  // gateway registry counts it as no failure, so a crash doesn't also count
  // toward the DataGateway's auto-disable. The supervisor counts the crashes.
  describe('a plugin whose separate process has gone (#197)', () => {
    it.each<[string, () => unknown]>([
      [
        'throws',
        () => {
          throw new PluginProcessExitedError(SLUG);
        },
      ],
      ['rejects', () => Promise.reject(new PluginProcessExitedError(SLUG))],
    ])(
      'refuses the build as not loaded, though this process still holds the plugin, when its driver factory %s for want of a process',
      async (_how, factory) => {
        load(factory, { executionMode: PluginExecutionMode.SeparateProcess });

        const refusal = await source.build(GW, routedPlugin()).catch((err: unknown) => err);

        expect(refusal).toBeInstanceOf(GatewayRoutingRefusedError);
        expect(refusal).toMatchObject({ gatewayId: GW, reason: 'plugin_not_loaded' });
        expect(plugins.has(SLUG)).toBe(true);
      },
    );

    // A driver the gateway registry holds from before the crash would
    // otherwise serve a call that fails as the process gone, and counts
    // toward switching the DataGateway off. Not loaded, the call is refused,
    // and the registry lets go of that driver.
    it('is not loaded between a crash and the restart, and is once the next process runs the plugin', async () => {
      const pluginProcess = { productKind: 'function' } as unknown as PluginProcess;
      let running: PluginProcess | null = pluginProcess;
      const processSource: ProcessSource = {
        slug: SLUG,
        generation: () => 1,
        dispose: async () => undefined,
        current: () => {
          if (running === null) {
            throw new PluginProcessExitedError(SLUG);
          }

          return running;
        },
      };
      load(dataGatewayProcessProduct(processSource), { executionMode: PluginExecutionMode.SeparateProcess });

      await expect(source.isLoaded(routedPlugin())).resolves.toBe(true);

      running = null;

      await expect(source.isLoaded(routedPlugin())).resolves.toBe(false);
      expect(plugins.has(SLUG)).toBe(true);

      running = pluginProcess;

      await expect(source.isLoaded(routedPlugin())).resolves.toBe(true);
    });

    // What the coordinator registers for such a plugin, over a source that
    // answers no process from a crash until the next one has loaded the plugin.
    it('refuses a build between a crash and the restart, and builds once the next process runs the plugin', async () => {
      const pluginProcess = {
        productKind: 'function',
        call: (target: { kind: string }, op: string, args: unknown[]) =>
          target.kind === 'product'
            ? of({ driverId: 1, operations: [...DATA_GATEWAY_DRIVER_OPERATIONS, 'dispose'] })
            : of({ op, request: args[0] }),
      } as unknown as PluginProcess;
      let running: PluginProcess | null = pluginProcess;
      const processSource: ProcessSource = {
        slug: SLUG,
        generation: () => 1,
        dispose: async () => undefined,
        current: () => {
          if (running === null) {
            throw new PluginProcessExitedError(SLUG);
          }

          return running;
        },
      };
      load(dataGatewayProcessProduct(processSource), { executionMode: PluginExecutionMode.SeparateProcess });

      running = null;

      await expect(source.build(GW, routedPlugin())).rejects.toMatchObject({
        name: GatewayRoutingRefusedError.name,
        gatewayId: GW,
        reason: 'plugin_not_loaded',
      });

      running = pluginProcess;
      const driver = await source.build(GW, routedPlugin());

      await expect(firstValueFrom(driver.ping({ correlationId: 'c' }))).resolves.toEqual({
        op: 'ping',
        request: { correlationId: 'c' },
      });
    });

    // Any other failure is the DataGateway's: it goes on as it is, and the
    // gateway registry counts it as a failed connect.
    it("still fails the build with the plugin's own error when its driver factory fails for another reason", async () => {
      const failure = new Error('The upstream key is missing');
      load(() => Promise.reject(failure), { executionMode: PluginExecutionMode.SeparateProcess });

      const rejection = await source.build(GW, routedPlugin()).catch((err: unknown) => err);

      expect(rejection).toBe(failure);
      expect(rejection).not.toBeInstanceOf(GatewayRoutingRefusedError);
    });
  });

  // The gateway registry puts no time limit on a build, and every caller of
  // a DataGateway shares its one connect. A driver factory that waited for
  // ever, on an upstream that never answers, would hold them all, with
  // nothing counted toward auto-disable and nothing logged, until a restart.
  describe('a driver factory that is slow to start its driver', () => {
    const TOOK_TOO_LONG =
      "Plugin 'acme-games' took too long to start its DataGateway driver: the server waited 30 seconds. " +
      'Check that its upstream can be reached, or report this to the plugin author.';

    /** Lets the promises that are ready run, without moving the clock. */
    const flush = () => jest.advanceTimersByTimeAsync(0);

    /** How a build ended: `built`, or what it rejected with. Taken at once, so a late rejection is never unhandled. */
    const outcomeOf = (building: Promise<unknown>): Promise<unknown> =>
      building.then(
        () => 'built',
        (err: unknown) => err,
      );

    beforeEach(() => {
      jest.useFakeTimers();
    });

    // In this order: a spy on the fake clock's setTimeout, restored after
    // the real one is back, would put the stopped clock's in its place.
    afterEach(() => {
      jest.restoreAllMocks();
      jest.useRealTimers();
    });

    it('fails the build once half a minute has passed, saying which plugin was slow, when the driver factory never settles (#1083)', async () => {
      load(() => new Promise(() => undefined));
      const outcome = outcomeOf(source.build(GW, routedPlugin()));

      await jest.advanceTimersByTimeAsync(29_999);
      await expect(Promise.race([outcome, 'still building'])).resolves.toBe('still building');

      await jest.advanceTimersByTimeAsync(1);
      const failure = await outcome;

      expect(PLUGIN_DRIVER_BUILD_TIMEOUT_MS).toBe(30_000);
      expect(failure).toBeInstanceOf(PluginDataGatewayBuildTimeoutError);
      expect(failure).toMatchObject({ slug: SLUG, message: TOOK_TOO_LONG });
      expect(jest.getTimerCount()).toBe(0);
    });

    // The registry was told the build failed, and holds no driver. One that
    // turns up afterwards would keep its handles and timers for ever.
    it('disposes of a driver that arrives after the build failed, as the plugin, and never hands it out (#1083)', async () => {
      const late = deferred<DataGatewayDriver>();
      const pluginDriver = new InMemoryGatewayDriver();
      const disposedAs: Array<Actor | null> = [];
      jest.spyOn(pluginDriver, 'dispose').mockImplementation(() => {
        disposedAs.push(audit.getActor());
      });
      load(() => late.promise);
      const outcome = outcomeOf(triggered(() => source.build(GW, routedPlugin())));
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(outcome).resolves.toBeInstanceOf(PluginDataGatewayBuildTimeoutError);
      expect(disposedAs).toEqual([]);

      late.resolve(pluginDriver);
      await flush();

      expect(disposedAs).toEqual([THE_PLUGIN_TRIGGERED]);
    });

    it('logs a driver factory that fails after the build did, and raises nothing more (#1083)', async () => {
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const late = deferred<DataGatewayDriver>();
      load(() => late.promise);
      const outcome = outcomeOf(source.build(GW, routedPlugin()));
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(outcome).resolves.toBeInstanceOf(PluginDataGatewayBuildTimeoutError);

      late.reject(new Error('The token endpoint never answered'));
      await flush();

      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledWith(
        "Plugin 'acme-games' failed to start its DataGateway driver, after the server had stopped waiting for it: " +
          'The token endpoint never answered',
      );
    });

    // Reading what the plugin threw can run its code, a `message` getter or
    // a Proxy, so the failure is rendered as the plugin (#1083).
    it("renders a driver factory's late failure as the plugin (#1083)", async () => {
      const readAs: Array<Actor | null> = [];
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const late = deferred<DataGatewayDriver>();
      load(() => late.promise);
      const outcome = outcomeOf(triggered(() => source.build(GW, routedPlugin())));
      await jest.advanceTimersByTimeAsync(30_000);
      await expect(outcome).resolves.toBeInstanceOf(PluginDataGatewayBuildTimeoutError);

      late.reject(messageReadAs(readAs, 'The token endpoint never answered'));
      await flush();

      expect(readAs).toEqual([THE_PLUGIN_TRIGGERED]);
    });

    // The bound's timer is the only thing a build leaves running. It goes
    // when the driver factory settles, either way, and while it runs it
    // doesn't keep the process from exiting.
    it('keeps one timer while the driver factory is at work, which does not hold the process open, and none once it settles (#1083)', async () => {
      const timers = jest.spyOn(globalThis, 'setTimeout');
      const starting = deferred<DataGatewayDriver>();
      load(() => starting.promise);
      const outcome = outcomeOf(source.build(GW, routedPlugin()));
      await flush();

      expect(jest.getTimerCount()).toBe(1);
      expect(timers.mock.results.map((set) => (set.value as NodeJS.Timeout).hasRef())).toEqual([false]);

      starting.resolve(new InMemoryGatewayDriver());
      await expect(outcome).resolves.toBe('built');
      expect(jest.getTimerCount()).toBe(0);

      plugins.clear();
      load(() => Promise.reject(new Error('The upstream key is missing')));
      await expect(source.build(GW, routedPlugin())).rejects.toThrow('The upstream key is missing');
      expect(jest.getTimerCount()).toBe(0);
    });
  });

  // A product that is no driver is never handed to the gateway registry. If
  // it can be disposed of, it may hold handles and timers all the same, and
  // each failed build until auto-disable would leave one more behind.
  describe('a product that is no driver but has a dispose', () => {
    afterEach(() => jest.restoreAllMocks());

    it('is disposed of as the plugin before the build fails (#1083)', async () => {
      const disposedAs: Array<Actor | null> = [];
      const dispose = jest.fn(() => {
        disposedAs.push(audit.getActor());
      });
      const notADriver = { ...driverShape(), listMechanics: undefined, dispose };
      load(() => notADriver);

      await expect(triggered(() => source.build(GW, routedPlugin()))).rejects.toBeInstanceOf(
        PluginDataGatewayBuildError,
      );

      expect(disposedAs).toEqual([THE_PLUGIN_TRIGGERED]);
      expect(dispose.mock.contexts[0]).toBe(notADriver);
    });

    // Best effort: the build has failed whatever the dispose does, and must
    // settle, so it waits for none of it.
    it('fails the build all the same when that dispose throws, logging it, or never settles (#1083)', async () => {
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      load(() => ({
        ...driverShape(),
        listMechanics: undefined,
        dispose: () => {
          throw new Error('The connection pool was never opened');
        },
      }));

      await expect(source.build(GW, routedPlugin())).rejects.toBeInstanceOf(PluginDataGatewayBuildError);
      await settle();

      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledWith(
        "Failed to dispose of what plugin 'acme-games' handed over, which the server did not use: " +
          'The connection pool was never opened',
      );

      plugins.clear();
      load(() => ({ ...driverShape(), listMechanics: undefined, dispose: () => new Promise(() => undefined) }));

      await expect(source.build(GW, routedPlugin())).rejects.toBeInstanceOf(PluginDataGatewayBuildError);
    });

    // Reading what the plugin threw can run its code, a `message` getter or
    // a Proxy, so the failure is rendered as the plugin (#1083).
    it("renders that dispose's failure as the plugin (#1083)", async () => {
      const readAs: Array<Actor | null> = [];
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const thrown = messageReadAs(readAs, 'The connection pool was never opened');
      load(() => ({
        ...driverShape(),
        listMechanics: undefined,
        dispose: () => {
          throw thrown;
        },
      }));

      await expect(triggered(() => source.build(GW, routedPlugin()))).rejects.toBeInstanceOf(
        PluginDataGatewayBuildError,
      );
      await settle();

      expect(warned).toHaveBeenCalledWith(expect.stringContaining('The connection pool was never opened'));
      expect(readAs).toEqual([THE_PLUGIN_TRIGGERED]);
    });
  });

  // A plugin acts with the authority consented to it, never with that of
  // whoever set it running. So every part of the plugin's code the server
  // runs, it runs as the plugin actor, and the actor whose work reached the
  // plugin is recorded as the trigger alone.
  describe("the plugin's actor scope", () => {
    it("builds through the plugin's driver factory, inside the plugin's actor scope as its Server-scope self (#1083)", async () => {
      const seen: Record<string, Actor | null> = {};
      const pluginDriver = new InMemoryGatewayDriver();
      jest.spyOn(pluginDriver, 'ping').mockImplementation(() => {
        seen.operationCalled = audit.getActor();

        return defer(async () => {
          seen.operationSubscribed = audit.getActor();
          await settle();
          seen.operationAfterWaiting = audit.getActor();

          return PONG;
        });
      });
      load(async () => {
        seen.factory = audit.getActor();
        await settle();
        seen.factoryAfterWaiting = audit.getActor();

        return pluginDriver;
      });

      const driver = await triggered(() => source.build(GW, routedPlugin()));
      await triggered(() => firstValueFrom(driver.ping({ correlationId: 'c' })));

      expect(seen).toEqual({
        factory: THE_PLUGIN_TRIGGERED,
        factoryAfterWaiting: THE_PLUGIN_TRIGGERED,
        operationCalled: THE_PLUGIN_TRIGGERED,
        operationSubscribed: THE_PLUGIN_TRIGGERED,
        operationAfterWaiting: THE_PLUGIN_TRIGGERED,
      });
    });

    // The gateway registry disposes a driver from whatever work drops it: a
    // user's request whose routing decision finds the plugin gone, a config
    // event, shutdown.
    it("runs the plugin's dispose in the plugin's actor scope, as the driver's own method (#1083)", async () => {
      const seen: Record<string, Actor | null> = {};
      const pluginDriver = new InMemoryGatewayDriver();
      const disposed = jest.spyOn(pluginDriver, 'dispose').mockImplementation(async () => {
        seen.dispose = audit.getActor();
        await settle();
        seen.disposeAfterWaiting = audit.getActor();
      });
      load(() => pluginDriver);
      const driver = await source.build(GW, routedPlugin());

      await triggered(() => driver.dispose());

      expect(seen).toEqual({ dispose: THE_PLUGIN_TRIGGERED, disposeAfterWaiting: THE_PLUGIN_TRIGGERED });
      expect(disposed).toHaveBeenCalledTimes(1);
      expect(disposed.mock.contexts[0]).toBe(pluginDriver);
    });

    it("runs the plugin's handleInbound in the plugin's actor scope, with the event it was given (#1083)", async () => {
      const seen: Record<string, Actor | null> = {};
      const handleInbound = jest.fn(async () => {
        seen.handleInbound = audit.getActor();
      });
      const pluginDriver = Object.assign(new InMemoryGatewayDriver(), { handleInbound });
      load(() => pluginDriver);
      const driver = await source.build(GW, routedPlugin());

      await triggered(() => driver.handleInbound?.(INBOUND));

      expect(seen).toEqual({ handleInbound: THE_PLUGIN_TRIGGERED });
      expect(handleInbound).toHaveBeenCalledWith(INBOUND);
      expect(handleInbound.mock.contexts[0]).toBe(pluginDriver);
    });

    it("has no handleInbound when the plugin's driver has none (#1083)", async () => {
      load(() => new InMemoryGatewayDriver());

      expect(await source.build(GW, routedPlugin())).not.toHaveProperty('handleInbound');
    });

    // What a client library hands back is often no Promise but a request
    // object: nothing happens until its `then` is called, and that call
    // starts the work. Its `then` is the plugin's code. So the server
    // resolves what the plugin returns inside the plugin's actor scope, and
    // never leaves it to whoever awaits the result, in their own scope.
    describe('a lazy thenable the plugin returns', () => {
      /** A thenable that does nothing until `then` is called, and notes the actor it is called as. */
      const lazyThenable = <T>(value: T, calledAs: Array<Actor | null>): PromiseLike<T> => ({
        then: (onFulfilled, onRejected) => {
          calledAs.push(audit.getActor());

          return Promise.resolve(value).then(onFulfilled, onRejected);
        },
      });

      it('is resolved as the plugin when the driver factory returns it (#1083)', async () => {
        const calledAs: Array<Actor | null> = [];
        load(() => lazyThenable(new InMemoryGatewayDriver({ gatewayName: 'Started lazily' }), calledAs));

        const driver = await triggered(() => source.build(GW, routedPlugin()));

        expect(calledAs).toEqual([THE_PLUGIN_TRIGGERED]);
        await expect(firstValueFrom(driver.ping({ correlationId: 'c' }))).resolves.toMatchObject({
          gatewayName: 'Started lazily',
        });
      });

      it('is resolved as the plugin when dispose returns it (#1083)', async () => {
        const calledAs: Array<Actor | null> = [];
        const pluginDriver = new InMemoryGatewayDriver();
        // The port lets dispose return a Promise; this plugin returns what its client library gave it.
        jest.spyOn(pluginDriver, 'dispose').mockImplementation((() => lazyThenable(undefined, calledAs)) as never);
        load(() => pluginDriver);
        const driver = await source.build(GW, routedPlugin());

        // Awaited inside the trigger's scope, as the gateway registry awaits a dispose.
        await triggered(async () => {
          await driver.dispose();
        });

        expect(calledAs).toEqual([THE_PLUGIN_TRIGGERED]);
      });

      it('is resolved as the plugin when handleInbound returns it (#1083)', async () => {
        const calledAs: Array<Actor | null> = [];
        const pluginDriver = Object.assign(new InMemoryGatewayDriver(), {
          handleInbound: (() => lazyThenable(undefined, calledAs)) as never,
        });
        load(() => pluginDriver);
        const driver = await source.build(GW, routedPlugin());

        await triggered(async () => {
          await driver.handleInbound?.(INBOUND);
        });

        expect(calledAs).toEqual([THE_PLUGIN_TRIGGERED]);
      });

      it('is resolved as the plugin when an operation answers with it (#1083)', async () => {
        const calledAs: Array<Actor | null> = [];
        const driver = await driverWhosePing(() => lazyThenable(PONG, calledAs));

        await expect(triggered(() => firstValueFrom(driver.ping({ correlationId: 'c' })))).resolves.toBe(PONG);

        expect(calledAs).toEqual([THE_PLUGIN_TRIGGERED]);
      });
    });

    // The interview backstop's timer, for one, reaches a driver with no actor
    // in scope. The plugin's trigger is then the system, and says what the
    // server was doing.
    it('names what the server was doing as the trigger when no actor is in scope (#1083)', async () => {
      const triggers: Record<string, unknown> = {};
      const note = (where: string) => {
        const actor = audit.getActor();
        triggers[where] = actor?.kind === 'plugin' ? actor.trigger : actor;
      };

      const pluginDriver = Object.assign(new InMemoryGatewayDriver(), {
        handleInbound: async () => note('inbound'),
      });
      jest.spyOn(pluginDriver, 'ping').mockImplementation(() => {
        note('call');

        return of(PONG);
      });
      jest.spyOn(pluginDriver, 'dispose').mockImplementation(() => note('dispose'));
      load(() => {
        note('build');

        return pluginDriver;
      });

      const driver = await source.build(GW, routedPlugin());
      await firstValueFrom(driver.ping({ correlationId: 'c' }));
      await driver.handleInbound?.(INBOUND);
      await driver.dispose();

      expect(triggers).toEqual({
        build: { kind: 'system', reason: 'plugin-data-gateway-build' },
        call: { kind: 'system', reason: 'plugin-data-gateway-call' },
        inbound: { kind: 'system', reason: 'plugin-data-gateway-inbound' },
        dispose: { kind: 'system', reason: 'plugin-data-gateway-dispose' },
      });
    });
  });

  // The plugin's actor scope ends where the server's code begins, in both
  // directions. The server works on a driver's answer in RxJS operators of
  // its own: the coordinator's search reads the database for each frame. That
  // code runs as whoever subscribed, never as the plugin. And when the server
  // stops listening, what tears the answer down is the plugin's code again,
  // so it runs as the plugin, never as whoever stopped listening.
  describe("where the plugin's actor scope ends", () => {
    const FAILURE = new Error('The upstream is down');

    /** An answer of one pong, or a failed one for a request whose correlation id is `fails`, emitted as the case says. */
    const ANSWERS: Record<string, (request: proto.GatewayPingRequest) => Observable<proto.GatewayPingResponse>> = {
      asynchronously: (request) =>
        defer(async () => {
          await settle();

          if (request.correlationId === 'fails') {
            throw FAILURE;
          }

          return PONG;
        }),
      synchronously: (request) => (request.correlationId === 'fails' ? throwError(() => FAILURE) : of(PONG)),
    };

    /** The actor the server's subscriber saw in each notification of `answer`, once the answer has ended. */
    const actorsTheServerSaw = (answer: Observable<unknown>): Promise<Record<string, Actor | null>> =>
      new Promise((resolve) => {
        const seen: Record<string, Actor | null> = {};

        answer.subscribe({
          next: () => {
            seen.next = audit.getActor();
          },
          error: () => {
            seen.error = audit.getActor();
            resolve(seen);
          },
          complete: () => {
            seen.complete = audit.getActor();
            resolve(seen);
          },
        });
      });

    it.each(Object.keys(ANSWERS))(
      "the server's subscriber sees its own actor in next, error and complete, for an answer the plugin emits %s (#1083)",
      async (when) => {
        const driver = await driverWhosePing(ANSWERS[when]);

        await expect(triggered(() => actorsTheServerSaw(driver.ping({ correlationId: 'c' })))).resolves.toEqual({
          next: TRIGGER,
          complete: TRIGGER,
        });
        await expect(triggered(() => actorsTheServerSaw(driver.ping({ correlationId: 'fails' })))).resolves.toEqual({
          error: TRIGGER,
        });
      },
    );

    // What the coordinator's search does with each frame of a driver's answer.
    it.each(Object.keys(ANSWERS))(
      "the server's RxJS operators after the answer, and the work they start, run as the server's actor, for an answer the plugin emits %s (#1083)",
      async (when) => {
        const driver = await driverWhosePing(ANSWERS[when]);

        const seen = await triggered(() =>
          lastValueFrom(
            driver.ping({ correlationId: 'c' }).pipe(
              concatMap(async () => {
                const inTheOperator = audit.getActor();
                await settle();

                return { inTheOperator, afterItsWait: audit.getActor() };
              }),
            ),
          ),
        );

        expect(seen).toEqual({ inTheOperator: TRIGGER, afterItsWait: TRIGGER });
      },
    );

    // The interview backstop's timer subscribes with no actor in scope.
    it.each(Object.keys(ANSWERS))(
      "with no actor in scope when the server subscribes, the server's subscriber sees none, for an answer the plugin emits %s (#1083)",
      async (when) => {
        const driver = await driverWhosePing(ANSWERS[when]);

        await expect(actorsTheServerSaw(driver.ping({ correlationId: 'c' }))).resolves.toEqual({
          next: null,
          complete: null,
        });
        await expect(actorsTheServerSaw(driver.ping({ correlationId: 'fails' }))).resolves.toEqual({ error: null });
      },
    );

    // A client that cancels its search is the trigger of the teardown, and
    // lends the plugin no authority for it.
    it("runs the plugin's teardown as the plugin actor, with whoever stopped listening as trigger, when the server unsubscribes early (#1083)", async () => {
      const tornDownAs: Array<Actor | null> = [];
      const driver = await driverWhosePing(
        () =>
          new Observable(() => () => {
            tornDownAs.push(audit.getActor());
          }),
      );
      const first = triggered(() => driver.ping({ correlationId: 'c' }).subscribe());
      const second = triggered(() => driver.ping({ correlationId: 'c' }).subscribe());

      system.run('a-client-cancels-its-search', () => first.unsubscribe());
      second.unsubscribe();

      expect(tornDownAs).toEqual([
        { ...THE_PLUGIN_TRIGGERED, trigger: { kind: 'system', reason: 'a-client-cancels-its-search' } },
        // With no actor in scope, the trigger names the call that is ending.
        { ...THE_PLUGIN_TRIGGERED, trigger: { kind: 'system', reason: 'plugin-data-gateway-call' } },
      ]);
    });

    // A client's cancel is the server's code: a teardown that throws must not
    // throw into it, where nothing expects it (#1355).
    it("keeps a throw from the plugin's teardown out of the server's unsubscribe, and logs it as the plugin (#1355)", async () => {
      const loggedAs: Array<Actor | null> = [];
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {
        loggedAs.push(audit.getActor());
      });
      const driver = await driverWhosePing(
        () =>
          new Observable(() => () => {
            throw new Error('The socket was already closed');
          }),
      );
      const call = triggered(() => driver.ping({ correlationId: 'c' }).subscribe());

      expect(() => system.run('a-client-cancels-its-search', () => call.unsubscribe())).not.toThrow();

      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Plugin 'acme-games' threw from its ping call's teardown, as the server stopped listening: .*The socket was already closed/s,
        ),
      );
      expect(loggedAs).toEqual([
        { ...THE_PLUGIN_TRIGGERED, trigger: { kind: 'system', reason: 'a-client-cancels-its-search' } },
      ]);
      warned.mockRestore();
    });

    // A plugin may emit from inside the subscribe call, before the server
    // holds anything to unsubscribe with. An RxJS operator of the server's
    // that has what it wants then still stops the plugin there, not at the
    // end of all it would emit.
    it("stops an answer the plugin emits synchronously once an RxJS operator of the server's stops listening inside next, and runs the plugin's teardown as the plugin (#1083)", async () => {
      let emitted = 0;
      const tornDownAs: Array<Actor | null> = [];
      const driver = await driverWhosePing(
        () =>
          new Observable<proto.GatewayPingResponse>((subscriber) => {
            while (!subscriber.closed && emitted < 3) {
              emitted += 1;
              subscriber.next(PONG);
            }

            return () => {
              tornDownAs.push(audit.getActor());
            };
          }),
      );

      await expect(triggered(() => lastValueFrom(driver.ping({ correlationId: 'c' }).pipe(take(1))))).resolves.toBe(
        PONG,
      );

      expect(emitted).toBe(1);
      expect(tornDownAs).toEqual([THE_PLUGIN_TRIGGERED]);
    });

    it("runs the plugin's teardown as the plugin when an RxJS operator of the server's stops listening inside next, for an answer the plugin emits asynchronously (#1083)", async () => {
      const tornDownAs: Array<Actor | null> = [];
      const driver = await driverWhosePing(
        () =>
          new Observable<proto.GatewayPingResponse>((subscriber) => {
            const emitting = setInterval(() => subscriber.next(PONG), 0);

            return () => {
              clearInterval(emitting);
              tornDownAs.push(audit.getActor());
            };
          }),
      );

      await expect(triggered(() => lastValueFrom(driver.ping({ correlationId: 'c' }).pipe(take(1))))).resolves.toBe(
        PONG,
      );

      expect(tornDownAs).toEqual([THE_PLUGIN_TRIGGERED]);
    });

    it('runs the teardown of an answer the plugin completes synchronously once, as the plugin (#1083)', async () => {
      const tornDownAs: Array<Actor | null> = [];
      const driver = await driverWhosePing(
        () =>
          new Observable<proto.GatewayPingResponse>((subscriber) => {
            subscriber.next(PONG);
            subscriber.complete();

            return () => {
              tornDownAs.push(audit.getActor());
            };
          }),
      );

      await expect(triggered(() => lastValueFrom(driver.ping({ correlationId: 'c' })))).resolves.toBe(PONG);

      expect(tornDownAs).toEqual([THE_PLUGIN_TRIGGERED]);
    });

    it('runs the teardown of an answer the plugin completes asynchronously once, as the plugin (#1083)', async () => {
      const tornDownAs: Array<Actor | null> = [];
      const driver = await driverWhosePing(
        () =>
          new Observable<proto.GatewayPingResponse>((subscriber) => {
            const answering = setTimeout(() => {
              subscriber.next(PONG);
              subscriber.complete();
            }, 0);

            return () => {
              clearTimeout(answering);
              tornDownAs.push(audit.getActor());
            };
          }),
      );

      await expect(triggered(() => lastValueFrom(driver.ping({ correlationId: 'c' })))).resolves.toBe(PONG);

      expect(tornDownAs).toEqual([THE_PLUGIN_TRIGGERED]);
    });

    // The failure is the server's own, raised in its own code: it reaches the
    // server's subscriber as the server's actor, and ends the plugin's answer
    // as any stop does.
    it.each<[string, (teardown: () => void) => Observable<proto.GatewayPingResponse>]>([
      [
        'asynchronously',
        (teardown) =>
          new Observable((subscriber) => {
            const emitting = setInterval(() => subscriber.next(PONG), 0);

            return () => {
              clearInterval(emitting);
              teardown();
            };
          }),
      ],
      [
        'synchronously',
        (teardown) =>
          new Observable((subscriber) => {
            subscriber.next(PONG);

            return teardown;
          }),
      ],
    ])(
      "an RxJS operator of the server's that throws inside next fails the answer as the server's actor, and the plugin's teardown runs once as the plugin, for an answer the plugin emits %s (#1083)",
      async (_when, answering) => {
        const tornDownAs: Array<Actor | null> = [];
        const driver = await driverWhosePing(() => answering(() => tornDownAs.push(audit.getActor())));
        const thrown = new Error("The server's own code failed on a frame");

        const seen = await triggered(() =>
          actorsTheServerSaw(
            driver.ping({ correlationId: 'c' }).pipe(
              map(() => {
                throw thrown;
              }),
            ),
          ),
        );

        expect(seen).toEqual({ error: TRIGGER });
        expect(tornDownAs).toEqual([THE_PLUGIN_TRIGGERED]);
      },
    );

    it("an operation that throws fails the answer as the server's actor, or as none when the server subscribed with none in scope (#1083)", async () => {
      const driver = await driverWhosePing(() => {
        throw FAILURE;
      });

      await expect(triggered(() => actorsTheServerSaw(driver.ping({ correlationId: 'c' })))).resolves.toEqual({
        error: TRIGGER,
      });
      await expect(actorsTheServerSaw(driver.ping({ correlationId: 'c' }))).resolves.toEqual({ error: null });
    });
  });

  // A plugin is someone else's package. It may carry its own copy of RxJS,
  // answer with a Promise, or throw where it should answer. Whatever it does,
  // the server's code is handed the server's Observable, and a failure
  // arrives as that Observable's error.
  describe("what the plugin's operation answers with", () => {
    it("hands on an answer from the plugin's own copy of RxJS as the server's Observable (#1083)", async () => {
      const pluginsRxjs = anotherCopyOfRxjs();
      const pluginsAnswer = pluginsRxjs.of(PONG);
      const driver = await driverWhosePing(() => pluginsAnswer);

      const answer = driver.ping({ correlationId: 'c' });

      // To the server's RxJS, the plugin's Observable is no Observable at all.
      expect(pluginsAnswer).not.toBeInstanceOf(Observable);
      expect(answer).toBeInstanceOf(Observable);
      await expect(lastValueFrom(answer.pipe(toArray()))).resolves.toEqual([PONG]);
    });

    it('takes a Promise for an answer (#1083)', async () => {
      const driver = await driverWhosePing(() => Promise.resolve(PONG));

      await expect(lastValueFrom(driver.ping({ correlationId: 'c' }).pipe(toArray()))).resolves.toEqual([PONG]);
    });

    it("sends on the error of the plugin's answer (#1083)", async () => {
      const failure = new Error('The upstream is down');
      const driver = await driverWhosePing(() => throwError(() => failure));

      await expect(firstValueFrom(driver.ping({ correlationId: 'c' }))).rejects.toBe(failure);
    });

    it('sends a throw from the operation as an error of the answer, never as a throw of its own (#1083)', async () => {
      const failure = new Error('The plugin threw where it should answer');
      const driver = await driverWhosePing(() => {
        throw failure;
      });

      const answer = driver.ping({ correlationId: 'c' });

      await expect(firstValueFrom(answer)).rejects.toBe(failure);
    });

    it('sends an answer that is no stream as an error of the answer (#1083)', async () => {
      const driver = await driverWhosePing(() => undefined);

      const answer = driver.ping({ correlationId: 'c' });

      expect(answer).toBeInstanceOf(Observable);
      await expect(firstValueFrom(answer)).rejects.toBeInstanceOf(TypeError);
    });

    // A search the user abandons is unsubscribed, and the plugin must hear
    // of it to stop its own work.
    it("stops the plugin's stream when the server stops listening (#1083)", async () => {
      const stopped = jest.fn();
      const driver = await driverWhosePing(() => new Observable(() => stopped));

      const listening = driver.ping({ correlationId: 'c' }).subscribe();
      expect(stopped).not.toHaveBeenCalled();
      listening.unsubscribe();

      expect(stopped).toHaveBeenCalledTimes(1);
    });
  });

  // Each call a plugin's driver serves counts once, by its operation, with
  // whether it failed and how long it took (#67). The recorder counts it
  // against the consent unit of the plugin actor in scope when it records,
  // so each call is recorded inside the plugin's actor scope however it
  // ends. A DataGateway serves the whole server, so that unit is the
  // plugin's Server-scope self, the one the recorder falls back to as well:
  // only the actor seen at record time tells the two apart.
  describe('counting each call the plugin serves', () => {
    const FAILURE = new Error('The upstream is down');

    /** The sample of one call of `operation`, timed. */
    const driverCall = (operation: string, failed: boolean): PluginActivitySample => ({
      pluginId: PLUGIN_ID,
      installedAt: new Date(INSTALLED_AT),
      slug: SLUG,
      counter: PluginActivityCounter.DriverCall,
      label: operation,
      failed,
      durationMs: expect.any(Number),
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('counts a searchGames call that completes once, by its name, not failed and timed, however many frames it answers (#67)', async () => {
      const found = [
        { externalId: '13', title: 'Catan' },
        { externalId: '822', title: 'Carcassonne' },
      ] as proto.GameSearchData[];
      load(() => new InMemoryGatewayDriver({ searchResults: found }));
      const driver = await source.build(GW, routedPlugin());

      const frames = await triggered(() =>
        lastValueFrom(driver.searchGames({ correlationId: 'c', query: 'ca' }).pipe(toArray())),
      );

      expect(frames).toHaveLength(3);
      expect(recorded).toEqual([{ sample: driverCall('searchGames', false), actor: THE_PLUGIN_TRIGGERED }]);
    });

    it.each<[string, () => Observable<proto.GatewayPingResponse>]>([
      [
        'asynchronously',
        () =>
          defer(async () => {
            await settle();

            return PONG;
          }),
      ],
      ['synchronously', () => of(PONG)],
    ])('counts a call the plugin completes %s once it ends, as the plugin (#67)', async (_when, operation) => {
      const driver = await driverWhosePing(operation);

      await expect(triggered(() => lastValueFrom(driver.ping({ correlationId: 'c' })))).resolves.toBe(PONG);

      expect(recorded).toEqual([{ sample: driverCall('ping', false), actor: THE_PLUGIN_TRIGGERED }]);
    });

    it.each<[string, () => unknown]>([
      [
        'fails asynchronously',
        () =>
          defer(async () => {
            await settle();

            throw FAILURE;
          }),
      ],
      ['fails synchronously', () => throwError(() => FAILURE)],
      ['rejects', () => Promise.reject(FAILURE)],
      [
        'throws',
        () => {
          throw FAILURE;
        },
      ],
    ])(
      "counts a call whose answer %s as failed, as the plugin, and hands the server the plugin's failure as it is (#67)",
      async (_how, operation) => {
        const driver = await driverWhosePing(operation);

        await expect(triggered(() => lastValueFrom(driver.ping({ correlationId: 'c' })))).rejects.toBe(FAILURE);

        expect(recorded).toEqual([{ sample: driverCall('ping', true), actor: THE_PLUGIN_TRIGGERED }]);
      },
    );

    it('counts a call whose answer is no stream as failed (#67)', async () => {
      const driver = await driverWhosePing(() => undefined);

      await expect(lastValueFrom(driver.ping({ correlationId: 'c' }))).rejects.toBeInstanceOf(TypeError);

      expect(recorded.map(({ sample }) => sample)).toEqual([driverCall('ping', true)]);
    });

    // A client that cancels its search ends the call: it counts, once, and
    // as no failure of the plugin's.
    it('counts a call the server stops listening to before it ends once, not failed, as the plugin with whoever stopped listening as trigger (#67)', async () => {
      const driver = await driverWhosePing(() => new Observable(() => () => undefined));
      const listening = triggered(() => driver.ping({ correlationId: 'c' }).subscribe());

      expect(recorded).toEqual([]);

      system.run('a-client-cancels-its-search', () => listening.unsubscribe());
      listening.unsubscribe();

      expect(recorded).toEqual([
        {
          sample: driverCall('ping', false),
          actor: { ...THE_PLUGIN_TRIGGERED, trigger: { kind: 'system', reason: 'a-client-cancels-its-search' } },
        },
      ]);
    });

    it("counts a call an RxJS operator of the server's stops listening to inside next once, not failed, as the plugin (#67)", async () => {
      const driver = await driverWhosePing(
        () =>
          new Observable<proto.GatewayPingResponse>((subscriber) => {
            subscriber.next(PONG);
            subscriber.next(PONG);
          }),
      );

      await expect(triggered(() => lastValueFrom(driver.ping({ correlationId: 'c' }).pipe(take(1))))).resolves.toBe(
        PONG,
      );

      expect(recorded).toEqual([{ sample: driverCall('ping', false), actor: THE_PLUGIN_TRIGGERED }]);
    });

    it('counts nothing until the server subscribes, then each subscription as a call of its own (#67)', async () => {
      load(() => new InMemoryGatewayDriver());
      const driver = await source.build(GW, routedPlugin());

      const answer = driver.ping({ correlationId: 'c' });
      expect(recorded).toEqual([]);

      await lastValueFrom(answer);
      await lastValueFrom(answer);

      expect(recorded.map(({ sample }) => sample)).toEqual([driverCall('ping', false), driverCall('ping', false)]);
    });

    // The recorder never throws. Should it ever, the server's subscriber
    // still gets exactly what the plugin answered.
    it("hands the server the plugin's answer as it is when the recorder fails (#67)", async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      record.mockImplementation(() => {
        throw new Error('The recorder failed');
      });
      const found = { externalId: '13', title: 'Catan' } as proto.GameSearchData;
      const pluginDriver = new InMemoryGatewayDriver({ searchResults: [found] });
      const stopped = jest.fn();
      jest.spyOn(pluginDriver, 'ping').mockImplementation(() => throwError(() => FAILURE));
      jest.spyOn(pluginDriver, 'fetchGame').mockImplementation(() => new Observable(() => stopped));
      load(() => pluginDriver);
      const driver = await source.build(GW, routedPlugin());

      await expect(
        lastValueFrom(driver.searchGames({ correlationId: 'c', query: 'catan' }).pipe(toArray())),
      ).resolves.toEqual([
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_RESULT, game: found },
        { correlationId: 'c', status: proto.ResultStatus.RESULT_STATUS_SOURCE_DONE },
      ]);
      await expect(lastValueFrom(driver.ping({ correlationId: 'c' }))).rejects.toBe(FAILURE);
      const listening = driver.fetchGame({ correlationId: 'c', externalId: '13' }).subscribe();
      expect(() => listening.unsubscribe()).not.toThrow();
      expect(stopped).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledTimes(3);
    });

    // The recorder catches everything it does, its logging included. One
    // that throws has broken that, so it is logged, once: the regression
    // shows, without a log line for every call it fails on.
    it('logs a recorder that throws once, however many calls it fails on, and the calls still complete (#67)', async () => {
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const broken = new Error('The recorder failed');
      record.mockImplementation(() => {
        throw broken;
      });
      load(() => new InMemoryGatewayDriver());
      const driver = await source.build(GW, routedPlugin());

      await expect(lastValueFrom(driver.ping({ correlationId: 'one' }))).resolves.toMatchObject({
        correlationId: 'one',
      });
      await expect(lastValueFrom(driver.ping({ correlationId: 'two' }))).resolves.toMatchObject({
        correlationId: 'two',
      });

      expect(record).toHaveBeenCalledTimes(2);
      expect(logged.mock.calls).toEqual([
        [
          'The plugin activity recorder threw, which it never should, so DataGateway calls go uncounted ' +
            'while it does: The recorder failed',
          broken.stack,
        ],
      ]);
    });

    describe('timing', () => {
      beforeEach(() => {
        jest.useFakeTimers();
      });

      afterEach(() => {
        jest.useRealTimers();
      });

      it('times a call from when the server subscribes to when it ends, not from when the operation is called (#67)', async () => {
        const driver = await driverWhosePing(
          () =>
            new Observable<proto.GatewayPingResponse>((subscriber) => {
              const answering = setTimeout(() => {
                subscriber.next(PONG);
                subscriber.complete();
              }, 250);

              return () => clearTimeout(answering);
            }),
        );
        const answer = driver.ping({ correlationId: 'c' });
        await jest.advanceTimersByTimeAsync(1_000);

        const answered = lastValueFrom(answer);
        await jest.advanceTimersByTimeAsync(250);

        await expect(answered).resolves.toBe(PONG);
        expect(recorded.map(({ sample }) => sample.durationMs)).toEqual([250]);
      });

      // What the server does once the answer has ended is the server's own
      // work: the time stops where the plugin's answer ends.
      it.each<[string, (subscriber: Subscriber<proto.GatewayPingResponse>) => void]>([
        [
          'completes',
          (subscriber) => {
            subscriber.next(PONG);
            subscriber.complete();
          },
        ],
        ['fails', (subscriber) => subscriber.error(FAILURE)],
      ])(
        "stops the time when the plugin's answer %s, leaving out the server's handling of its end (#67)",
        async (_how, end) => {
          const driver = await driverWhosePing(
            () =>
              new Observable<proto.GatewayPingResponse>((subscriber) => {
                const ending = setTimeout(() => end(subscriber), 250);

                return () => clearTimeout(ending);
              }),
          );
          const handled = new Promise<void>((resolve) => {
            // The server takes 100 ms over the answer's end.
            const handleTheEnd = () => {
              jest.advanceTimersByTime(100);
              resolve();
            };

            driver.ping({ correlationId: 'c' }).subscribe({ complete: handleTheEnd, error: handleTheEnd });
          });

          await jest.advanceTimersByTimeAsync(250);
          await handled;

          expect(recorded.map(({ sample }) => sample.durationMs)).toEqual([250]);
        },
      );

      // The server's `take(1)` stops listening inside the plugin's frame,
      // before the plugin's subscribe returns. What the plugin does after it
      // is past the end of the call, which the server no longer waits for (#67).
      it('stops the time when the server stops listening inside a frame the plugin emits synchronously, leaving out what the plugin does after (#67)', async () => {
        const driver = await driverWhosePing(
          () =>
            new Observable<proto.GatewayPingResponse>((subscriber) => {
              jest.advanceTimersByTime(250);
              subscriber.next(PONG);
              // The plugin keeps working for 100 ms after its frame.
              jest.advanceTimersByTime(100);
            }),
        );

        await expect(triggered(() => lastValueFrom(driver.ping({ correlationId: 'c' }).pipe(take(1))))).resolves.toBe(
          PONG,
        );

        expect(recorded.map(({ sample }) => sample.durationMs)).toEqual([250]);
      });
    });
  });

  // A plugin's operation that never answers, or a stream that stalls, would
  // otherwise hold its caller, and the gateway worker's search, for ever.
  // Every call has a bound, the same in both execution modes: a
  // single-answer operation in total, a stream by the gap between its
  // frames, so a long, healthy stream isn't cut off (#1355).
  describe('a bound on each call into the driver', () => {
    const TOOK_TOO_LONG = (operation: string) =>
      `Plugin 'acme-games' took too long over a ${operation} call to its DataGateway: the server waited 60 seconds. ` +
      'Check that its upstream can be reached, or report this to the plugin author.';

    /** How the server's subscriber saw an answer: its frames, and how it ended, if it has. */
    interface Watched {
      end?: 'completed' | { readonly failed: unknown };
      readonly frames: unknown[];
    }

    /** Subscribes to `answer` as the server does, and keeps what reaches it. */
    const watch = (answer: Observable<unknown>): Watched => {
      const watched: Watched = { frames: [] };

      answer.subscribe({
        next: (frame) => watched.frames.push(frame),
        complete: () => {
          watched.end = 'completed';
        },
        error: (err: unknown) => {
          watched.end = { failed: err };
        },
      });

      return watched;
    };

    /** A driver built from a plugin whose `operation` answers with what `answer` returns. */
    const driverWhose = async (
      operation: DataGatewayDriverOperation,
      answer: () => unknown,
    ): Promise<DataGatewayDriver> => {
      const pluginDriver = new InMemoryGatewayDriver();
      jest.spyOn(pluginDriver, operation).mockImplementation(answer as never);
      load(() => pluginDriver);

      return source.build(GW, routedPlugin());
    };

    /** What the bound fails a call of `operation` with. */
    const timedOut = (operation: DataGatewayDriverOperation) => ({
      failed: expect.objectContaining({
        name: 'PluginDataGatewayCallTimeoutError',
        slug: SLUG,
        operation,
        waitedMs: 60_000,
        code: status.DEADLINE_EXCEEDED,
        message: TOOK_TOO_LONG(operation),
      }),
    });

    beforeEach(() => {
      jest.useFakeTimers();
    });

    // In this order, as for the build's bound.
    afterEach(() => {
      jest.restoreAllMocks();
      jest.useRealTimers();
    });

    it('a unary call with no answer fails after 60 s with PluginDataGatewayCallTimeoutError (#1355)', async () => {
      const driver = await driverWhose('ping', () => NEVER);
      const watched = watch(driver.ping({ correlationId: 'c' }));

      await jest.advanceTimersByTimeAsync(59_999);
      expect(watched.end).toBeUndefined();

      await jest.advanceTimersByTimeAsync(1);

      expect(PLUGIN_DRIVER_CALL_FIRST_ANSWER_MS).toBe(60_000);
      expect(watched.end).toEqual(timedOut('ping'));
      expect((watched.end as { failed: unknown }).failed).toBeInstanceOf(PluginDataGatewayCallTimeoutError);
      expect(jest.getTimerCount()).toBe(0);
    });

    // A single answer that comes but never ends the call is no answer the
    // server can use: the whole call is bounded, not each wait within it.
    it('a single-answer call that answers at 59 s and never completes fails at 60 s (#1355)', async () => {
      const answers = new Subject<proto.FetchGameResponse>();
      const driver = await driverWhose('fetchGame', () => answers);
      const watched = watch(driver.fetchGame({ correlationId: 'c', externalId: '13' }));

      await jest.advanceTimersByTimeAsync(59_000);
      answers.next({ correlationId: 'c' } as proto.FetchGameResponse);
      await jest.advanceTimersByTimeAsync(999);

      expect(watched).toEqual({ frames: [{ correlationId: 'c' }] });

      await jest.advanceTimersByTimeAsync(1);

      expect(watched.end).toEqual(timedOut('fetchGame'));
    });

    it('a stream that never sends its first frame fails after 60 s (#1355)', async () => {
      const driver = await driverWhose('searchGames', () => NEVER);
      const watched = watch(driver.searchGames({ correlationId: 'c', query: 'ca' }));

      await jest.advanceTimersByTimeAsync(59_999);
      expect(watched.end).toBeUndefined();

      await jest.advanceTimersByTimeAsync(1);

      expect(watched.end).toEqual(timedOut('searchGames'));
    });

    // What the plugin sends once the server stopped waiting reaches no one:
    // its code can't be stopped in-process, only abandoned.
    it('a stream fails when 60 s pass between frames (#1355)', async () => {
      const frames = new Subject<proto.GatewaySearchResult>();
      const driver = await driverWhose('searchGames', () => frames);
      const watched = watch(driver.searchGames({ correlationId: 'c', query: 'ca' }));

      frames.next({ correlationId: 'first' } as proto.GatewaySearchResult);
      await jest.advanceTimersByTimeAsync(50_000);
      frames.next({ correlationId: 'second' } as proto.GatewaySearchResult);
      await jest.advanceTimersByTimeAsync(59_999);

      expect(watched.end).toBeUndefined();

      await jest.advanceTimersByTimeAsync(1);
      frames.next({ correlationId: 'too late' } as proto.GatewaySearchResult);
      frames.complete();

      expect(PLUGIN_DRIVER_CALL_IDLE_MS).toBe(60_000);
      expect(watched).toEqual({
        frames: [{ correlationId: 'first' }, { correlationId: 'second' }],
        end: timedOut('searchGames'),
      });
      // Counted once, as failed, over the 50 s to its last frame and the 60 s after it.
      expect(recorded.map(({ sample }) => [sample.label, sample.failed, sample.durationMs])).toEqual([
        ['searchGames', true, 110_000],
      ]);
    });

    it('a stream that emits and never completes fails 60 s after its last frame (#1355)', async () => {
      const frames = new Subject<proto.FetchGamesResponse>();
      const driver = await driverWhose('fetchGames', () => frames);
      const watched = watch(driver.fetchGames({ correlationId: 'c', externalIds: ['13'] }));

      await jest.advanceTimersByTimeAsync(10_000);
      frames.next({ correlationId: 'c', externalId: '13' } as proto.FetchGamesResponse);
      await jest.advanceTimersByTimeAsync(59_999);

      expect(watched.end).toBeUndefined();

      await jest.advanceTimersByTimeAsync(1);

      expect(watched.end).toEqual(timedOut('fetchGames'));
    });

    it('a long stream with frames under 60 s apart completes (#1355)', async () => {
      const frames = new Subject<proto.GatewaySearchResult>();
      const driver = await driverWhose('fetchExpansions', () => frames);
      const watched = watch(driver.fetchExpansions({ correlationId: 'c', baseExternalId: '13' }));

      for (let frame = 0; frame < 5; frame++) {
        await jest.advanceTimersByTimeAsync(59_999);
        frames.next({ correlationId: `${frame}` } as proto.GatewaySearchResult);
      }

      await jest.advanceTimersByTimeAsync(59_999);
      frames.complete();

      expect(watched.end).toBe('completed');
      expect(watched.frames).toHaveLength(5);
      expect(recorded.map(({ sample }) => [sample.failed, sample.durationMs])).toEqual([[false, 6 * 59_999]]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('a timed-out call is recorded as a failed DriverCall (#1355)', async () => {
      const driver = await driverWhose('listMechanics', () => NEVER);
      triggered(() => watch(driver.listMechanics({ correlationId: 'c' })));

      await jest.advanceTimersByTimeAsync(60_000);

      expect(recorded).toEqual([
        {
          sample: {
            pluginId: PLUGIN_ID,
            installedAt: new Date(INSTALLED_AT),
            slug: SLUG,
            counter: PluginActivityCounter.DriverCall,
            label: 'listMechanics',
            failed: true,
            durationMs: 60_000,
          },
          actor: THE_PLUGIN_TRIGGERED,
        },
      ]);
    });

    it('the operation is called and subscribed inside the plugin actor scope (#1355)', async () => {
      const seen: Record<string, Actor | null> = {};
      const driver = await driverWhose('describe', () => {
        seen.operationCalled = audit.getActor();

        // Answered after a turn of its own, as a plugin awaiting its upstream
        // does. Not on a fake timer: those run their callbacks in the scope
        // of whoever moves the clock.
        return new Observable<proto.DescribeResponse>((subscriber) => {
          seen.operationSubscribed = audit.getActor();
          void Promise.resolve().then(() => {
            seen.operationAnswering = audit.getActor();
            subscriber.next({ correlationId: 'c' } as proto.DescribeResponse);
            subscriber.complete();
          });
        });
      });
      const watched = triggered(() => watch(driver.describe({ correlationId: 'c' })));

      await jest.advanceTimersByTimeAsync(0);

      expect(watched.end).toBe('completed');
      expect(seen).toEqual({
        operationCalled: THE_PLUGIN_TRIGGERED,
        operationSubscribed: THE_PLUGIN_TRIGGERED,
        operationAnswering: THE_PLUGIN_TRIGGERED,
      });
    });

    // The bound's end is the server no longer listening, so the plugin's
    // teardown is the plugin's code again, and runs as the plugin.
    it("tears a timed-out answer down as the plugin, once, and the server's subscriber sees the failure as its own actor (#1355)", async () => {
      const seen: Record<string, Actor | null> = {};
      const tornDownAs: Array<Actor | null> = [];
      const driver = await driverWhose(
        'listLanguages',
        () =>
          new Observable(() => () => {
            tornDownAs.push(audit.getActor());
          }),
      );
      triggered(() =>
        driver.listLanguages({ correlationId: 'c' }).subscribe({
          error: () => {
            seen.error = audit.getActor();
          },
        }),
      );

      await jest.advanceTimersByTimeAsync(60_000);

      expect(tornDownAs).toEqual([THE_PLUGIN_TRIGGERED]);
      expect(seen).toEqual({ error: TRIGGER });
    });

    // The bound's end runs the plugin's teardown from the bound's timer. One
    // that throws there would be reported by RxJS as unhandled, and Node
    // would end the process: it is logged as the plugin instead, and the
    // call fails with the timeout all the same (#1355).
    it('a timed-out answer whose teardown throws still fails with the timeout, and the throw is logged as the plugin (#1355)', async () => {
      const loggedAs: Array<Actor | null> = [];
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {
        loggedAs.push(audit.getActor());
      });
      const driver = await driverWhose(
        'ping',
        () =>
          new Observable(() => () => {
            throw new Error('The socket was already closed');
          }),
      );
      const watched = triggered(() => watch(driver.ping({ correlationId: 'c' })));

      await jest.advanceTimersByTimeAsync(60_000);

      expect(watched.end).toEqual(timedOut('ping'));
      expect(warned).toHaveBeenCalledTimes(1);
      expect(warned).toHaveBeenCalledWith(
        expect.stringMatching(
          /^Plugin 'acme-games' threw from its ping call's teardown, as the server stopped listening: .*The socket was already closed/s,
        ),
      );
      expect(loggedAs).toEqual([THE_PLUGIN_TRIGGERED]);
      expect(jest.getTimerCount()).toBe(0);
    });

    // Like the build's bound, it doesn't keep the process from exiting, and
    // it goes as soon as the call ends however it ends.
    it('keeps one timer while a call is under way, which does not hold the process open, and none once it ends (#1355)', async () => {
      const answers = new Subject<proto.GatewayPingResponse>();
      const driver = await driverWhose('ping', () => answers);
      const timers = jest.spyOn(globalThis, 'setTimeout');

      const answered = watch(driver.ping({ correlationId: 'c' }));

      expect(jest.getTimerCount()).toBe(1);
      expect(timers.mock.results.map((set) => (set.value as NodeJS.Timeout).hasRef())).toEqual([false]);

      answers.next(PONG);
      answers.complete();

      expect(answered.end).toBe('completed');
      expect(jest.getTimerCount()).toBe(0);

      const stopped = driver.ping({ correlationId: 'c' }).subscribe();
      stopped.unsubscribe();

      expect(jest.getTimerCount()).toBe(0);
    });

    // DataGatewayDriver's contract names the streaming RPCs in prose, and
    // the gateway protocol's proto is where they are declared. Bounding a
    // stream as a single answer would cut a long, healthy search off at a
    // minute; bounding a single answer as a stream would let it run on (#1355).
    it('bounds as streams exactly the operations the gateway protocol answers with a server stream (#1355)', () => {
      const gatewayProto = readFileSync(
        path.join(__dirname, '../../../../proto/gateway/src/proto/bge/gateway/v1/gateway.proto'),
        'utf8',
      );
      const service = /^service GatewayService \{$([\s\S]*?)^\}$/m.exec(gatewayProto)?.[1] ?? '';
      const rpcs = [...service.matchAll(/^\s*rpc (\w+)\([^)]*\) returns \((stream )?/gm)].map(([, rpc, stream]) => ({
        operation: `${rpc[0].toLowerCase()}${rpc.slice(1)}`,
        streams: stream !== undefined,
      }));

      expect(rpcs.map(({ operation }) => operation).sort()).toEqual([...DATA_GATEWAY_DRIVER_OPERATIONS].sort());
      expect([...STREAMING_DRIVER_OPERATIONS].sort()).toEqual(
        rpcs
          .filter(({ streams }) => streams)
          .map(({ operation }) => operation)
          .sort(),
      );
      expect([...STREAMING_DRIVER_OPERATIONS].sort()).toEqual([
        'fetchExpansions',
        'fetchFamilyGames',
        'fetchGames',
        'fetchProductsForGame',
        'searchGames',
        'searchProducts',
      ]);
    });

    // A driver's `dispose` and `handleInbound` are calls into the plugin too.
    // The gateway registry awaits a dispose at shutdown, so one that never
    // settles must not hold it: the server stops waiting, logs it, and goes
    // on (#1355).
    describe("a driver's dispose and handleInbound", () => {
      /** A driver built from a plugin whose `dispose`, and `handleInbound` when given, are these. */
      const driverWith = async (
        dispose: () => unknown,
        handleInbound?: (event: GatewayInboundEvent) => Promise<void>,
      ): Promise<DataGatewayDriver> => {
        const pluginDriver = Object.assign(new InMemoryGatewayDriver(), handleInbound ? { handleInbound } : {});
        jest.spyOn(pluginDriver, 'dispose').mockImplementation(dispose as never);
        load(() => pluginDriver);

        return source.build(GW, routedPlugin());
      };

      // The gateway registry waits DRIVER_DISPOSE_TIMEOUT_MS for its drivers
      // at shutdown, and the plugins are disposed after that. A driver's
      // dispose bounded any longer could still run under its plugin's
      // dispose (#1686).
      it("a dispose that never settles resolves once the gateway registry's shutdown wait, DRIVER_DISPOSE_TIMEOUT_MS, has passed, which is logged (#1355)", async () => {
        const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const driver = await driverWith(() => new Promise<never>(() => undefined));
        let disposed = false;

        const disposing = driver.dispose();
        void Promise.resolve(disposing).then(() => {
          disposed = true;
        });

        await jest.advanceTimersByTimeAsync(DRIVER_DISPOSE_TIMEOUT_MS - 1);
        expect(disposed).toBe(false);

        await jest.advanceTimersByTimeAsync(1);

        expect(disposed).toBe(true);
        expect(warned).toHaveBeenCalledWith(
          `The DataGateway driver of plugin 'acme-games' did not finish its dispose hook within ${DRIVER_DISPOSE_TIMEOUT_MS} ms; ` +
            'it is no longer waited for',
        );
      });

      // A throw is the plugin's own answer, as before the bound: the gateway
      // registry logs it where it disposes.
      it("a dispose that throws still rejects with the plugin's error (#1355)", async () => {
        const failure = new Error('The connection pool was never opened');
        const driver = await driverWith(() => Promise.reject(failure));

        await expect(driver.dispose()).rejects.toBe(failure);
      });

      it('a handleInbound that never settles resolves after 60 s, which is logged (#1355)', async () => {
        const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        const driver = await driverWith(
          async () => undefined,
          () => new Promise<never>(() => undefined),
        );
        let handled = false;

        void driver.handleInbound?.(INBOUND).then(() => {
          handled = true;
        });

        await jest.advanceTimersByTimeAsync(PLUGIN_DRIVER_CALL_FIRST_ANSWER_MS - 1);
        expect(handled).toBe(false);

        await jest.advanceTimersByTimeAsync(1);

        expect(handled).toBe(true);
        expect(warned).toHaveBeenCalledWith(
          "The DataGateway driver of plugin 'acme-games' did not finish handling an inbound event within 60000 ms; " +
            'it is no longer waited for',
        );
      });

      it("a handleInbound that throws still rejects with the plugin's error (#1355)", async () => {
        const failure = new Error('Unknown topic');
        const driver = await driverWith(
          async () => undefined,
          () => Promise.reject(failure),
        );

        await expect(driver.handleInbound?.(INBOUND)).rejects.toBe(failure);
      });

      it('each keeps one timer while under way, which does not hold the process open, and none once it ends (#1355)', async () => {
        const disposal = deferred<void>();
        const handling = deferred<void>();
        const driver = await driverWith(
          () => disposal.promise,
          () => handling.promise,
        );
        const timers = jest.spyOn(globalThis, 'setTimeout');

        const disposing = driver.dispose();
        const handled = driver.handleInbound?.(INBOUND);

        expect(jest.getTimerCount()).toBe(2);
        expect(timers.mock.results.map((set) => (set.value as NodeJS.Timeout).hasRef())).toEqual([false, false]);

        disposal.resolve();
        handling.resolve();
        await disposing;
        await handled;

        expect(jest.getTimerCount()).toBe(0);
      });
    });
  });
});
