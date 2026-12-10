import type { PluginActorView } from '@boardgamesempire/plugin-contract';
import { PLUGIN_DISPOSE_TIMEOUT_MS } from '@boardgamesempire/plugin-contract';
import { AsyncLocalStorage } from 'node:async_hooks';
import { deserialize, serialize } from 'node:v8';
import type { CallTarget, ChildMessage } from '../protocol';
import { EXIT_FLUSH_FALLBACK_MS } from './child-bootstrap';
import { ChildCalls, DISPOSE_STEP_BOUND_MS } from './child-calls';
import type { CallScope } from './child-context';
import type { CallFrame } from './server-frames';

const ALICE: PluginActorView = {
  kind: 'plugin',
  pluginId: 'plg_1',
  trigger: { kind: 'user', userId: 'usr_alice' },
  unit: { scopeType: 'User', userId: 'usr_alice' },
};

const LOAD_ACTOR: PluginActorView = {
  kind: 'plugin',
  pluginId: 'plg_1',
  trigger: { kind: 'system', reason: 'plugin-separate-process' },
  unit: { scopeType: 'Server' },
};

const PRODUCT: CallTarget = { kind: 'product' };
const DRIVER: CallTarget = { kind: 'driver', driverId: 1 };

/** An Observable as far as the child can tell: something with `subscribe`. */
interface Observer {
  complete(): void;
  error(err: unknown): void;
  next(value: unknown): void;
}

function callFrame(id: number, target: CallTarget, op: string, args: unknown[] = [], actor = ALICE): CallFrame {
  return { t: 'call', id, target, op, args, actor };
}

function callsWith(product: unknown): {
  calls: ChildCalls;
  frames: ChildMessage[];
  framesOf: (id: number) => ChildMessage[];
  scope: AsyncLocalStorage<CallScope>;
} {
  const frames: ChildMessage[] = [];
  const scope = new AsyncLocalStorage<CallScope>();
  const calls = new ChildCalls({
    product,
    scope,
    // As the 'advanced' channel does: a structured clone, which throws on
    // what it can't carry.
    send: (frame) => {
      frames.push(deserialize(serialize(frame)) as ChildMessage);
    },
  });
  const framesOf = (id: number): ChildMessage[] => frames.filter((frame) => 'id' in frame && frame.id === id);

  return { calls, frames, framesOf, scope };
}

