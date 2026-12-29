import { PluginActorScope } from '@bge/actor-context';
import { PluginActivityCounter } from '@bge/database';
import type { PluginDriverSource, RoutedPlugin } from '@bge/gateway-registry';
import { DRIVER_DISPOSE_TIMEOUT_MS, GatewayRoutingRefusedError } from '@bge/gateway-registry';
import { describeThrown, logFailure } from '@bge/logger';
import type { LoadedPlugin, RunAsPlugin } from '@bge/plugin';
import {
  PluginActivityRecorder,
  PluginInstanceRegistry,
  PluginProcessExitedError,
  runAsServerPlugin,
  settleWithin,
  timedOutWarning,
} from '@bge/plugin';
import type {
  DataGatewayDriver,
  DataGatewayDriverFactory,
  DataGatewayDriverOperation,
} from '@boardgamesempire/gateway-driver-contract';
import {
  aroundDriverCalls,
  isDataGatewayDriver,
  isDataGatewayDriverFactory,
} from '@boardgamesempire/gateway-driver-contract';
import { Injectable, Logger } from '@nestjs/common';
import { AsyncLocalStorage } from 'node:async_hooks';
import { defer, finalize, from, Observable, Subject, takeUntil, tap } from 'rxjs';
import {
  PluginDataGatewayBuildError,
  PluginDataGatewayBuildTimeoutError,
  PluginDataGatewayCallTimeoutError,
} from './plugin-host.errors';
import { hasNoProcessNow } from './process-product-source';

/**
 * How long a plugin's driver factory may take to hand over a driver before
 * the build fails (#1083). The gateway registry puts no time limit on a
 * build, and every caller of a DataGateway shares its one connect, so a
 * driver factory that never settled would hold them all, with nothing
 * counted toward auto-disable and nothing logged, until a restart.
 *
 * A constant, not a setting. A driver may need starting before its first
 * call, such as fetching a token from its upstream, and half a minute is
 * generous for that. A server admin has nothing to tune here: a driver that
 * needs longer is one its plugin author should start in the background.
 */
export const PLUGIN_DRIVER_BUILD_TIMEOUT_MS = 30_000;

/**
 * How long a call into a plugin's driver may wait for its answer (#1355). A
 * single-answer operation must have answered and finished within it, counted
 * from when the server subscribes. A stream must send its first frame within
 * it, and {@link PLUGIN_DRIVER_CALL_IDLE_MS} bounds it from there.
 *
 * A constant, not a setting, as the build's bound is: a minute is long for
 * one answer from any upstream a DataGateway reaches, and a server admin has
 * nothing to tune here.
 */
export const PLUGIN_DRIVER_CALL_FIRST_ANSWER_MS = 60_000;

/**
 * How long a stream from a plugin's driver may go without a frame, between
 * two of them or from its last to its end, before the call fails (#1355).
 * A long stream that keeps sending is never cut off.
 */
export const PLUGIN_DRIVER_CALL_IDLE_MS = 60_000;

/**
 * The operations that answer with a stream: the gateway protocol's
 * server-streaming RPCs (#1355). Every other operation answers once.
 * `DataGatewayDriver`'s contract names them only in prose, so the proto is
 * the source, and a spec holds this list to it.
 */
export const STREAMING_DRIVER_OPERATIONS: ReadonlySet<DataGatewayDriverOperation> = new Set<DataGatewayDriverOperation>(
  ['searchGames', 'fetchGames', 'fetchExpansions', 'fetchFamilyGames', 'searchProducts', 'fetchProductsForGame'],
);

/**
 * `call`'s answer, failed with `onTimeout`'s error once it has gone
 * `waitMs` without ending. With `eachValueMs`, every value it sends starts
 * the wait again, for that long, for the next value or its end. `onTimeout`
 * is handed the wait that ran out.
 *
 * At the bound the server stops listening to the answer, which runs its
 * teardown, and anything sent after reaches no one. A plugin's code can't be
 * stopped, only no longer waited for.
 *
 * The bound's end runs in the async context the answer was subscribed in,
 * taken at subscribe and entered again when the bound runs out, rather than
 * left to the timer to carry.
 *
 * Its one timer is unref'd: a wait for a plugin is no reason to keep the
 * process from exiting, as for the build's bound.
 */
