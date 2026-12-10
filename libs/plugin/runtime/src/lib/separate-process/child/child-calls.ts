import type { PluginActorView } from '@boardgamesempire/plugin-contract';
import type { AsyncLocalStorage } from 'node:async_hooks';
import { pluginDisposeOf } from '../../loader/plugin-dispose-of';
import { disposeHookWarning, settleWithin } from '../../loader/within-bound';
import type { DriverHandle } from '../protocol';
import { toWireError } from '../wire-errors';
import type { CallScope, SendFrame } from './child-context';
import { describeThrown, truncateLogMessage } from './child-context';
import type { CallFrame } from './server-frames';

/**
 * Names every object answers to. A driver is never called by one, even one
 * it defines itself: `constructor` or `__proto__` would hand the server
 * something that isn't an operation (#197).
 */
const OBJECT_PROTOTYPE_NAMES: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(Object.prototype));

/**
 * How long each step of disposing everything gets: every driver together,
 * then the product. A hook that throws or never settles within it is logged
 * and left behind, as the in-process `disposePlugin` leaves it (#1686). Both
 * steps and the last frame's flush stay inside the server's wait for the
 * process to exit, `PLUGIN_DISPOSE_TIMEOUT_MS`, so the server never has to
 * kill a process that was still letting go (#197). A driver a factory hands
 * back while the steps run lets go beside them under the same bound; only
 * one that hangs past the product's step can outlast that wait.
 */
export const DISPOSE_STEP_BOUND_MS = 4_000;

export interface ChildCallsInput {
  /** What the plugin's factory returned. */
  readonly product: unknown;

  readonly scope: AsyncLocalStorage<CallScope>;
  readonly send: SendFrame;
}

/** How a call's answer is turned into what crosses, and what becomes of one the server stopped waiting for. */
interface Answering {
  /** Applied to each value before it crosses. */
  readonly map: (value: unknown) => unknown;

  /** Given a value that settled after the server unsubscribed, which nothing will ever claim. */
  readonly unclaimed?: (value: unknown) => void;
}

const AS_IS: Answering = { map: (value) => value };

/** A call still answering, and how to stop it. */
interface RunningCall {
  readonly actor: PluginActorView | null;
  readonly stop: () => void;
}

/**
 * The server's calls to what a plugin's separate process holds (#197): its
 * product, and each driver the product hands out. The child knows no
 * category. The server's side of each category sends only the operations its
 * contract has (a DataGateway's are the driver contract's and `dispose`), and
 * the child calls a driver only by a name the driver carries as a function.
 *
 * Each call runs with the call it serves in scope, by the server's id and its
 * actor, so whatever the plugin asks for while serving it is asked for that
 * call. An answer comes back the way it was given: an Observable's frames
 * as they come, a promise's value once it settles, a plain value at once. A
 * call still answering stops when the server unsubscribes.
 */
export class ChildCalls {
  private disposing = false;

  /** Each driver the product handed out, by the id the server knows it by. */
  private readonly drivers = new Map<number, object>();

  /**
   * The dispose hooks running for drivers nobody will address: built for a
   * call the server stopped waiting for, built once shutting down began, or
   * built with names the server can't be told. Disposing everything waits
   * for them too (#197).
   */
  private readonly letGoing = new Set<Promise<void>>();

  private nextDriverId = 1;

  /** The product's dispose hook as it ran, once, for whichever asked first (#1686). */
  private productDisposal: Promise<unknown> | null = null;

  /** Each call that hasn't settled, by its id. */
  private readonly running = new Map<number, RunningCall>();

  constructor(private readonly input: ChildCallsInput) {}

  call(frame: CallFrame): void {
    this.input.scope.run({ callId: frame.id, actor: frame.actor }, () => this.dispatch(frame));
  }

  /**
   * Stops a call the server stopped listening to, with that call in scope:
   * the teardown is the plugin's code, and one that throws is logged rather
   * than ending the process (#197).
   */
  unsubscribe(id: number): void {
    const running = this.running.get(id);
    if (running === undefined) {
      return;
    }

    this.running.delete(id);
    this.input.scope.run({ callId: id, actor: running.actor }, running.stop);
  }

