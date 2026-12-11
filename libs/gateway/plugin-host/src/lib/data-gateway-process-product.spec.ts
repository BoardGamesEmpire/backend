import type { PluginProcess, ProcessSource } from '@bge/plugin';
import { PluginProcessExitedError } from '@bge/plugin';
import type { DataGatewayDriver } from '@boardgamesempire/gateway-driver-contract';
import {
  DATA_GATEWAY_DRIVER_OPERATIONS,
  isDataGatewayDriver,
  isDataGatewayDriverFactory,
} from '@boardgamesempire/gateway-driver-contract';
import { PLUGIN_DISPOSE_TIMEOUT_MS } from '@boardgamesempire/plugin-contract';
import type * as proto from '@boardgamesempire/proto-gateway';
import { Logger } from '@nestjs/common';
import { defer, firstValueFrom, lastValueFrom, Observable, of, Subject, throwError, toArray } from 'rxjs';
import { dataGatewayProcessProduct, REFUSED_DRIVER_DISPOSE_WAIT_MS } from './data-gateway-process-product';
import { dataGatewayProductCheck } from './data-gateway-product-check';
import { PLUGIN_DRIVER_BUILD_TIMEOUT_MS } from './plugin-data-gateway.source';
import { PluginDataGatewayBuildError, PluginDataGatewayBuildTimeoutError } from './plugin-host.errors';

/** What the server addresses in a plugin's process: its product, or a driver by id. */
type Target = { readonly driverId: number; readonly kind: 'driver' } | { readonly kind: 'product' };

interface SentCall {
  readonly args: unknown[];
  readonly op: string;
  readonly target: Target;
}

/** The names a driver's process answers for a whole driver: every operation, and `dispose`. */
const DRIVER_NAMES = [...DATA_GATEWAY_DRIVER_OPERATIONS, 'dispose'];

/**
 * A plugin's process as the proxy sees it: each call is recorded when it is
 * subscribed to, which is when the real one sends it. Its product is a
 * driver factory that hands out whole drivers, with ids from
 * `firstDriverId`, and its drivers answer each operation with what they
 * were sent.
 */
class FakeProcess {
  readonly sent: SentCall[] = [];
  answerInvoke: () => Observable<unknown>;
  private nextDriverId: number;

  constructor(
    readonly productKind: 'function' | 'object' = 'function',
    firstDriverId = 1,
  ) {
    this.nextDriverId = firstDriverId;
    this.answerInvoke = () => {
      const driverId = this.nextDriverId;
      this.nextDriverId += 1;

      return of({ driverId, operations: DRIVER_NAMES });
    };
  }

  call(target: Target, op: string, args: unknown[]): Observable<unknown> {
    return defer(() => {
      this.sent.push({ target, op, args });

      if (target.kind === 'product') {
        return op === 'invoke' ? this.answerInvoke() : of(undefined);
      }

      return op === 'dispose' ? of(undefined) : of({ answeredBy: target.driverId, op, request: args[0] });
    });
  }

  /** The ids of the drivers each operation but `dispose` was sent to. */
  driverIdsCalled(): number[] {
    return this.sent.flatMap(({ target, op }) =>
      target.kind === 'driver' && op !== 'dispose' ? [target.driverId] : [],
    );
  }

  invokes(): number {
    return this.sent.filter(({ target, op }) => target.kind === 'product' && op === 'invoke').length;
  }
}

/**
 * A source a spec crashes and restarts by hand, as the supervisor does: no
 * process runs the plugin from a crash until the next one has loaded it.
 */
class FakeSource implements ProcessSource {
  readonly dispose = jest.fn(async () => {
    this.disposed = true;
  });

  readonly slug = 'acme-games';
  private disposed = false;
  private gen = 1;
  private pluginProcess: FakeProcess | null;

  constructor(pluginProcess: FakeProcess) {
    this.pluginProcess = pluginProcess;
  }

  /** The process has gone, and the next one hasn't loaded the plugin yet. */
  crash(): void {
    this.pluginProcess = null;
  }