export function failingAfter<T>(
  call: () => Observable<T>,
  waitMs: number,
  onTimeout: (waitedMs: number) => Error,
  eachValueMs?: number,
): Observable<T> {
  return new Observable<T>((subscriber) => {
    const asSubscribed = AsyncLocalStorage.snapshot();
    let timer: NodeJS.Timeout | undefined;

    const failAfter = (afterMs: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => asSubscribed(() => subscriber.error(onTimeout(afterMs))), afterMs);
      timer.unref();
    };

    // Before the answer is subscribed to, so one that ends synchronously
    // leaves no timer behind.
    subscriber.add(() => clearTimeout(timer));
    failAfter(waitMs);

    // `defer`, so a throw from `call`, or an answer that is no stream, is
    // the answer's error, as `countedCall` expects. Subscribed with
    // `subscriber` itself, so the answer is stopped the moment the server
    // stops listening, even inside a value it sends while being subscribed
    // to, as `callAsPlugin` relies on.
    defer(call)
      .pipe(
        tap(() => {
          if (eachValueMs !== undefined) {
            failAfter(eachValueMs);
          }
        }),
      )
      .subscribe(subscriber);
  });
}

/**
 * `call`'s answer, failed with `onTimeout`'s error once it runs past its
 * bound (#1355). A single-answer operation has
 * {@link PLUGIN_DRIVER_CALL_FIRST_ANSWER_MS} in total. A stream has as long
 * for its first frame, then {@link PLUGIN_DRIVER_CALL_IDLE_MS} after each
 * frame for the next or for its end. `onTimeout` is handed the bound that
 * ran out.
 *
 * The bound's end runs in the async context the call was subscribed in,
 * which {@link callAsPlugin} makes the plugin's: the teardown is the
 * plugin's code and runs as the plugin, as when the server stops listening
 * ({@link failingAfter}).
 */
export function boundedCall<T>(
  operation: DataGatewayDriverOperation,
  call: () => Observable<T>,
  onTimeout: (waitedMs: number) => Error,
): Observable<T> {
  return failingAfter(
    call,
    PLUGIN_DRIVER_CALL_FIRST_ANSWER_MS,
    onTimeout,
    STREAMING_DRIVER_OPERATIONS.has(operation) ? PLUGIN_DRIVER_CALL_IDLE_MS : undefined,
  );
}

/**
 * One call of a plugin driver's operation, as the server's Observable. The
 * edge of the plugin's actor scope runs through it, and neither side's actor
 * crosses (#1083).
 *
 * The plugin's side runs as the plugin: the operation is called, and its
 * answer subscribed to, once the server subscribes, both inside the plugin's
 * actor scope, so the plugin's work from there on stays in it. So does the
 * answer's teardown when the server stops listening, which is the plugin's
 * code again: it runs as the plugin, with whoever stopped listening as its
 * trigger, and not with that actor's authority.
 *
 * The server's side runs as whoever subscribed: `next`, `error` and
 * `complete` reach the server's subscriber in the async context it
 * subscribed in, captured then and entered again for each. Delivered from
 * where the plugin emits them, they would run the server's own RxJS
 * operators, and the reads and writes those make, as the plugin.
 *
 * The plugin is another package and may answer with its own copy of RxJS's
 * Observable, with a Promise or with any other thenable, so its answer goes
 * through the server's `from()`, inside the plugin's actor scope. The
 * server's RxJS operators then only ever meet the server's Observable, and a
 * thenable's `then`, which is the plugin's code, is called as the plugin. A
 * throw from the operation, or an answer `from()` can't read, surfaces as
 * that Observable's error.
 *
 * A teardown that throws when the server stops listening never reaches the
 * server: `onTeardownThrew` is handed what it threw, as the plugin (#1355).
 */
