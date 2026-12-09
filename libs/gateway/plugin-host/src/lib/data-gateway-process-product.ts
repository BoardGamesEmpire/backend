import { describeThrown } from '@bge/logger';
import type { DriverHandle, PluginProcess, ProcessSource } from '@bge/plugin';
import { PluginProcessExitedError } from '@bge/plugin';
import type { DataGatewayDriver, DataGatewayDriverOperation } from '@boardgamesempire/gateway-driver-contract';
import { isDataGatewayDriver } from '@boardgamesempire/gateway-driver-contract';
import { PLUGIN_DISPOSE_TIMEOUT_MS } from '@boardgamesempire/plugin-contract';
import { Logger } from '@nestjs/common';
import type { Observable } from 'rxjs';
import { defer, from, lastValueFrom, switchMap, takeUntil, timer } from 'rxjs';
import { failingAfter, PLUGIN_DRIVER_BUILD_TIMEOUT_MS } from './plugin-data-gateway.source';
import { PluginDataGatewayBuildError, PluginDataGatewayBuildTimeoutError } from './plugin-host.errors';

const logger = new Logger('DataGatewayProcessProduct');

/**
 * How long the server waits for a plugin's process to dispose of a driver
 * the server refused, before it goes on with the refusal (#1686, #197):
 * what a plugin's own `dispose` hook gets everywhere else. A build must
 * settle whatever that hook does.
 */
export const REFUSED_DRIVER_DISPOSE_WAIT_MS = PLUGIN_DISPOSE_TIMEOUT_MS;

/**
 * `call`'s answer, failed with `onTimeout`'s error when it hasn't ended
 * within `waitMs` ({@link failingAfter}). The server then stops listening,
 * which tells the process that nobody waits for the answer any more.
 */
function within<T>(waitMs: number, call: Observable<T>, onTimeout: () => Error): Observable<T> {
  return failingAfter(() => call, waitMs, onTimeout);
}

/** A driver a plugin's process built, as the server addresses it: by its id, in the process that holds it. */
interface HeldDriver {
  readonly driverId: number;

  /** The source's generation when the process built it. */
  readonly generation: number;

  readonly pluginProcess: PluginProcess;
}

/** What the process answers for a driver it registered: the id it knows it by, and the names of its operations. */
function isDriverHandle(answer: unknown): answer is DriverHandle {
  return (
    typeof answer === 'object' &&
    answer !== null &&
    'driverId' in answer &&
    typeof answer.driverId === 'number' &&
    Number.isSafeInteger(answer.driverId) &&
    'operations' in answer &&
    Array.isArray(answer.operations) &&
    answer.operations.every((name) => typeof name === 'string')
  );
}

/** What each operation of {@link driverShapeOf} is: any function will do, since the check calls none. */
const OPERATION_STAND_IN = (): void => undefined;

/**
 * Stands for a driver the process holds, by the names it answers with a
 * function, so the driver check the plugin DataGateway source runs
 * in-process can run on it here (#197).
 */
function driverShapeOf(operations: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(operations.map((name) => [name, OPERATION_STAND_IN]));
}

/** The process `source` answers now, with its generation, read together so the two always agree. */
function currentProcess(source: ProcessSource): { generation: number; pluginProcess: PluginProcess } {
  return { generation: source.generation(), pluginProcess: source.current() };
}

/**
 * Invokes the plugin's driver factory in the process `source` answers now,
 * and answers the driver it built there, or what it gave when the process
 * holds no driver for it.
 *
 * A driver the process holds is checked by the names of its operations, as
 * the plugin DataGateway source checks a driver in-process (#197). One that
 * isn't a driver is let go of in the process, as the source lets go of one
 * in-process, and refused with the `PluginDataGatewayBuildError` the source
 * refuses it with there.
 *
 * `bound` decides how long the driver factory has: the first build is
 * bounded by the plugin DataGateway source, which calls it, and a build
 * after a restart bounds itself (see `ProcessDriver`).
 */
async function buildDriver(
  source: ProcessSource,
  bound: (invoking: Observable<unknown>) => Observable<unknown> = (invoking) => invoking,
): Promise<HeldDriver | { readonly answer: unknown }> {
  const { generation, pluginProcess } = currentProcess(source);
  const answer = await lastValueFrom(bound(pluginProcess.call({ kind: 'product' }, 'invoke', [])), {
    defaultValue: undefined,
  });

  if (!isDriverHandle(answer)) {
    return { answer };
  }

  const held: HeldDriver = { driverId: answer.driverId, generation, pluginProcess };

  if (!isDataGatewayDriver(driverShapeOf(answer.operations))) {
    await letGoOfRefused(source.slug, held);

    throw new PluginDataGatewayBuildError(source.slug);
  }

  return held;
}