  /**
   * Disposes every driver still held, together, then the product, each
   * under {@link DISPOSE_STEP_BOUND_MS}, so one that throws or hangs keeps
   * none of the others from letting go (#1686). Then it waits for each
   * driver still letting go that nobody addresses, a factory's late answer
   * among them. A failure or a hook that runs out of time is logged to the
   * server; this never rejects. A call after this is refused. The caller
   * sets the scope.
   */
  async disposeAll(): Promise<void> {
    this.disposing = true;
    const drivers = [...this.drivers];
    this.drivers.clear();

    await Promise.allSettled(
      drivers.map(([driverId, driver]) => this.disposeWithin(() => pluginDisposeOf(driver)?.(), `driver ${driverId}`)),
    );
    await this.disposeWithin(() => this.disposeProduct(), 'product');

    // Each is bounded, and no call starts now, so the set empties.
    while (this.letGoing.size > 0) {
      await Promise.allSettled([...this.letGoing]);
    }
  }

  private dispatch(frame: CallFrame): void {
    const { id, target, op } = frame;

    if (this.disposing) {
      this.fail(id, new Error("The plugin's process is shutting down"));
      return;
    }

    if (target.kind === 'product') {
      this.callProduct(frame);
      return;
    }

    const driver = this.drivers.get(target.driverId);
    if (driver === undefined) {
      this.fail(id, new Error(`The plugin's process holds no driver ${target.driverId}`));
      return;
    }

    if (op === 'dispose') {
      // Dropped first, so shutting down later doesn't dispose it again.
      this.drivers.delete(target.driverId);
      this.answer(frame, () => pluginDisposeOf(driver)?.());
      return;
    }

    if (OBJECT_PROTOTYPE_NAMES.has(op)) {
      this.fail(id, new TypeError(`'${op}' is not an operation a driver serves`));
      return;
    }

    this.answer(frame, () => {
      const operation: unknown = Reflect.get(driver, op);
      if (typeof operation !== 'function') {
        throw new TypeError(`The driver has no operation '${op}'`);
      }

      return Reflect.apply(operation, driver, frame.args);
    });
  }

  /**
   * A function product is invoked, and the object it returns becomes a
   * driver the server addresses by the id it is answered with. `dispose`
   * runs the product's hook (#1686). The product serves nothing else.
   */
  private callProduct(frame: CallFrame): void {
    const { product } = this.input;

    if (frame.op === 'invoke' && typeof product === 'function') {
      this.answer(frame, () => Reflect.apply(product, undefined, frame.args), {
        map: (value) => this.asDriver(value),
        // A driver built for a call the server stopped waiting for is never
        // addressed, so it lets go at once rather than hold what it opened.
        unclaimed: (value) => this.letGo(value, 'unclaimed driver'),
      });
      return;
    }

    if (frame.op === 'dispose') {
      this.answer(frame, () => this.disposeProduct());
      return;
    }

    this.fail(frame.id, new TypeError(`The plugin's product doesn't serve '${frame.op}'`));
  }

  /**
   * Registers an invoked product's answer as a driver when it is an object
   * or a function, which in-process can be a driver too, and answers its
   * handle; anything else crosses as it is (#197).
   *
   * A driver that can't be registered still lets go of what it opened: one
   * whose names can't be read, and one built once shutting down began,
   * after the list of drivers to dispose was taken. Either way the call
   * fails.
   */
  private asDriver(value: unknown): unknown {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
      return value;
    }

    if (this.disposing) {
      this.letGo(value, 'driver built while its process was shutting down');
      throw new Error("The plugin's process is shutting down");
    }

    let operations: string[];
    try {
      operations = operationsOf(value);
    } catch (err) {
      this.letGo(value, 'driver whose operations could not be read');
      throw err;
    }