function callAsPlugin<T>(
  asPlugin: RunAsPlugin,
  call: () => Observable<T>,
  onTeardownThrew: (thrown: unknown) => void,
): Observable<T> {
  const reason = 'plugin-data-gateway-call';

  return new Observable<T>((subscriber) => {
    // Every store at once: the actor's, and tracing's.
    const asSubscriber = AsyncLocalStorage.snapshot();

    // A plugin may emit from inside the subscribe call below, before there
    // is an `answer` to unsubscribe. An RxJS operator of the server's that
    // stops listening in such a `next` (`take(1)`) closes the server's
    // subscriber and can reach nothing of the plugin's, so this stops the
    // answer from where the plugin emitted, which is inside the plugin's
    // actor scope.
    const serverStoppedListening = new Subject<void>();

    const answer = asPlugin(reason, () =>
      from(call())
        .pipe(takeUntil(serverStoppedListening))
        .subscribe({
          next: (value) => {
            asSubscriber(() => subscriber.next(value));

            if (subscriber.closed) {
              serverStoppedListening.next();
            }
          },
          error: (err: unknown) => asSubscriber(() => subscriber.error(err)),
          complete: () => asSubscriber(() => subscriber.complete()),
        }),
    );

    // Called from whatever scope the server unsubscribes in. A throw from
    // the plugin's teardown would come out of whatever the server was doing
    // as it stopped listening: a client cancelling, or a call's bound running
    // out, where RxJS reports it as unhandled from a timer of its own and
    // Node ends the process (#1355).
    return () =>
      asPlugin(reason, () => {
        try {
          answer.unsubscribe();
        } catch (thrown) {
          onTeardownThrew(thrown);
        }
      });
  });
}

/**
 * `call`'s answer, which hands `count` one call of the operation for each
 * subscription (#67): once, when the answer completes or fails or the server
 * stops listening, whichever comes first, and never per value. The call has
 * failed only when the plugin's answer errors: a server that stops listening
 * is no failure of the plugin's.
 *
 * The call is timed from its subscription, which is when the operation
 * runs, to the plugin's answer completing or failing, before the server
 * handles that end, or else to the server stopping listening. Each frame
 * reaches the server's subscriber from inside the plugin's emit, so the
 * server's synchronous work on each frame is in the time.
 *
 * {@link callAsPlugin} subscribes to it inside the plugin's actor scope, so
 * the call is counted there however it ends: the plugin's answer completes
 * or fails from inside that scope, and the server's unsubscribe reaches it
 * as the plugin. The activity recorder counts it against that actor's
 * consent unit.
 *
 * It only watches: the answer reaches the server as the plugin gave it.
 */
function countedCall<T>(
  call: () => Observable<T>,
  count: (failed: boolean, durationMs: number) => void,
): Observable<T> {
  return defer(() => {
    const startedAt = performance.now();
    let endedAt: number | undefined;
    let failed = false;

    // `defer`, so a throw from the operation, or an answer `from()` can't
    // read, is the answer's error and counts as a failed call. `tap` runs
    // before the end goes on to the server; `finalize` runs after, and for a
    // server that stops listening inside a frame the plugin emits
    // synchronously, only once the plugin's subscribe returns. Its
    // `unsubscribe` runs as the server stops listening, so what the plugin
    // does after that frame stays out of the time.
    return defer(() => from(call())).pipe(
      tap({
        complete: () => {
          endedAt = performance.now();
        },
        error: () => {
          endedAt = performance.now();
          failed = true;
        },
        unsubscribe: () => {
          endedAt = performance.now();
        },
      }),
      finalize(() => count(failed, (endedAt ?? performance.now()) - startedAt)),
    );
  });
}