/** The process `source` answers now, or null once the source has let go of it. */
function heldProcess(source: ProcessSource): PluginProcess | null {
  try {
    return source.current();
  } catch (err) {
    if (err instanceof PluginProcessExitedError) {
      return null;
    }

    throw err;
  }
}

/** Settles once `disposing` has ended. Quiet when the process has exited meanwhile. */
async function quietOnceExited(disposing: Observable<unknown>): Promise<void> {
  try {
    await lastValueFrom(disposing, { defaultValue: undefined });
  } catch (err) {
    if (!(err instanceof PluginProcessExitedError)) {
      throw err;
    }
  }
}

/**
 * Asks the process to let go of `target`, and settles once it has, or after
 * `PLUGIN_DISPOSE_TIMEOUT_MS`, what a plugin's own `dispose` hook gets
 * everywhere else (#1355). Past it the server stops listening, which tells
 * the process that nobody waits for the answer any more, and leaves no call
 * pending on the process; whoever awaits this warns of the wait (#197).
 * Quiet when the process has exited: what `target` held went with it
 * (#1686).
 */
function disposeIn(pluginProcess: PluginProcess, target: Parameters<PluginProcess['call']>[0]): Promise<void> {
  return quietOnceExited(pluginProcess.call(target, 'dispose', []).pipe(takeUntil(timer(PLUGIN_DISPOSE_TIMEOUT_MS))));
}

/**
 * Has the process dispose of a driver the server refused, as the plugin
 * DataGateway source disposes of one in-process: a failure is logged, and
 * the refusal goes on (#1686). So is a dispose still running after
 * {@link REFUSED_DRIVER_DISPOSE_WAIT_MS}, which the server stops waiting
 * for: nothing else bounds a build after a restart, and every operation of
 * the driver waits on that build (#197).
 */
async function letGoOfRefused(slug: string, held: HeldDriver): Promise<void> {
  const disposing = held.pluginProcess.call({ kind: 'driver', driverId: held.driverId }, 'dispose', []);

  try {
    await quietOnceExited(
      within(
        REFUSED_DRIVER_DISPOSE_WAIT_MS,
        disposing,
        () => new Error(`its dispose had not finished after ${REFUSED_DRIVER_DISPOSE_WAIT_MS / 1_000} seconds`),
      ),
    );
  } catch (err) {
    logger.warn(
      `Failed to dispose of what plugin '${slug}' handed over, which the server did not use: ${describeThrown(err)}`,
    );
  }
}

/**
 * One driver of a plugin that runs in a separate process, as the server
 * calls it (#197). Each operation is sent to the process that built the
 * driver, by the id that process gave it. Once `source` answers a newer
 * process, the driver is built again there, once for every operation
 * waiting on it, and the new id is held from then on: an id is never sent
 * to a process of another generation, which would hold no driver by it, or
 * another one.
 *
 * Between a process's crash and the next one's load the source answers no
 * process, and each operation fails with `PluginProcessExitedError`.
 */
class ProcessDriver {
  private disposal: Promise<void> | null = null;
  private rebuilding: Promise<HeldDriver> | null = null;

  constructor(
    private readonly source: ProcessSource,
    private held: HeldDriver,
  ) {}

  /**
   * The driver as the server calls it: the contract's operations and
   * `dispose`, and nothing else. Not `handleInbound`, even when the plugin's
   * driver has one: nothing delivers inbound events to a driver in either
   * mode yet, and #196, which defines them, sends it to the process too.
   */
  asDriver(): DataGatewayDriver {
    // Spelled out per operation, as `aroundDriverCalls` is, so each keeps its
    // request and answer types, and a new RPC fails this object's type until
    // it is sent here too.
    return {
      ping: (request) => this.call('ping', request),
      check: (request) => this.call('check', request),
      describe: (request) => this.call('describe', request),
      searchGames: (request) => this.call('searchGames', request),
      fetchGame: (request) => this.call('fetchGame', request),
      fetchGames: (request) => this.call('fetchGames', request),
      fetchExpansions: (request) => this.call('fetchExpansions', request),
      listLanguages: (request) => this.call('listLanguages', request),
      listPlatforms: (request) => this.call('listPlatforms', request),
      listCategories: (request) => this.call('listCategories', request),
      listMechanics: (request) => this.call('listMechanics', request),
      findUpstreamAccount: (request) => this.call('findUpstreamAccount', request),
      dispose: () => this.dispose(),
    };
  }

  /**
   * Sends `op` once the answer is subscribed to. After the source has let go
   * of the process it fails with `PluginProcessExitedError`, as a call to a
   * process that has exited does.
   */
  private call<T>(op: DataGatewayDriverOperation, request: unknown): Observable<T> {
    return defer(() => {
      const target = this.target();
      const answer =
        target instanceof Promise
          ? from(target).pipe(switchMap((held) => this.send(held, op, request)))
          : this.send(target, op, request);

      // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- data from outside the process; parse it through a schema (#1322)
      return answer as Observable<T>;
    });
  }