    const driverId = this.nextDriverId;
    this.nextDriverId += 1;
    this.drivers.set(driverId, value);

    const handle: DriverHandle = { driverId, operations };

    return handle;
  }

  /** Runs `work` and answers the call with what it gives, as `answering` says. */
  private answer(frame: CallFrame, work: () => unknown, answering: Answering = AS_IS): void {
    const { id, actor } = frame;
    const { map } = answering;

    let answer: unknown;
    let subscribe: Method | undefined;
    let then: Method | undefined;
    try {
      answer = work();
      subscribe = methodOf(answer, 'subscribe');
      then = subscribe === undefined ? methodOf(answer, 'then') : undefined;
    } catch (err) {
      this.fail(id, err);
      return;
    }

    if (subscribe !== undefined) {
      this.stream(id, actor, subscribe, map);
    } else if (then !== undefined) {
      // Adopted as a promise adopts a thenable, reading `then` only once.
      const adopt = then;
      this.await(id, actor, new Promise((resolve, reject) => adopt(resolve, reject)), answering);
    } else {
      this.complete(id, map, answer);
    }
  }

  /**
   * Subscribes to an Observable's answer. An answer that ends inside
   * `subscribe` leaves nothing behind to stop; one that is still running is
   * kept until it ends or the server unsubscribes.
   */
  private stream(id: number, actor: PluginActorView | null, subscribe: Method, map: (value: unknown) => unknown): void {
    let settled = false;
    let stopRequested = false;
    let subscription: unknown;

    // A source can answer from wherever it runs, a shared emitter's scope
    // among them. Each answer is handled as this call's, so what the
    // plugin's code does while it crosses is asked for this call (#197).
    const asThisCall = <T>(work: () => T): T => this.input.scope.run({ callId: id, actor }, work);

    // The teardown is the plugin's code. One that throws is logged, as the
    // in-process source logs it: thrown on, it would end the process, and
    // every other call with it (#197).
    const stopSource = (): void => {
      try {
        methodOf(subscription, 'unsubscribe')?.();
      } catch (err) {
        this.warn(`The plugin's teardown of call ${id} failed: ${describeThrown(err)}`);
      }
    };

    /** Ends the call once; false when it had already ended. */
    const settle = (): boolean => {
      if (settled) {
        return false;
      }

      settled = true;
      this.running.delete(id);

      return true;
    };

    try {
      subscription = subscribe({
        next: (value: unknown): void =>
          asThisCall(() => {
            if (settled) {
              return;
            }

            try {
              this.input.send({ t: 'next', id, value: map(value) });
            } catch (err) {
              // A value the channel can't carry ends the call, and the source with it.
              settle();
              this.fail(id, err);
              stopRequested = true;
              stopSource();
            }
          }),
        error: (err: unknown): void =>
          asThisCall(() => {
            if (settle()) {
              this.fail(id, err);
            }
          }),
        complete: (): void =>
          asThisCall(() => {
            if (settle()) {
              this.input.send({ t: 'complete', id });
            }
          }),
      });
    } catch (err) {
      if (settle()) {
        this.fail(id, err);
      }

      return;
    }

    if (settled) {
      // A source stopped while still inside subscribe had no subscription to stop then.
      if (stopRequested) {
        stopSource();
      }

      return;
    }

    this.running.set(id, {
      actor,
      stop: (): void => {
        if (settle()) {
          stopSource();
        }
      },
    });
  }

  /**
   * Answers with what a promise settles to, unless the server stopped
   * listening first; a value nobody will claim then goes to `unclaimed`.
   */
  private await(id: number, actor: PluginActorView | null, answer: Promise<unknown>, answering: Answering): void {
    let stopped = false;
    this.running.set(id, {
      actor,
      stop: (): void => {
        stopped = true;
      },
    });

    answer.then(
      (value) => {
        if (stopped) {
          answering.unclaimed?.(value);
          return;
        }

        this.running.delete(id);
        this.complete(id, answering.map, value);
      },
      (err: unknown) => {
        if (!stopped) {
          this.running.delete(id);
          this.fail(id, err);
        }
      },
    );
  }

  /** Answers one value and ends the call; a value that can't be mapped or carried answers error instead. */
  private complete(id: number, map: (value: unknown) => unknown, value: unknown): void {
    try {
      this.input.send({ t: 'next', id, value: map(value) });
    } catch (err) {
      this.fail(id, err);
      return;
    }

    this.input.send({ t: 'complete', id });
  }

  private fail(id: number, err: unknown): void {
    this.input.send({ t: 'error', id, error: toWireError(err) });
  }

  /** Disposes a driver nobody will address, under the bound, and keeps the run for disposing everything to wait on. */
  private letGo(driver: unknown, what: string): void {
    const letting = this.disposeWithin(() => pluginDisposeOf(driver)?.(), what);
    this.letGoing.add(letting);
    void letting.then(() => this.letGoing.delete(letting));
  }

  /** Runs the product's dispose hook the first time it's asked for, and answers every ask with that run (#1686). */
  private disposeProduct(): Promise<unknown> {
    // The executor catches a hook, or a `dispose` getter, that throws at once.
    this.productDisposal ??= new Promise((resolve) => resolve(pluginDisposeOf(this.input.product)?.()));

    return this.productDisposal;
  }

  /**
   * Runs a dispose `hook` under {@link DISPOSE_STEP_BOUND_MS}, as the
   * in-process `disposePlugin` does, with the same words: one that throws,
   * or doesn't settle in time, is logged at warn and left behind. Never
   * rejects.
   */
  private async disposeWithin(hook: () => unknown, what: string): Promise<void> {
    // The bound keeps the process alive: it is what lets the process say
    // `disposed` when a hook hangs.
    const wait = await settleWithin(hook, DISPOSE_STEP_BOUND_MS, { keepsProcessAlive: true });
    const warning = disposeHookWarning(`The plugin's ${what}`, wait, DISPOSE_STEP_BOUND_MS, describeThrown);

    if (warning !== null) {
      this.warn(warning);
    }
  }

  private warn(message: string): void {
    try {
      this.input.send({ t: 'log', level: 'warn', message: truncateLogMessage(message) });
    } catch {
      // A closed channel leaves no server to tell.
    }
  }
}