/**
 * The plugin driver source of the process that loads data-gateway plugins,
 * the coordinator (#1083). It answers the gateway registry from this
 * process's own `PluginInstanceRegistry`: a plugin is loaded when a copy of
 * the install its row names is held there, and a driver is built by calling
 * what that copy's factory returned, its driver factory.
 *
 * A driver it builds keeps the plugin's code and the server's each under
 * its own actor.
 *
 * Everything of the plugin's, it runs as the plugin actor: the driver
 * factory, each operation with its answer's subscription and teardown,
 * `dispose` and `handleInbound`. A plugin acts with the authority consented
 * to it and never with that of whoever set it running, and the gateway
 * registry reaches a driver from whatever work is under way: a user's
 * search, a config event, the interview backstop's timer, shutdown. The
 * actor in scope then is recorded as the plugin's trigger, and lends it
 * nothing. A DataGateway serves the whole server, so the plugin acts as its
 * Server-scope self.
 *
 * What the plugin returns is resolved inside its actor scope as well, and
 * only the settled value leaves it. A thenable that is no native Promise,
 * such as a client library's request object, starts its work when its
 * `then` is called. Handed back as it is, that would be whoever awaits it
 * calling the plugin's code in their own scope.
 *
 * The one limit is the reading of a property of what the plugin returned,
 * as the check that it is a driver and a promise's lookup of `then` do: it
 * happens in the scope of whoever asked, which runs none of the plugin's
 * code for an ordinary object, and would run a getter or a Proxy's trap.
 *
 * Nothing of the server's runs as the plugin. An operation's answer is
 * delivered to the server's subscriber in the context it subscribed in
 * ({@link callAsPlugin}), so the server's RxJS operators after it run as
 * whoever subscribed. What the server awaits, a build, `dispose` or
 * `handleInbound`, it resumes from in its own context as any await does.
 *
 * A build always settles: the driver factory has
 * {@link PLUGIN_DRIVER_BUILD_TIMEOUT_MS} to hand over a driver. So does each
 * call a driver serves: {@link boundedCall} fails one that runs past its
 * bound with a {@link PluginDataGatewayCallTimeoutError}, whichever
 * execution mode the plugin runs in (#1355). So do a driver's `dispose`,
 * within `DRIVER_DISPOSE_TIMEOUT_MS`, and its `handleInbound`, within
 * {@link PLUGIN_DRIVER_CALL_FIRST_ANSWER_MS}: one that runs out of time is
 * logged and resolves, so it never holds the gateway registry (#1355).
 *
 * Each call a driver serves is counted for the plugin's activity, by its
 * operation, with whether it failed and how long it took (#67).
 */
@Injectable()
export class PluginDataGatewaySource implements PluginDriverSource {
  private readonly logger = new Logger(PluginDataGatewaySource.name);

  /** Whether a throw from the activity recorder has been logged: once per process (#67). */
  private recorderThrowLogged = false;

  constructor(
    private readonly plugins: PluginInstanceRegistry,
    private readonly pluginActorScope: PluginActorScope,
    private readonly activity: PluginActivityRecorder,
  ) {}

  /**
   * Whether this process holds a running copy of this install of the plugin:
   * its `PluginInstanceRegistry` has the slug, loaded from the same plugin
   * row at the same `installedAt`. It reads memory alone, so it never
   * rejects.
   *
   * `installedAt` names the install and not the version: a reinstall
   * rewrites it, and a plugin update keeps it. Matching on it alone is
   * enough because an update never swaps a plugin's module inside a running
   * process. Activation marks the plugin restart required, and the copy in
   * memory serves until the process restarts. So one install has one copy
   * here for as long as the process runs, and the gateway registry rightly
   * keeps the driver built from it across an update. If a new copy is ever
   * loaded into a running process, as propagating a plugin's state between
   * processes could do (#332), this must match the copy that is loaded, by
   * its plugin artifact's sha256, and not the install alone.
   *
   * A copy that runs in a separate process is not loaded while it has no
   * process (#197): from a crash until the next process has loaded the
   * plugin. Every call then is refused as not loaded, which counts toward no
   * auto-disable, and the gateway registry lets go of the driver it holds,
   * whose process went with the crash. A call to a driver held from before
   * would otherwise fail as the process gone, and count toward switching off
   * a DataGateway whose plugin the server is starting again. The crashes are
   * counted where the process is supervised. A call already under way when
   * the process goes still fails, and counts, as a call to a remote
   * DataGateway that goes down does.
   */
  async isLoaded(plugin: RoutedPlugin): Promise<boolean> {
    const loaded = this.loadedCopy(plugin);

    return loaded !== undefined && !hasNoProcessNow(loaded.instance);
  }