/** A function product whose `invoke` hands out `driver`, already invoked as call 1, so the driver is id 1. */
function withDriver(driver: object): ReturnType<typeof callsWith> {
  const harness = callsWith(() => driver);
  harness.calls.call(callFrame(1, PRODUCT, 'invoke'));
  harness.frames.length = 0;

  return harness;
}

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('ChildCalls (#197)', () => {
  describe('the product', () => {
    it("registers a function product's invoke result as a driver when it is a non-null object, and answers its id", () => {
      const { calls, framesOf } = callsWith(() => ({ searchGames: () => [] }));

      calls.call(callFrame(1, PRODUCT, 'invoke'));
      calls.call(callFrame(2, PRODUCT, 'invoke'));

      expect(framesOf(1)).toEqual([
        { t: 'next', id: 1, value: { driverId: 1, operations: ['searchGames'] } },
        { t: 'complete', id: 1 },
      ]);
      expect(framesOf(2)).toEqual([
        { t: 'next', id: 2, value: { driverId: 2, operations: ['searchGames'] } },
        { t: 'complete', id: 2 },
      ]);
    });

    it('registers the driver an async factory resolves with', async () => {
      const { calls, framesOf } = callsWith(async () => ({ searchGames: () => [] }));

      calls.call(callFrame(1, PRODUCT, 'invoke'));
      await settled();

      expect(framesOf(1)).toEqual([
        { t: 'next', id: 1, value: { driverId: 1, operations: ['searchGames'] } },
        { t: 'complete', id: 1 },
      ]);
    });

    // The server checks a driver's shape from these names, as it checks a
    // driver in-process, so both execution modes refuse the same drivers.
    it('answers the names the driver answers with a function, its own and inherited, minus those every object has (#197)', () => {
      class PingingDriver {
        ping(): string {
          return 'pong';
        }
      }

      class SearchingDriver extends PingingDriver {
        readonly label = 'not an operation';

        searchGames(): unknown[] {
          return [];
        }

        override toString(): string {
          return 'a name every object has';
        }
      }

      const { calls, framesOf } = callsWith(() => new SearchingDriver());

      calls.call(callFrame(1, PRODUCT, 'invoke'));

      expect(framesOf(1)).toEqual([
        { t: 'next', id: 1, value: { driverId: 1, operations: ['searchGames', 'ping'] } },
        { t: 'complete', id: 1 },
      ]);
    });

    it("counts a getter's function as an operation, and leaves out a name whose read throws (#197)", () => {
      const { calls, framesOf } = callsWith(() => ({
        get fetchGame(): () => unknown {
          return () => ({});
        },
        get listLanguages(): () => unknown {
          throw new Error('its upstream is not set up');
        },
      }));

      calls.call(callFrame(1, PRODUCT, 'invoke'));

      expect(framesOf(1)).toEqual([
        { t: 'next', id: 1, value: { driverId: 1, operations: ['fetchGame'] } },
        { t: 'complete', id: 1 },
      ]);
    });

    // In-process a function carrying every operation is a driver too. It
    // can't cross the channel, so it is held here like an object (#197).
    it('registers a function the factory returns as a driver, leaving out the names every function has (#197)', () => {
      const driver = Object.assign(() => 'not called', { searchGames: () => [] });
      const { calls, framesOf } = callsWith(() => driver);

      calls.call(callFrame(1, PRODUCT, 'invoke'));
      calls.call(callFrame(2, DRIVER, 'searchGames', [{}]));

      expect(framesOf(1)).toEqual([
        { t: 'next', id: 1, value: { driverId: 1, operations: ['searchGames'] } },
        { t: 'complete', id: 1 },
      ]);
      expect(framesOf(2)).toEqual([
        { t: 'next', id: 2, value: [] },
        { t: 'complete', id: 2 },
      ]);
    });

    it('answers no operations for an object that has none, which is still held as a driver (#197)', () => {
      const { calls, framesOf } = callsWith(() => ({ label: 'not a driver' }));

      calls.call(callFrame(1, PRODUCT, 'invoke'));

      expect(framesOf(1)).toEqual([
        { t: 'next', id: 1, value: { driverId: 1, operations: [] } },
        { t: 'complete', id: 1 },
      ]);
    });

    it("holds no driver when reading the driver's names throws, and the invoke fails (#197)", () => {
      const unreadable = new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('its names cannot be listed');
          },
        },
      );
      const { calls, framesOf } = callsWith(() => unreadable);

      calls.call(callFrame(1, PRODUCT, 'invoke'));
      calls.call(callFrame(2, DRIVER, 'searchGames', [{}]));

      expect(framesOf(1)).toEqual([
        { t: 'error', id: 1, error: expect.objectContaining({ message: 'its names cannot be listed' }) },
      ]);
      expect(framesOf(2)).toEqual([
        { t: 'error', id: 2, error: expect.objectContaining({ message: "The plugin's process holds no driver 1" }) },
      ]);
    });

    // The server is never told of it, so nothing else would ever dispose it (#197).
    it("disposes a driver whose names can't be read, as the call it was built for, and disposing everything waits for it (#197)", async () => {
      let disposedAs: CallScope | undefined;
      let releaseDispose: () => void = () => undefined;
      const harness = callsWith(
        () =>
          new Proxy(
            {
              dispose: () => {
                disposedAs = harness.scope.getStore();

                return new Promise<void>((resolve) => {
                  releaseDispose = resolve;
                });
              },
            },
            {
              ownKeys: () => {
                throw new Error('its names cannot be listed');
              },
            },
          ),
      );

      harness.calls.call(callFrame(1, PRODUCT, 'invoke'));
      let finished = false;
      const disposing = harness.calls.disposeAll().then(() => {
        finished = true;
      });
      await settled();

      expect(disposedAs).toEqual({ callId: 1, actor: ALICE });
      expect(finished).toBe(false);

      releaseDispose();
      await disposing;
    });

    it('invokes the product with the call it serves in scope', () => {
      let seen: CallScope | undefined;
      const harness = callsWith(() => {
        seen = harness.scope.getStore();

        return {};
      });

      harness.calls.call(callFrame(6, PRODUCT, 'invoke', [], ALICE));

      expect(seen).toEqual({ callId: 6, actor: ALICE });
    });

    it('refuses invoke on an object product, and any other operation on the product', () => {
      const { calls, framesOf } = callsWith({ searchGames: () => [] });

      calls.call(callFrame(1, PRODUCT, 'invoke'));
      calls.call(callFrame(2, PRODUCT, 'searchGames'));

      expect(framesOf(1)).toEqual([{ t: 'error', id: 1, error: expect.objectContaining({ name: 'TypeError' }) }]);
      expect(framesOf(2)).toEqual([{ t: 'error', id: 2, error: expect.objectContaining({ name: 'TypeError' }) }]);
    });

    it("runs the product's dispose hook for a dispose call (#1686)", async () => {
      const dispose = jest.fn(async () => undefined);
      const { calls, framesOf } = callsWith(Object.assign(() => ({}), { dispose }));

      calls.call(callFrame(1, PRODUCT, 'dispose'));
      await settled();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(framesOf(1)).toEqual([
        { t: 'next', id: 1, value: undefined },
        { t: 'complete', id: 1 },
      ]);
    });

    it("runs the product's dispose hook once, however often it is asked for (#1686)", async () => {
      const dispose = jest.fn(async () => undefined);
      const { calls, framesOf } = callsWith(Object.assign(() => ({}), { dispose }));

      calls.call(callFrame(1, PRODUCT, 'dispose'));
      calls.call(callFrame(2, PRODUCT, 'dispose'));
      await settled();
      await calls.disposeAll();

      expect(dispose).toHaveBeenCalledTimes(1);
      expect(framesOf(2)).toEqual([
        { t: 'next', id: 2, value: undefined },
        { t: 'complete', id: 2 },
      ]);
    });

    it('disposes the driver an invoke resolves with after the call was unsubscribed, as that call (#197, #1686)', async () => {
      let disposedAs: CallScope | undefined;
      let resolveDriver: (driver: object) => void = () => undefined;
      const harness = callsWith(
        () =>
          new Promise<object>((resolve) => {
            resolveDriver = resolve;
          }),
      );

      harness.calls.call(callFrame(1, PRODUCT, 'invoke'));
      harness.calls.unsubscribe(1);
      resolveDriver({
        dispose: () => {
          disposedAs = harness.scope.getStore();
        },
      });
      await settled();

      expect(disposedAs).toEqual({ callId: 1, actor: ALICE });
      expect(harness.framesOf(1)).toEqual([]);
    });
  });

  describe('a driver', () => {
    it('a driver call that throws synchronously answers error', () => {
      const { calls, framesOf } = withDriver({
        searchGames: () => {
          throw new Error('upstream refused');
        },
      });

      calls.call(callFrame(2, DRIVER, 'searchGames', [{ query: 'catan' }]));

      expect(framesOf(2)).toEqual([{ t: 'error', id: 2, error: { name: 'Error', message: 'upstream refused' } }]);
    });

    it('a plain return value answers next and complete', () => {
      const { calls, framesOf } = withDriver({ describe: () => ({ name: 'probe' }) });

      calls.call(callFrame(2, DRIVER, 'describe', [{}]));

      expect(framesOf(2)).toEqual([
        { t: 'next', id: 2, value: { name: 'probe' } },
        { t: 'complete', id: 2 },
      ]);
    });

    it('calls the operation with the arguments the server sent', () => {
      const fetchGame = jest.fn(() => ({ game: null }));
      const { calls } = withDriver({ fetchGame });

      calls.call(callFrame(2, DRIVER, 'fetchGame', [{ externalId: '13' }]));

      expect(fetchGame).toHaveBeenCalledWith({ externalId: '13' });
    });

    it('a promise answer sends next and complete, or error', async () => {
      const { calls, framesOf } = withDriver({
        fetchGame: async () => ({ game: { name: 'Catan' } }),
        fetchExpansions: async () => {
          throw new Error('nope');
        },
      });

      calls.call(callFrame(2, DRIVER, 'fetchGame', [{}]));
      calls.call(callFrame(3, DRIVER, 'fetchExpansions', [{}]));
      await settled();

      expect(framesOf(2)).toEqual([
        { t: 'next', id: 2, value: { game: { name: 'Catan' } } },
        { t: 'complete', id: 2 },
      ]);
      expect(framesOf(3)).toEqual([{ t: 'error', id: 3, error: { name: 'Error', message: 'nope' } }]);
    });

    it('an Observable that completes inside subscribe leaves no subscription behind', () => {
      const unsubscribe = jest.fn();
      const { calls, framesOf } = withDriver({
        searchGames: () => ({
          subscribe: (observer: Observer) => {
            observer.next({ result: 1 });
            observer.complete();

            return { unsubscribe };
          },
        }),
      });

      calls.call(callFrame(2, DRIVER, 'searchGames', [{}]));
      calls.unsubscribe(2);

      expect(framesOf(2)).toEqual([
        { t: 'next', id: 2, value: { result: 1 } },
        { t: 'complete', id: 2 },
      ]);
      expect(unsubscribe).not.toHaveBeenCalled();
    });

    it('streams next/complete and stops on unsubscribe', () => {
      const observers: Observer[] = [];
      const teardownScopes: (CallScope | undefined)[] = [];
      const harness = withDriver({
        searchGames: () => ({
          subscribe: (observer: Observer) => {
            observers.push(observer);

            return { unsubscribe: () => teardownScopes.push(harness.scope.getStore()) };
          },
        }),
      });
      const { calls, framesOf } = harness;

      calls.call(callFrame(2, DRIVER, 'searchGames', [{}], ALICE));
      calls.call(callFrame(3, DRIVER, 'searchGames', [{}]));
      observers[0]?.next('a');
      observers[0]?.next('b');
      observers[1]?.next('c');
      observers[1]?.complete();
      calls.unsubscribe(2);
      // A source that ignores the stop sends nothing more for the call.
      observers[0]?.next('late');

      expect(framesOf(2)).toEqual([
        { t: 'next', id: 2, value: 'a' },
        { t: 'next', id: 2, value: 'b' },
      ]);
      expect(framesOf(3)).toEqual([
        { t: 'next', id: 3, value: 'c' },
        { t: 'complete', id: 3 },
      ]);
      expect(teardownScopes).toEqual([{ callId: 2, actor: ALICE }]);
    });

    // In-process the source logs a teardown that throws. Here, thrown on, it
    // would reach the channel's handler and end the process, and every other
    // call with it (#197).
    it('logs a teardown that throws when the server unsubscribes, and goes on serving other calls (#197)', () => {
      const { calls, frames, framesOf } = withDriver({
        searchGames: () => ({
          subscribe: () => ({
            unsubscribe: () => {
              throw new Error('the upstream socket would not close');
            },
          }),
        }),
        fetchGame: () => ({ game: null }),
      });

      calls.call(callFrame(2, DRIVER, 'searchGames', [{}]));

      expect(() => calls.unsubscribe(2)).not.toThrow();

      calls.call(callFrame(3, DRIVER, 'fetchGame', [{}]));

      expect(frames).toContainEqual({
        t: 'log',
        level: 'warn',
        message: expect.stringContaining('the upstream socket would not close'),
      });
      expect(framesOf(3)).toEqual([
        { t: 'next', id: 3, value: { game: null } },
        { t: 'complete', id: 3 },
      ]);
    });

    it("logs a teardown that throws when an answer can't cross, rather than throw into the source (#197)", () => {
      let observer: Observer | undefined;
      const { calls, frames, framesOf } = withDriver({
        searchGames: () => ({
          subscribe: (subscriber: Observer) => {
            observer = subscriber;

            return {
              unsubscribe: () => {
                throw new Error('the upstream socket would not close');
              },
            };
          },
        }),
      });

      calls.call(callFrame(2, DRIVER, 'searchGames', [{}]));

      expect(() => observer?.next({ run: () => 1 })).not.toThrow();
      expect(framesOf(2)).toEqual([
        {
          t: 'error',
          id: 2,
          error: expect.objectContaining({ message: expect.stringMatching(/could not be cloned/) }),
        },
      ]);
      expect(frames).toContainEqual({
        t: 'log',
        level: 'warn',
        message: expect.stringContaining('the upstream socket would not close'),
      });
    });

    // A source shared between calls answers from the scope it runs in. What
    // the plugin's code does while an answer crosses is asked for the call
    // the answer belongs to, never for whichever call the source runs in (#197).
    it("handles each of a stream's answers with its own call in scope, wherever the source answers from (#197)", () => {
      const observers: Observer[] = [];
      const readAs: (CallScope | undefined)[] = [];
      const harness = withDriver({
        searchGames: () => ({
          subscribe: (observer: Observer) => {
            observers.push(observer);

            return { unsubscribe: () => undefined };
          },
        }),
      });
      const answer = {
        get title(): string {
          readAs.push(harness.scope.getStore());

          return 'Brass';
        },
      };

      harness.calls.call(callFrame(2, DRIVER, 'searchGames', [{}], ALICE));
      harness.scope.run({ callId: 9, actor: LOAD_ACTOR }, () => {
        observers[0]?.next(answer);
        observers[0]?.complete();
      });

      expect(readAs).toEqual([{ callId: 2, actor: ALICE }]);
      expect(harness.framesOf(2)).toEqual([
        { t: 'next', id: 2, value: { title: 'Brass' } },
        { t: 'complete', id: 2 },
      ]);
    });

    it('sends nothing for a promise answer after the call was unsubscribed', async () => {
      const { calls, framesOf } = withDriver({ fetchGame: async () => ({ game: null }) });

      calls.call(callFrame(2, DRIVER, 'fetchGame', [{}]));
      calls.unsubscribe(2);
      await settled();

      expect(framesOf(2)).toEqual([]);
    });

    it('an Observable that errors answers error', () => {
      const { calls, framesOf } = withDriver({
        searchGames: () => ({
          subscribe: (observer: Observer) => {
            observer.error(Object.assign(new Error('unimplemented'), { code: 12 }));

            return { unsubscribe: () => undefined };
          },
        }),
      });

      calls.call(callFrame(2, DRIVER, 'searchGames', [{}]));

      expect(framesOf(2)).toEqual([
        { t: 'error', id: 2, error: { name: 'Error', message: 'unimplemented', code: 12 } },
      ]);
    });

    it("an answer that can't cross to the server answers error and stops the stream", () => {
      const unsubscribe = jest.fn();
      let observer: Observer | undefined;
      const { calls, framesOf } = withDriver({
        fetchGame: () => ({ game: { load: () => 1 } }),
        searchGames: () => ({
          subscribe: (subscriber: Observer) => {
            observer = subscriber;

            return { unsubscribe };
          },
        }),
      });

      calls.call(callFrame(2, DRIVER, 'fetchGame', [{}]));
      calls.call(callFrame(3, DRIVER, 'searchGames', [{}]));
      observer?.next({ run: () => 1 });

      expect(framesOf(2)).toEqual([
        {
          t: 'error',
          id: 2,
          error: expect.objectContaining({ message: expect.stringMatching(/could not be cloned/) }),
        },
      ]);
      expect(framesOf(3)).toEqual([
        {
          t: 'error',
          id: 3,
          error: expect.objectContaining({ message: expect.stringMatching(/could not be cloned/) }),
        },
      ]);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it("refuses an operation the driver doesn't carry, or one Object.prototype has", () => {
      const fetchGame = jest.fn();
      const { calls, frames } = withDriver({
        // Its own, yet still a name every object has: refused all the same.
        toString: () => 'driver',
        notAFunction: 42,
        fetchGame,
      });
      const refused = [
        'searchGames',
        'notAFunction',
        'constructor',
        'toString',
        '__proto__',
        'hasOwnProperty',
        'valueOf',
      ];

      refused.forEach((op, index) => calls.call(callFrame(index + 2, DRIVER, op, [{}])));

      expect(frames).toHaveLength(refused.length);
      expect(frames.every((frame) => frame.t === 'error' && frame.error.name === 'TypeError')).toBe(true);
      expect(fetchGame).not.toHaveBeenCalled();
    });

    it('answers error for a driver id it never handed out', () => {
      const { calls, framesOf } = withDriver({ fetchGame: () => ({}) });

      calls.call(callFrame(2, { kind: 'driver', driverId: 99 }, 'fetchGame', [{}]));

      expect(framesOf(2)).toEqual([{ t: 'error', id: 2, error: expect.objectContaining({ name: 'Error' }) }]);
    });

    it("a driver's dispose runs its hook once and drops it, so disposing everything later skips it", async () => {
      const driverDispose = jest.fn();
      const { calls, framesOf } = withDriver({ dispose: driverDispose });

      calls.call(callFrame(2, DRIVER, 'dispose'));
      await settled();
      await calls.disposeAll();

      expect(driverDispose).toHaveBeenCalledTimes(1);
      expect(framesOf(2)).toEqual([
        { t: 'next', id: 2, value: undefined },
        { t: 'complete', id: 2 },
      ]);
    });
  });

  describe('disposeAll', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('disposes each driver, then the product, logging a failure and going on', async () => {
      const order: string[] = [];
      const drivers = [
        {
          dispose: () => {
            order.push('driver 1');
            throw new Error('driver 1 would not let go');
          },
        },
        { dispose: async () => void order.push('driver 2') },
      ];
      let built = 0;
      const product = Object.assign(() => drivers[built++], { dispose: () => void order.push('product') });
      const { calls, frames } = callsWith(product);
      calls.call(callFrame(1, PRODUCT, 'invoke'));
      calls.call(callFrame(2, PRODUCT, 'invoke'));
      frames.length = 0;

      await calls.disposeAll();

      expect(order).toEqual(['driver 1', 'driver 2', 'product']);
      expect(frames).toEqual([
        { t: 'log', level: 'warn', message: expect.stringContaining('driver 1 would not let go') },
      ]);
    });

    it('disposes the drivers together, then the product (#1686)', async () => {
      const started: string[] = [];
      const releases: (() => void)[] = [];
      const driverNamed = (name: string): object => ({
        dispose: () =>
          new Promise<void>((resolve) => {
            started.push(name);
            releases.push(resolve);
          }),
      });
      const drivers = [driverNamed('driver 1'), driverNamed('driver 2')];
      let built = 0;
      const product = Object.assign(() => drivers[built++], { dispose: () => void started.push('product') });
      const { calls } = callsWith(product);
      calls.call(callFrame(1, PRODUCT, 'invoke'));
      calls.call(callFrame(2, PRODUCT, 'invoke'));

      const disposing = calls.disposeAll();
      await settled();

      expect(started).toEqual(['driver 1', 'driver 2']);

      for (const release of releases) {
        release();
      }

      await disposing;

      expect(started).toEqual(['driver 1', 'driver 2', 'product']);
    });

    it('gives each step its bound, logs a hook that runs out of time, and resolves anyway (#1686)', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
      const never = (): Promise<void> => new Promise(() => undefined);
      const productDispose = jest.fn(never);
      const { calls, frames } = callsWith(Object.assign(() => ({ dispose: never }), { dispose: productDispose }));
      calls.call(callFrame(1, PRODUCT, 'invoke'));
      frames.length = 0;
      let finished = false;

      const disposing = calls.disposeAll().then(() => {
        finished = true;
      });
      jest.advanceTimersByTime(DISPOSE_STEP_BOUND_MS - 1);
      await settled();

      expect(productDispose).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);
      await settled();

      expect(productDispose).toHaveBeenCalledTimes(1);
      expect(finished).toBe(false);

      jest.advanceTimersByTime(DISPOSE_STEP_BOUND_MS);
      await disposing;

      expect(frames).toEqual([
        { t: 'log', level: 'warn', message: expect.stringContaining('driver 1 did not finish its dispose hook') },
        { t: 'log', level: 'warn', message: expect.stringContaining('product did not finish its dispose hook') },
      ]);
    });

    it("fits both steps and the exit's flush inside the server's wait for the process to exit (#197, #1686)", () => {
      expect(2 * DISPOSE_STEP_BOUND_MS + EXIT_FLUSH_FALLBACK_MS).toBeLessThan(PLUGIN_DISPOSE_TIMEOUT_MS);
    });

    // The list of drivers to dispose was taken before this one existed, so
    // registered it would never be disposed, and the process exits next (#197).
    it('refuses a driver a factory answers with once disposing has begun, and waits for its dispose hook (#197)', async () => {
      let resolveDriver: (driver: object) => void = () => undefined;
      let releaseDispose: () => void = () => undefined;
      const driverDispose = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            releaseDispose = resolve;
          }),
      );
      const { calls, framesOf } = callsWith(
        () =>
          new Promise<object>((resolve) => {
            resolveDriver = resolve;
          }),
      );
      calls.call(callFrame(1, PRODUCT, 'invoke'));
      let finished = false;

      const disposing = calls.disposeAll().then(() => {
        finished = true;
      });
      resolveDriver({ searchGames: () => [], dispose: driverDispose });
      await settled();
      await settled();

      expect(driverDispose).toHaveBeenCalledTimes(1);
      expect(framesOf(1)).toEqual([
        { t: 'error', id: 1, error: expect.objectContaining({ message: "The plugin's process is shutting down" }) },
      ]);
      expect(finished).toBe(false);

      releaseDispose();
      await disposing;

      expect(finished).toBe(true);
    });

    it('refuses a call once disposing has begun', async () => {
      const { calls, framesOf } = withDriver({ fetchGame: () => ({}) });

      await calls.disposeAll();
      calls.call(callFrame(2, DRIVER, 'fetchGame', [{}]));

      expect(framesOf(2)).toEqual([{ t: 'error', id: 2, error: expect.objectContaining({ name: 'Error' }) }]);
    });
  });

  it('every handler runs with the call it serves in scope', async () => {
    const seen: (CallScope | undefined)[] = [];
    const harness = withDriver({
      fetchGame: async () => {
        await settled();
        seen.push(harness.scope.getStore());

        return {};
      },
    });

    harness.calls.call(callFrame(2, DRIVER, 'fetchGame', [{}], ALICE));
    harness.calls.call(callFrame(3, DRIVER, 'fetchGame', [{}], LOAD_ACTOR));
    await settled();
    await settled();

    expect(seen).toEqual([
      { callId: 2, actor: ALICE },
      { callId: 3, actor: LOAD_ACTOR },
    ]);
  });
});