  current(): PluginProcess {
    if (this.disposed || this.pluginProcess === null) {
      throw new PluginProcessExitedError('acme-games');
    }

    return this.pluginProcess as unknown as PluginProcess;
  }

  generation(): number {
    return this.gen;
  }

  restart(next: FakeProcess): void {
    this.pluginProcess = next;
    this.gen += 1;
  }
}

const pingRequest = { correlationId: 'c-1' };

/** The plugin's driver factory, as the plugin DataGateway source calls it. */
async function driverOf(source: ProcessSource): Promise<DataGatewayDriver> {
  const product = dataGatewayProcessProduct(source);
  if (!isDataGatewayDriverFactory(product)) {
    throw new Error('Expected a driver factory');
  }

  return product();
}

/**
 * What the coordinator registers for a data-gateway plugin that runs in a
 * separate process (#197): a driver factory whose drivers send each
 * operation to the plugin's process, by the id that process gave the
 * driver, and only to that process.
 */
describe('dataGatewayProcessProduct (#197)', () => {
  it('the product passes dataGatewayProductCheck', () => {
    expect(dataGatewayProductCheck(dataGatewayProcessProduct(new FakeSource(new FakeProcess())))).toBeNull();
  });

  // The loader then refuses it, as it refuses the same product in-process,
  // and stops the process (#1083).
  it('a plugin whose factory built no driver factory gets a product the check refuses, with the in-process message', () => {
    const product = dataGatewayProcessProduct(new FakeSource(new FakeProcess('object')));

    expect(dataGatewayProductCheck(product)).toBe(
      "a data-gateway plugin's factory must return a driver factory function",
    );
  });

  it('builds each driver in the process, and sends its operations there by the id the process gave it', async () => {
    const child = new FakeProcess();
    const source = new FakeSource(child);
    const first = await driverOf(source);
    const second = await driverOf(source);

    await expect(firstValueFrom(second.ping(pingRequest))).resolves.toEqual({
      answeredBy: 2,
      op: 'ping',
      request: pingRequest,
    });
    await firstValueFrom(first.ping(pingRequest));

    expect(child.invokes()).toBe(2);
    expect(child.driverIdsCalled()).toEqual([2, 1]);
  });

  it("sends only the driver contract's operations and dispose", async () => {
    const driver = await driverOf(new FakeSource(new FakeProcess()));

    expect(isDataGatewayDriver(driver)).toBe(true);
    expect(Object.keys(driver).sort()).toEqual([...DATA_GATEWAY_DRIVER_OPERATIONS, 'dispose'].sort());
  });

  it('sends nothing until the answer is subscribed to', async () => {
    const child = new FakeProcess();
    const driver = await driverOf(new FakeSource(child));

    driver.fetchGame({ correlationId: 'c', externalId: '13' });

    expect(child.driverIdsCalled()).toEqual([]);
  });

  // The process holds an object as a driver whatever its shape, and answers
  // the names of its operations. The proxy refuses one whose operations
  // aren't a driver's, with the error and message the plugin DataGateway
  // source refuses it with in-process, and has the process dispose of it as
  // the source disposes of one in-process (#197).
  describe("a driver whose operations aren't a driver's", () => {
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it.each(DRIVER_NAMES)('is refused when it lacks %s, as in-process', async (missing) => {
      const child = new FakeProcess();
      child.answerInvoke = () => of({ driverId: 4, operations: DRIVER_NAMES.filter((name) => name !== missing) });

      const refusal = driverOf(new FakeSource(child));

      await expect(refusal).rejects.toBeInstanceOf(PluginDataGatewayBuildError);
      await expect(refusal).rejects.toThrow(
        "Plugin 'acme-games' did not provide a DataGateway driver the server can use. " +
          'The fault is in the plugin: look for an update to it, or report this to the plugin author.',
      );
    });

    it('is disposed of in its process before the refusal', async () => {
      const child = new FakeProcess();
      child.answerInvoke = () => of({ driverId: 4, operations: ['searchGames'] });

      await expect(driverOf(new FakeSource(child))).rejects.toBeInstanceOf(PluginDataGatewayBuildError);
      expect(child.sent.filter(({ target }) => target.kind === 'driver')).toEqual([
        { target: { kind: 'driver', driverId: 4 }, op: 'dispose', args: [] },
      ]);
    });

    it('is still refused when its dispose fails, which is logged', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const child = new FakeProcess();
      child.answerInvoke = () => of({ driverId: 4, operations: [] });
      const call = child.call.bind(child);
      jest
        .spyOn(child, 'call')
        .mockImplementation((target, op, args) =>
          target.kind === 'driver' ? throwError(() => new Error('it would not let go')) : call(target, op, args),
        );

      await expect(driverOf(new FakeSource(child))).rejects.toBeInstanceOf(PluginDataGatewayBuildError);
      expect(warn).toHaveBeenCalledWith(
        "Failed to dispose of what plugin 'acme-games' handed over, which the server did not use: it would not let go",
      );
    });

    // A build must settle whatever the plugin's `dispose` does, as it does
    // in-process: after a restart nothing else bounds it, and every
    // operation of the driver would wait on it for good.
    it('is still refused when its dispose never settles: the server stops waiting for it, which is logged', async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const child = new FakeProcess();
      child.answerInvoke = () => of({ driverId: 4, operations: [] });
      const call = child.call.bind(child);
      const stoppedListening = jest.fn();
      jest
        .spyOn(child, 'call')
        .mockImplementation((target, op, args) =>
          target.kind === 'driver' ? new Observable(() => stoppedListening) : call(target, op, args),
        );
      let settled = false;

      const refusal = driverOf(new FakeSource(child)).finally(() => {
        settled = true;
      });
      const refused = expect(refusal).rejects.toBeInstanceOf(PluginDataGatewayBuildError);
      await jest.advanceTimersByTimeAsync(REFUSED_DRIVER_DISPOSE_WAIT_MS - 1);

      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await refused;

      // The process hears that nobody waits for the answer any more.
      expect(stoppedListening).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        "Failed to dispose of what plugin 'acme-games' handed over, which the server did not use: " +
          'its dispose had not finished after 10 seconds',
      );
    });

    // What a plugin's own dispose hook gets everywhere else (#1686).
    it('waits ten seconds for that dispose', () => {
      expect(REFUSED_DRIVER_DISPOSE_WAIT_MS).toBe(10_000);
    });

    it('leaves no timer behind once the dispose has settled', async () => {
      jest.useFakeTimers();
      const child = new FakeProcess();
      child.answerInvoke = () => of({ driverId: 4, operations: [] });

      await expect(driverOf(new FakeSource(child))).rejects.toBeInstanceOf(PluginDataGatewayBuildError);

      expect(jest.getTimerCount()).toBe(0);
    });

    it('passes the same check in-process does when it has every operation and dispose', async () => {
      const driver = await driverOf(new FakeSource(new FakeProcess()));

      expect(isDataGatewayDriver(driver)).toBe(true);
    });
  });

  // The process registers only an object as a driver; anything else crosses
  // as it is, and the source refuses it as it would in-process (#1083).
  it('answers what the factory returned as it is when the process registered no driver for it', async () => {
    const child = new FakeProcess();
    child.answerInvoke = () => of('not a driver');

    await expect(driverOf(new FakeSource(child))).resolves.toBe('not a driver');
  });

  it('rebuilds the driver on the new child after a restart', async () => {
    const before = new FakeProcess();
    const source = new FakeSource(before);
    const driver = await driverOf(source);
    const after = new FakeProcess('function', 40);
    source.restart(after);

    await expect(firstValueFrom(driver.ping(pingRequest))).resolves.toEqual(
      expect.objectContaining({ answeredBy: 40 }),
    );
    await firstValueFrom(driver.check({ service: '' }));

    expect(after.invokes()).toBe(1);
    expect(after.driverIdsCalled()).toEqual([40, 40]);
    expect(before.driverIdsCalled()).toEqual([]);
  });

  it('never sends an old driver id to a new child', async () => {
    const before = new FakeProcess('function', 7);
    const source = new FakeSource(before);
    const driver = await driverOf(source);
    const after = new FakeProcess('function', 1);
    // The new process answers the rebuild only once both calls wait on it.
    const invoked = new Subject<unknown>();
    after.answerInvoke = () => invoked;
    source.restart(after);

    const answers = Promise.all([
      firstValueFrom(driver.ping(pingRequest)),
      firstValueFrom(driver.fetchGame({ correlationId: 'c', externalId: '13' })),
    ]);
    invoked.next({ driverId: 1, operations: DRIVER_NAMES });
    invoked.complete();
    await answers;

    // One rebuild for both, and every operation sent by the new id.
    expect(after.invokes()).toBe(1);
    expect(after.driverIdsCalled()).toEqual([1, 1]);
    expect(after.sent.some(({ target }) => target.kind === 'driver' && target.driverId === 7)).toBe(false);
  });

  // A failed build, as the plugin DataGateway source fails one in-process.
  it('fails an operation with PluginDataGatewayBuildError when the new process hands out no driver, and tries again with the next', async () => {
    const source = new FakeSource(new FakeProcess());
    const driver = await driverOf(source);
    const after = new FakeProcess('function', 3);
    const answerInvoke = after.answerInvoke;
    after.answerInvoke = () => of(null);
    source.restart(after);

    await expect(firstValueFrom(driver.ping(pingRequest))).rejects.toEqual(
      new PluginDataGatewayBuildError('acme-games'),
    );

    after.answerInvoke = answerInvoke;

    await expect(firstValueFrom(driver.ping(pingRequest))).resolves.toEqual(expect.objectContaining({ answeredBy: 3 }));
  });

  it("fails an operation with PluginDataGatewayBuildError when the new process's driver isn't a driver, and has that process dispose of it", async () => {
    const source = new FakeSource(new FakeProcess());
    const driver = await driverOf(source);
    const after = new FakeProcess('function', 3);
    after.answerInvoke = () => of({ driverId: 3, operations: ['ping'] });
    source.restart(after);

    await expect(firstValueFrom(driver.ping(pingRequest))).rejects.toBeInstanceOf(PluginDataGatewayBuildError);
    expect(after.sent.filter(({ target }) => target.kind === 'driver')).toEqual([
      { target: { kind: 'driver', driverId: 3 }, op: 'dispose', args: [] },
    ]);
  });

  // The first build has the plugin DataGateway source's bound around it. A
  // build after a restart has only this one, and every operation of the
  // driver waits on that build.
  describe('a driver built again in a process that is slow to hand it over', () => {
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('fails the operation with PluginDataGatewayBuildTimeoutError after the build bound, and tries again with the next', async () => {
      jest.useFakeTimers();
      const source = new FakeSource(new FakeProcess());
      const driver = await driverOf(source);
      const after = new FakeProcess('function', 3);
      const answerInvoke = after.answerInvoke;
      after.answerInvoke = () => new Observable(() => undefined);
      source.restart(after);
      let settled = false;

      const answer = firstValueFrom(driver.ping(pingRequest)).finally(() => {
        settled = true;
      });
      const failed = expect(answer).rejects.toEqual(
        new PluginDataGatewayBuildTimeoutError('acme-games', PLUGIN_DRIVER_BUILD_TIMEOUT_MS),
      );
      await jest.advanceTimersByTimeAsync(PLUGIN_DRIVER_BUILD_TIMEOUT_MS - 1);

      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await failed;

      after.answerInvoke = answerInvoke;

      await expect(firstValueFrom(driver.ping(pingRequest))).resolves.toEqual(
        expect.objectContaining({ answeredBy: 3 }),
      );
      expect(after.invokes()).toBe(2);
    });

    // Had the server stopped listening at the bound, a driver the process
    // answered just as it did would reach nobody, and the process, done with
    // the call, would keep it until it exits (#197).
    it('goes on listening past the bound, and has the process dispose of a driver it hands over late', async () => {
      jest.useFakeTimers();
      const source = new FakeSource(new FakeProcess());
      const driver = await driverOf(source);
      const after = new FakeProcess('function', 3);
      const late = new Subject<unknown>();
      const stoppedListening = jest.fn();
      after.answerInvoke = () =>
        new Observable((subscriber) => {
          const listening = late.subscribe(subscriber);

          return () => {
            stoppedListening();
            listening.unsubscribe();
          };
        });
      source.restart(after);

      const failed = expect(firstValueFrom(driver.ping(pingRequest))).rejects.toBeInstanceOf(
        PluginDataGatewayBuildTimeoutError,
      );
      await jest.advanceTimersByTimeAsync(PLUGIN_DRIVER_BUILD_TIMEOUT_MS);
      await failed;

      expect(stoppedListening).not.toHaveBeenCalled();

      late.next({ driverId: 9, operations: DRIVER_NAMES });
      late.complete();
      await jest.advanceTimersByTimeAsync(0);

      expect(after.sent).toContainEqual({ target: { kind: 'driver', driverId: 9 }, op: 'dispose', args: [] });
      expect(after.driverIdsCalled()).toEqual([]);
    });

    it('logs a build that fails after the server stopped waiting for it', async () => {
      jest.useFakeTimers();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const source = new FakeSource(new FakeProcess());
      const driver = await driverOf(source);
      const after = new FakeProcess('function', 3);
      const late = new Subject<unknown>();
      after.answerInvoke = () => late;
      source.restart(after);

      const failed = expect(firstValueFrom(driver.ping(pingRequest))).rejects.toBeInstanceOf(
        PluginDataGatewayBuildTimeoutError,
      );
      await jest.advanceTimersByTimeAsync(PLUGIN_DRIVER_BUILD_TIMEOUT_MS);
      await failed;

      late.error(new Error('upstream token refused'));
      await jest.advanceTimersByTimeAsync(0);

      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/acme-games.*after the server had stopped waiting.*upstream token refused/),
      );
    });

    // One deadline for whoever waits: the dispose of a driver the build
    // refused goes on past it, without holding the operation (#197).
    it('fails the operation at the build bound when the dispose of a refused driver would run past it', async () => {
      jest.useFakeTimers();
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const source = new FakeSource(new FakeProcess());
      const driver = await driverOf(source);
      const after = new FakeProcess('function', 3);
      const handOver = new Subject<unknown>();
      after.answerInvoke = () => handOver;
      const call = after.call.bind(after);
      jest
        .spyOn(after, 'call')
        .mockImplementation((target, op, args) =>
          target.kind === 'driver' && op === 'dispose' ? new Observable(() => undefined) : call(target, op, args),
        );
      source.restart(after);
      let settled = false;

      const answer = firstValueFrom(driver.ping(pingRequest)).finally(() => {
        settled = true;
      });
      const failed = expect(answer).rejects.toEqual(
        new PluginDataGatewayBuildTimeoutError('acme-games', PLUGIN_DRIVER_BUILD_TIMEOUT_MS),
      );
      await jest.advanceTimersByTimeAsync(PLUGIN_DRIVER_BUILD_TIMEOUT_MS - 1_000);
      handOver.next({ driverId: 3, operations: ['ping'] });
      handOver.complete();
      await jest.advanceTimersByTimeAsync(999);

      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(1);
      await failed;
    });

    it("fails the operation when the new process's refused driver never lets go, and tries again with the next", async () => {
      jest.useFakeTimers();
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const source = new FakeSource(new FakeProcess());
      const driver = await driverOf(source);
      const after = new FakeProcess('function', 3);
      const answerInvoke = after.answerInvoke;
      after.answerInvoke = () => of({ driverId: 3, operations: ['ping'] });
      const call = after.call.bind(after);
      jest
        .spyOn(after, 'call')
        .mockImplementation((target, op, args) =>
          target.kind === 'driver' && op === 'dispose' ? new Observable(() => undefined) : call(target, op, args),
        );
      source.restart(after);

      const failed = expect(firstValueFrom(driver.ping(pingRequest))).rejects.toBeInstanceOf(
        PluginDataGatewayBuildError,
      );
      await jest.advanceTimersByTimeAsync(REFUSED_DRIVER_DISPOSE_WAIT_MS);
      await failed;

      after.answerInvoke = answerInvoke;

      await expect(firstValueFrom(driver.ping(pingRequest))).resolves.toEqual(
        expect.objectContaining({ answeredBy: 3 }),
      );
    });

    it('leaves no timer behind once the driver is built', async () => {
      jest.useFakeTimers();
      const source = new FakeSource(new FakeProcess());
      const driver = await driverOf(source);
      source.restart(new FakeProcess('function', 3));

      await firstValueFrom(driver.ping(pingRequest));

      expect(jest.getTimerCount()).toBe(0);
    });
  });

  // The supervisor's source answers no process from a crash until the next
  // process has loaded the plugin (#197).
  describe('while no process runs the plugin', () => {
    it('fails an operation with PluginProcessExitedError, and builds the driver again once the next process runs it', async () => {
      const before = new FakeProcess();
      const source = new FakeSource(before);
      const driver = await driverOf(source);
      source.crash();

      await expect(firstValueFrom(driver.ping(pingRequest))).rejects.toThrow(PluginProcessExitedError);

      const after = new FakeProcess('function', 9);
      source.restart(after);

      await expect(firstValueFrom(driver.ping(pingRequest))).resolves.toEqual(
        expect.objectContaining({ answeredBy: 9 }),
      );
      expect(before.driverIdsCalled()).toEqual([]);
    });

    it('fails a build with PluginProcessExitedError, and builds once the next process runs the plugin', async () => {
      const source = new FakeSource(new FakeProcess());
      const product = dataGatewayProcessProduct(source);
      if (!isDataGatewayDriverFactory(product)) {
        throw new Error('Expected a driver factory');
      }

      source.crash();

      await expect(product()).rejects.toThrow(PluginProcessExitedError);

      source.restart(new FakeProcess('function', 9));

      await expect(product()).resolves.toEqual(expect.objectContaining({ ping: expect.any(Function) }));
    });

    it('disposing a driver sends nothing, and is quiet: it went with its process', async () => {
      const before = new FakeProcess();
      const source = new FakeSource(before);
      const driver = await driverOf(source);
      source.crash();

      await expect(driver.dispose?.()).resolves.toBeUndefined();

      expect(before.sent.filter(({ op }) => op === 'dispose')).toEqual([]);
    });
  });

  // The controller answers it UNAVAILABLE, as for a process that exited.
  it('fails an operation with PluginProcessExitedError once the source has let go of the process', async () => {
    const child = new FakeProcess();
    const source = new FakeSource(child);
    const driver = await driverOf(source);
    await source.dispose();

    await expect(firstValueFrom(driver.ping(pingRequest))).rejects.toThrow(PluginProcessExitedError);
    expect(child.driverIdsCalled()).toEqual([]);
  });

  describe('letting go (#1686)', () => {
    const disposals = (child: FakeProcess): SentCall[] => child.sent.filter(({ op }) => op === 'dispose');

    afterEach(() => {
      jest.useRealTimers();
    });

    it('disposing a driver disposes it in its process, once', async () => {
      const child = new FakeProcess();
      const driver = await driverOf(new FakeSource(child));

      await Promise.all([driver.dispose(), driver.dispose()]);

      expect(disposals(child)).toEqual([{ target: { kind: 'driver', driverId: 1 }, op: 'dispose', args: [] }]);
    });

    // The gateway registry disposes its drivers before the plugins are let
    // go of, and a dispose that rejected would be logged as a failure.
    it('disposing a driver is a quiet no-op once the source has let go of the process', async () => {
      const child = new FakeProcess();
      const source = new FakeSource(child);
      const driver = await driverOf(source);
      await source.dispose();

      await expect(driver.dispose()).resolves.toBeUndefined();
      expect(disposals(child)).toEqual([]);
    });

    it('disposing a driver an older process built sends nothing: it went with that process', async () => {
      const before = new FakeProcess();
      const source = new FakeSource(before);
      const driver = await driverOf(source);
      const after = new FakeProcess();
      source.restart(after);

      await expect(driver.dispose()).resolves.toBeUndefined();
      expect([...disposals(before), ...disposals(after)]).toEqual([]);
    });

    it('disposing a driver is quiet when its process has exited', async () => {
      const child = new FakeProcess();
      const driver = await driverOf(new FakeSource(child));
      jest.spyOn(child, 'call').mockReturnValue(throwError(() => new PluginProcessExitedError('acme-games')));

      await expect(driver.dispose()).resolves.toBeUndefined();
    });

    // The plugin DataGateway source stops waiting for a driver's dispose
    // after the bound and warns; the call must not stay pending on the
    // process after that, one more for every driver dropped (#1355, #197).
    it("stops listening for a driver's dispose after PLUGIN_DISPOSE_TIMEOUT_MS, which tells the process, and settles quietly", async () => {
      jest.useFakeTimers();
      const child = new FakeProcess();
      const driver = await driverOf(new FakeSource(child));
      const stoppedListening = jest.fn();
      jest.spyOn(child, 'call').mockReturnValue(new Observable(() => stoppedListening));
      let settled = false;

      const disposing = Promise.resolve(driver.dispose()).finally(() => {
        settled = true;
      });
      await jest.advanceTimersByTimeAsync(PLUGIN_DISPOSE_TIMEOUT_MS - 1);

      expect(settled).toBe(false);
      expect(stoppedListening).not.toHaveBeenCalled();

      await jest.advanceTimersByTimeAsync(1);

      await expect(disposing).resolves.toBeUndefined();
      expect(stoppedListening).toHaveBeenCalledTimes(1);
    });

    // The registry lets go of a driver whose DataGateway is switched off,
    // while an operation may be building it again in a new process (#197).
    it('disposing a driver while it is built again in a new process disposes of the one built there', async () => {
      const source = new FakeSource(new FakeProcess());
      const driver = await driverOf(source);
      const after = new FakeProcess('function', 3);
      const handOver = new Subject<unknown>();
      after.answerInvoke = () => handOver;
      source.restart(after);

      const answered = firstValueFrom(driver.ping(pingRequest));
      let disposed = false;
      const disposing = Promise.resolve(driver.dispose()).then(() => {
        disposed = true;
      });
      await Promise.resolve();

      expect(disposed).toBe(false);

      handOver.next({ driverId: 3, operations: DRIVER_NAMES });
      handOver.complete();
      await disposing;
      await answered;

      expect(after.sent).toContainEqual({ target: { kind: 'driver', driverId: 3 }, op: 'dispose', args: [] });
    });

    it("leaves no timer behind once a driver's dispose has settled", async () => {
      jest.useFakeTimers();
      const driver = await driverOf(new FakeSource(new FakeProcess()));

      await driver.dispose();

      expect(jest.getTimerCount()).toBe(0);
    });

    // Any other failure is the plugin's, and the gateway registry logs it.
    it("passes on the plugin's own failure to dispose of a driver", async () => {
      const child = new FakeProcess();
      const driver = await driverOf(new FakeSource(child));
      const failed = new Error('the driver would not let go');
      jest.spyOn(child, 'call').mockReturnValue(throwError(() => failed));

      await expect(driver.dispose()).rejects.toBe(failed);
    });

    it("the product's dispose hook asks the process to run the plugin's, and is quiet once the source has let go", async () => {
      const child = new FakeProcess();
      const source = new FakeSource(child);
      const product = dataGatewayProcessProduct(source) as { dispose(): Promise<void> };

      await product.dispose();
      await source.dispose();
      await expect(product.dispose()).resolves.toBeUndefined();

      expect(disposals(child)).toEqual([{ target: { kind: 'product' }, op: 'dispose', args: [] }]);
    });
  });

  it('streams every frame an operation answers with', async () => {
    const child = new FakeProcess();
    const driver = await driverOf(new FakeSource(child));
    jest.spyOn(child, 'call').mockReturnValue(of({ frame: 1 }, { frame: 2 }));

    const request = { correlationId: 'c', query: 'catan' } as proto.GatewaySearchRequest;

    await expect(lastValueFrom(driver.searchGames(request).pipe(toArray()))).resolves.toEqual([
      { frame: 1 },
      { frame: 2 },
    ]);
  });
});