  /**
   * A new driver from the plugin's driver factory, which is called again
   * for each build.
   *
   * It refuses, as not loaded, a plugin this process holds no copy of for
   * the install the row names: the gateway registry asked {@link isLoaded}
   * first, so the copy went in between, which is no failure of the
   * DataGateway's. It rejects with a {@link PluginDataGatewayBuildError}
   * when the plugin provides no driver: what it loaded with is no driver
   * factory, though the loader's product check normally refuses such a
   * plugin when it loads, or the driver factory returned something that
   * isn't a driver, which is disposed of first when it can be. It rejects
   * with a {@link PluginDataGatewayBuildTimeoutError} when the driver
   * factory takes longer than {@link PLUGIN_DRIVER_BUILD_TIMEOUT_MS}. The
   * registry counts each of those rejections, and the plugin's own error
   * when its driver factory fails, as a failed connect.
   *
   * It also refuses, as not loaded, a plugin whose separate process has
   * gone since {@link isLoaded} answered (#197): the driver factory then
   * fails with a `PluginProcessExitedError`. This process still holds such a
   * plugin while the server starts its process again after a crash, and a
   * build asked for meanwhile has no process to build in. That is nothing
   * the DataGateway did, so it doesn't count toward its auto-disable: the
   * crashes are counted where the process is supervised, which quarantines
   * a plugin whose process keeps crashing.
   */
  async build(gatewayId: string, plugin: RoutedPlugin): Promise<DataGatewayDriver> {
    const loaded = this.loadedCopy(plugin);

    if (!loaded) {
      throw new GatewayRoutingRefusedError(gatewayId, 'plugin_not_loaded');
    }

    const driverFactory = loaded.instance;

    if (!isDataGatewayDriverFactory(driverFactory)) {
      throw new PluginDataGatewayBuildError(plugin.slug);
    }

    const asPlugin = runAsServerPlugin(this.pluginActorScope, plugin.id);

    let driver: unknown;

    try {
      driver = await this.startDriver(plugin.slug, asPlugin, driverFactory);
    } catch (err) {
      if (err instanceof PluginProcessExitedError) {
        throw new GatewayRoutingRefusedError(gatewayId, 'plugin_not_loaded');
      }

      throw err;
    }

    if (!isDataGatewayDriver(driver)) {
      this.discard(plugin.slug, asPlugin, driver);

      throw new PluginDataGatewayBuildError(plugin.slug);
    }

    const driverOf = `The DataGateway driver of plugin '${plugin.slug}'`;
    const served: DataGatewayDriver = {
      // Each operation's call, its answer's subscription and its teardown
      // run as the plugin, and the answer reaches the server's subscriber as
      // whoever subscribed: both halves are `callAsPlugin`'s. The call is
      // counted inside the plugin's half, so the plugin actor is in scope
      // when it is recorded (#67). It is bounded inside the count, so a call
      // past its bound is counted as failed, with the time it was given
      // (#1355).
      ...aroundDriverCalls(driver, <T>(operation: DataGatewayDriverOperation, call: () => Observable<T>) =>
        callAsPlugin(
          asPlugin,
          () =>
            countedCall(
              () =>
                boundedCall(
                  operation,
                  call,
                  (waitedMs) => new PluginDataGatewayCallTimeoutError(plugin.slug, operation, waitedMs),
                ),
              (failed, durationMs) => this.recordCall(plugin, operation, failed, durationMs),
            ),
          (thrown) =>
            this.logger.warn(
              `Plugin '${plugin.slug}' threw from its ${operation} call's teardown, as the server stopped listening: ${describeThrown(thrown)}`,
            ),
        ),
      ),

      // `aroundDriverCalls` passes `dispose` and `handleInbound` through as
      // they are, and the gateway registry disposes a driver from whatever
      // work drops it. Each runs as the plugin and under a bound of its own
      // (see `withinBound`). The dispose's bound is the registry's own wait
      // for its drivers at shutdown, and no longer: the plugins are disposed
      // once that wait ends, and a driver dispose given longer could still
      // be running under its plugin's (#1686).
      dispose: () =>
        this.withinBound(
          () => asPlugin('plugin-data-gateway-dispose', async () => driver.dispose()),
          DRIVER_DISPOSE_TIMEOUT_MS,
          timedOutWarning(driverOf, 'its dispose hook', DRIVER_DISPOSE_TIMEOUT_MS),
        ),
    };

    const handleInbound = driver.handleInbound?.bind(driver);

    if (handleInbound) {
      served.handleInbound = (event) =>
        this.withinBound(
          () => asPlugin('plugin-data-gateway-inbound', async () => handleInbound(event)),
          PLUGIN_DRIVER_CALL_FIRST_ANSWER_MS,
          timedOutWarning(driverOf, 'handling an inbound event', PLUGIN_DRIVER_CALL_FIRST_ANSWER_MS),
        );
    }

    return served;
  }