/** A method read off a plugin's object, bound to it. */
type Method = (...args: unknown[]) => unknown;

/**
 * The names `driver` answers with a function, its own and those it
 * inherits, minus those every object has: what the server checks the
 * driver's shape by (#197). Reading a name can run the plugin's code (a
 * getter, a Proxy's trap), so a name whose read throws is left out, as one
 * that is no operation.
 */
function operationsOf(driver: object): string[] {
  const operations = new Set<string>();

  // A function driver stops at Function.prototype too: `call` and `bind` are no operations of its own.
  for (
    let level: object | null = driver;
    level !== null && level !== Object.prototype && level !== Function.prototype;
    level = Reflect.getPrototypeOf(level)
  ) {
    for (const name of Object.getOwnPropertyNames(level)) {
      if (!OBJECT_PROTOTYPE_NAMES.has(name) && answersWithFunction(driver, name)) {
        operations.add(name);
      }
    }
  }

  return [...operations];
}

/** Whether `driver[name]` is a function; false when reading it throws. */
function answersWithFunction(driver: object, name: string): boolean {
  try {
    return typeof Reflect.get(driver, name) === 'function';
  } catch {
    return false;
  }
}

/**
 * `value[name]`, bound to `value`, when `value` carries a function by that
 * name. Reading it can run the plugin's code (a getter, a Proxy's trap), so
 * it can throw; the caller reads it inside the call's scope.
 */
function methodOf(value: unknown, name: string): Method | undefined {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return undefined;
  }

  const method: unknown = Reflect.get(value, name);

  return typeof method === 'function' ? (...args: unknown[]): unknown => Reflect.apply(method, value, args) : undefined;
}