  private send(held: HeldDriver, op: DataGatewayDriverOperation, request: unknown): Observable<unknown> {
    return held.pluginProcess.call({ kind: 'driver', driverId: held.driverId }, op, [request]);
  }

  /**
   * The driver in the process the source answers now: the one held, or one
   * built there for every caller at once. Throws `PluginProcessExitedError`
   * once the source has let go of the process, so nothing is sent to one
   * that is shutting down.
   */
  private target(): HeldDriver | Promise<HeldDriver> {
    const { generation } = currentProcess(this.source);

    if (this.held.generation === generation) {
      return this.held;
    }

    this.rebuilding ??= this.rebuild().finally(() => {
      this.rebuilding = null;
    });

    return this.rebuilding;
  }

  /**
   * Builds the driver again in the process the source answers now. Without
   * a driver there, the operation fails with the `PluginDataGatewayBuildError`
   * a failed build fails with, and the next one tries again.
   *
   * The driver factory there has {@link PLUGIN_DRIVER_BUILD_TIMEOUT_MS}, as
   * it had for the first build, which the plugin DataGateway source bounds.
   * Nothing bounds this one from outside, and every operation waits on it:
   * one that never settled would hold them all until the process next
   * started again. Past the bound the operations waiting fail with the
   * `PluginDataGatewayBuildTimeoutError` a slow first build fails with, the
   * process is told nobody waits for the driver, so it disposes of one that
   * comes late, and the next operation tries again.
   */
  private async rebuild(): Promise<HeldDriver> {
    const { slug } = this.source;
    const built = await buildDriver(this.source, (invoking) =>
      within(
        PLUGIN_DRIVER_BUILD_TIMEOUT_MS,
        invoking,
        () => new PluginDataGatewayBuildTimeoutError(slug, PLUGIN_DRIVER_BUILD_TIMEOUT_MS),
      ),
    );

    if (!('driverId' in built)) {
      throw new PluginDataGatewayBuildError(this.source.slug);
    }

    this.held = built;

    return built;
  }

  /**
   * Disposes of the driver in the process that holds it, once. Nothing is
   * sent when that process is gone, or the source has let go of it: the
   * driver went with it (#1686).
   */
  private dispose(): Promise<void> {
    this.disposal ??= this.disposeOnce();

    return this.disposal;
  }

  private async disposeOnce(): Promise<void> {
    const { held } = this;

    if (heldProcess(this.source) === null || this.source.generation() !== held.generation) {
      return;
    }

    await disposeIn(held.pluginProcess, { kind: 'driver', driverId: held.driverId });
  }
}

/**
 * Stands in for what a data-gateway plugin's factory returned when the
 * plugin's process says it is no driver factory: never a function, so the
 * category's product check refuses it, with the message it gives a plugin
 * in-process (#197).
 */
const NOT_A_DRIVER_FACTORY: Readonly<Record<string, never>> = Object.freeze({});

/**
 * What the coordinator registers for a data-gateway plugin that runs in a
 * separate process (#197): a driver factory that stands for the one the
 * plugin's factory returned there. The plugin DataGateway source and the
 * gateway registry use it as they use an in-process plugin's.
 *
 * Each call of it has the process call the plugin's driver factory, and
 * answers a driver whose operations are sent to that process. An object the
 * process holds as a driver is refused, as in-process, when its operations
 * aren't a driver's (see `buildDriver`). An answer the process registered no
 * driver for, which is not an object, is answered as it is, so the source
 * refuses it as it refuses one in-process. A driver is built again in a
 * newer process before its next operation (see `ProcessDriver`).
 *
 * Its `dispose` hook asks the process to run the plugin's own (#1686), and,
 * like a driver's `dispose`, is a quiet no-op once the process is gone.
 * The server doesn't reach it in this mode: it lets go of the plugin through
 * the starter's dispose, and the process runs the plugin's hook as it exits.
 *
 * When the plugin's factory returned no function, this answers an object
 * instead, which the loader's product check refuses with the message it
 * gives an in-process plugin.
 */
export function dataGatewayProcessProduct(source: ProcessSource): unknown {
  if (source.current().productKind !== 'function') {
    return NOT_A_DRIVER_FACTORY;
  }

  const driverFactory = async (): Promise<unknown> => {
    const built = await buildDriver(source);

    return 'driverId' in built ? new ProcessDriver(source, built).asDriver() : built.answer;
  };

  return Object.assign(driverFactory, {
    dispose: async (): Promise<void> => {
      const pluginProcess = heldProcess(source);

      if (pluginProcess !== null) {
        await disposeIn(pluginProcess, { kind: 'product' });
      }
    },
  });
}