  /**
   * What the plugin's driver factory hands over, called as the plugin. It
   * rejects with a {@link PluginDataGatewayBuildTimeoutError} when the driver
   * factory hasn't settled within {@link PLUGIN_DRIVER_BUILD_TIMEOUT_MS}, so
   * a build always settles.
   *
   * The driver factory can't be stopped, only no longer waited for. A driver
   * it hands over after that is disposed of, and never returned: the gateway
   * registry was told the build failed, and holds nothing to dispose it by.
   * A failure after that is logged, since nothing else would hear of it.
   */
  private async startDriver(
    slug: string,
    asPlugin: RunAsPlugin,
    driverFactory: DataGatewayDriverFactory,
  ): Promise<unknown> {
    // An async function, so that what the driver factory returns is resolved
    // inside the plugin's actor scope. Returned as it is, a thenable would
    // have its `then` called, and the work that starts, in the scope of
    // whoever awaits it.
    const starting = asPlugin('plugin-data-gateway-build', async (): Promise<unknown> => driverFactory());

    const outOfTime = Symbol('out of time');
    let timer: NodeJS.Timeout | undefined;
    const waitedLongEnough = new Promise<typeof outOfTime>((resolve) => {
      timer = setTimeout(() => resolve(outOfTime), PLUGIN_DRIVER_BUILD_TIMEOUT_MS);

      // A wait for a plugin is no reason to keep the process from exiting.
      timer.unref();
    });

    try {
      const started = await Promise.race([starting, waitedLongEnough]);

      if (started !== outOfTime) {
        return started;
      }
    } finally {
      clearTimeout(timer);
    }

    // The failure is rendered as the plugin: reading what it threw can run
    // its code (a `message` getter, a Proxy).
    void starting.then(
      (late) => this.discard(slug, asPlugin, late),
      (err: unknown) =>
        asPlugin('plugin-data-gateway-build', () =>
          this.logger.warn(
            `Plugin '${slug}' failed to start its DataGateway driver, after the server had stopped waiting for it: ${describeThrown(err)}`,
          ),
        ),
    );

    throw new PluginDataGatewayBuildTimeoutError(slug, PLUGIN_DRIVER_BUILD_TIMEOUT_MS);
  }

  /**
   * Waits for `work`, a driver's `dispose` or `handleInbound` run as the
   * plugin, for at most `boundMs` (#1355). One that runs out of time is
   * logged at warn with `timedOut` and resolves: the gateway registry
   * awaits a dispose at shutdown, and the plugin's code can't be stopped,
   * only no longer waited for. A throw is the plugin's own answer, and
   * rejects with what it threw, as it did before the bound. `work` is an
   * async function, so that what the plugin returns is resolved inside its
   * actor scope (see `startDriver`).
   */
  private async withinBound(work: () => Promise<unknown>, boundMs: number, timedOut: string): Promise<void> {
    const wait = await settleWithin(work, boundMs);

    if (wait.ended === 'threw') {
      throw wait.thrown;
    }

    if (wait.ended === 'timed-out') {
      this.logger.warn(timedOut);
    }
  }

  /**
   * Disposes, as the plugin and best effort, of something the plugin's
   * driver factory handed over that the server won't use: a product that
   * isn't a driver, or a driver that came too late. Whatever has a `dispose`
   * may hold handles and timers, and each failed build would leave one more
   * behind.
   *
   * It doesn't wait for the dispose, since a build must settle whatever the
   * plugin's `dispose` does, and nothing waits on it, so it needs no bound.
   * A dispose that fails is logged, and nothing is thrown from here.
   */
  private discard(slug: string, asPlugin: RunAsPlugin, product: unknown): void {
    // `dispose` is read inside the async function as well, so that one that
    // can't even be read ends as the logged failure too. The failure is
    // rendered there too, as the plugin: reading what it threw can run its
    // code (a `message` getter, a Proxy).
    void asPlugin('plugin-data-gateway-dispose', async () => {
      try {
        const disposable = (typeof product === 'object' && product !== null) || typeof product === 'function';
        const dispose: unknown = disposable ? Reflect.get(product, 'dispose') : undefined;

        if (typeof dispose === 'function') {
          await Reflect.apply(dispose, product, []);
        }
      } catch (err) {
        this.logger.warn(
          `Failed to dispose of what plugin '${slug}' handed over, which the server did not use: ${describeThrown(err)}`,
        );
      }
    });
  }

  /**
   * Hands the activity recorder one call of the plugin driver's `operation`
   * (#67). The recorder never throws, and this makes sure of it: it runs in
   * the answer's `finalize`, where a throw would come out of the plugin's
   * `complete` or the server's `unsubscribe` and break the call it counts.
   *
   * `record` catches everything it does, its own logging included, so a
   * throw that reaches here is the recorder breaking that promise: a
   * regression. It is logged the first time, with its stack, and not again,
   * so a hot path doesn't flood the log. The calls it fails on go uncounted.
   */
  private recordCall(
    plugin: RoutedPlugin,
    operation: DataGatewayDriverOperation,
    failed: boolean,
    durationMs: number,
  ): void {
    try {
      this.activity.record({
        pluginId: plugin.id,
        installedAt: plugin.installedAt,
        slug: plugin.slug,
        counter: PluginActivityCounter.DriverCall,
        label: operation,
        failed,
        durationMs,
      });
    } catch (err) {
      if (this.recorderThrowLogged) {
        return;
      }

      this.recorderThrowLogged = true;

      logFailure(
        this.logger,
        'The plugin activity recorder threw, which it never should, so DataGateway calls go uncounted while it does',
        err,
      );
    }
  }

  /** The copy of the plugin this process loaded, when it is a copy of the install the row names. */
  private loadedCopy(plugin: RoutedPlugin): LoadedPlugin | undefined {
    const loaded = this.plugins.get(plugin.slug);

    if (loaded?.pluginId !== plugin.id || loaded.installedAt.getTime() !== plugin.installedAt.getTime()) {
      return undefined;
    }

    return loaded;
  }
}
