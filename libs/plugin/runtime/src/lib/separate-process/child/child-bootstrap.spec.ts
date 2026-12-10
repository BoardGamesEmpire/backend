import type { PluginActorView, PluginContext } from '@boardgamesempire/plugin-contract';
import { pathToFileURL } from 'node:url';
import { deserialize, serialize } from 'node:v8';
import type { CallTarget, ChildMessage, ServerMessage } from '../protocol';
import { PROTOCOL_VERSION } from '../protocol';
import type { ChildProcessPort, ModuleImporter } from './child-bootstrap';
import { EXIT_FLUSH_FALLBACK_MS, startChild } from './child-bootstrap';

type Listener = (value: unknown) => void;

/**
 * A forked child's `process` as the bootstrap sees it. Each frame crosses a
 * structured clone, as on the 'advanced' channel, and `events` records the
 * sends and exits in the order they happen.
 */
class FakeProcess implements ChildProcessPort {
  readonly events: string[] = [];
  readonly frames: ChildMessage[] = [];

  /** Off, a sent frame's callback never runs: the channel never flushes. */
  flushes = true;

  private readonly listeners = new Map<string, Listener[]>();

  exit = jest.fn((code: number): void => {
    this.events.push(`exit:${code}`);
  });

  send?: ChildProcessPort['send'] = (message, callback) => {
    const frame = deserialize(serialize(message)) as ChildMessage;
    this.frames.push(frame);
    this.events.push(`send:${frame.t}`);
    if (this.flushes) {
      setImmediate(() => callback(null));
    }

    return true;
  };

  on(event: string, listener: Listener): this {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);

    return this;
  }

  once(event: string, listener: () => void): this {
    const wrapped: Listener = () => {
      this.listeners.set(
        event,
        (this.listeners.get(event) ?? []).filter((each) => each !== wrapped),
      );
      listener();
    };

    return this.on(event, wrapped);
  }

  deliver(message: ServerMessage): void {
    this.raise('message', deserialize(serialize(message)));
  }

  raise(event: string, value?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) {
      listener(value);
    }
  }
}

const ENTRYPOINT = '/plugins/probe/dist/index.js';

const LOAD_ACTOR: PluginActorView = {
  kind: 'plugin',
  pluginId: 'plg_1',
  trigger: { kind: 'system', reason: 'plugin-separate-process' },
  unit: { scopeType: 'Server' },
};

const ALICE: PluginActorView = {
  kind: 'plugin',
  pluginId: 'plg_1',
  trigger: { kind: 'user', userId: 'usr_alice' },
  unit: { scopeType: 'User', userId: 'usr_alice' },
};

const BOB: PluginActorView = {
  kind: 'plugin',
  pluginId: 'plg_1',
  trigger: { kind: 'apiKey', apiKeyId: 'key_bob', userId: 'usr_bob' },
  unit: { scopeType: 'Household', householdId: 'hh_1' },
};

const PRODUCT: CallTarget = { kind: 'product' };

function loadFrame(overrides: Partial<Extract<ServerMessage, { t: 'load' }>> = {}): ServerMessage {
  return {
    t: 'load',
    v: PROTOCOL_VERSION,
    entrypoint: ENTRYPOINT,
    identity: { pluginId: 'plg_1', slug: 'probe' },
    actor: LOAD_ACTOR,
    config: { region: 'eu' },
    emits: ['probe.ran'],
    secrets: { token: 't' },
    ...overrides,
  };
}

function callFrame(id: number, target: CallTarget, op: string, actor: PluginActorView | null = ALICE): ServerMessage {
  return { t: 'call', id, target, op, args: [{}], actor };
}

function start(load: ModuleImporter, fake = new FakeProcess()): { fake: FakeProcess; importModule: jest.Mock } {
  const importModule = jest.fn(load);
  startChild(fake, importModule);

  return { fake, importModule };
}

const moduleWith =
  (namespace: Record<string, unknown>): ModuleImporter =>
  async () =>
    namespace;

/** Waits, turn by turn, for a frame that `matches`; fails naming what was sent. */
async function frameWhere(fake: FakeProcess, matches: (frame: ChildMessage) => boolean): Promise<ChildMessage> {
  for (let turn = 0; turn < 50; turn += 1) {
    const frame = fake.frames.find(matches);
    if (frame !== undefined) {
      return frame;
    }

    await new Promise((resolve) => setImmediate(resolve));
  }

  throw new Error(`No matching frame; sent: ${JSON.stringify(fake.frames)}`);
}

const frameTagged = (fake: FakeProcess, t: ChildMessage['t']): Promise<ChildMessage> =>
  frameWhere(fake, (frame) => frame.t === t);

const completeOf = (fake: FakeProcess, id: number): Promise<ChildMessage> =>
  frameWhere(fake, (frame) => (frame.t === 'complete' || frame.t === 'error') && frame.id === id);

function nextValueOf(fake: FakeProcess, id: number): unknown {
  const frame = fake.frames.find((each) => each.t === 'next' && each.id === id);

  return frame?.t === 'next' ? frame.value : undefined;
}

describe('startChild (#197)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  describe('load', () => {
    it('loads the factory and answers loaded', async () => {
      let context: PluginContext | undefined;
      const { fake, importModule } = start(
        moduleWith({
          default: (given: PluginContext) => {
            context = given;

            return () => ({});
          },
        }),
      );

      fake.deliver(loadFrame());

      expect(await frameTagged(fake, 'loaded')).toEqual({ t: 'loaded', productKind: 'function' });
      expect(importModule).toHaveBeenCalledWith(pathToFileURL(ENTRYPOINT).href);
      expect(context).toMatchObject({ pluginId: 'plg_1', slug: 'probe' });
      expect(context?.config.current()).toEqual({ region: 'eu' });
      expect(context?.secrets.current()).toEqual({ token: 't' });
    });

    it('answers productKind object for an object product', async () => {
      const { fake } = start(moduleWith({ default: async () => ({ start: () => undefined }) }));

      fake.deliver(loadFrame());

      expect(await frameTagged(fake, 'loaded')).toEqual({ t: 'loaded', productKind: 'object' });
    });

    it('answers load-failed when the default export is not a function', async () => {
      const { fake } = start(moduleWith({ default: 42 }));

      fake.deliver(loadFrame());

      expect(await frameTagged(fake, 'load-failed')).toEqual({
        t: 'load-failed',
        error: expect.objectContaining({
          name: 'PluginModuleShapeError',
          message: expect.stringContaining('default export must be a factory function'),
        }),
      });
      expect(fake.frames.map((frame) => frame.t)).not.toContain('loaded');
    });

    it("answers load-failed when the module can't be imported or the factory throws", async () => {
      const unimportable = start(async () => {
        throw new SyntaxError('Unexpected token');
      });
      const throwing = start(
        moduleWith({
          default: () => {
            throw new Error('no settings');
          },
        }),
      );

      unimportable.fake.deliver(loadFrame());
      throwing.fake.deliver(loadFrame());

      expect(await frameTagged(unimportable.fake, 'load-failed')).toMatchObject({
        error: { name: 'SyntaxError', message: 'Unexpected token' },
      });
      expect(await frameTagged(throwing.fake, 'load-failed')).toMatchObject({
        error: { name: 'Error', message: 'no settings' },
      });
    });

    it('refuses a load from a server that speaks another protocol version', async () => {
      const { fake, importModule } = start(moduleWith({ default: () => () => ({}) }));

      fake.deliver({ ...loadFrame(), v: 2 } as unknown as ServerMessage);

      expect(await frameTagged(fake, 'load-failed')).toMatchObject({
        error: { message: expect.stringContaining('protocol') },
      });
      expect(importModule).not.toHaveBeenCalled();
    });

    it('answers the load-time actor outside a call', async () => {
      let context: PluginContext | undefined;
      let inFactory: PluginActorView | null | undefined;
      const { fake } = start(
        moduleWith({
          default: (given: PluginContext) => {
            context = given;
            inFactory = given.actor.current();

            return () => ({});
          },
        }),
      );

      fake.deliver(loadFrame());
      await frameTagged(fake, 'loaded');

      expect(inFactory).toEqual(LOAD_ACTOR);
      expect(context?.actor.current()).toEqual(LOAD_ACTOR);
    });

    it('applies a pushed snapshot', async () => {
      let context: PluginContext | undefined;
      const { fake } = start(
        moduleWith({
          default: (given: PluginContext) => {
            context = given;

            return () => ({});
          },
        }),
      );

      fake.deliver(loadFrame());
      await frameTagged(fake, 'loaded');
      fake.deliver({ t: 'snapshot', config: { region: 'us' } });

      expect(context?.config.current()).toEqual({ region: 'us' });
    });

    it('refuses an emit of a domain event the load frame does not declare, sending a refusal in its place', async () => {
      let refused: unknown;
      const { fake } = start(
        moduleWith({
          default: (given: PluginContext) => {
            given.events.emit('probe.ran', null);
            try {
              given.events.emit('probe.unlisted', null);
            } catch (err) {
              refused = err;
            }

            return () => ({});
          },
        }),
      );

      fake.deliver(loadFrame({ emits: ['probe.ran'] }));
      await frameTagged(fake, 'loaded');

      expect(refused).toMatchObject({
        name: 'PluginEmitNotDeclaredError',
        code: 'PLUGIN_EMIT_NOT_DECLARED',
        eventName: 'probe.unlisted',
      });
      expect(fake.frames.filter((frame) => frame.t === 'emit' || frame.t === 'refusal')).toEqual([
        { t: 'emit', callId: null, name: 'probe.ran', payload: null },
        { t: 'refusal', kind: 'undeclared_emit', callId: null, event: 'probe.unlisted' },
      ]);
    });
  });

  describe('calls', () => {
    it("each call's actor is what actor.current() reads inside it", async () => {
      let context: PluginContext | undefined;
      const driver = {
        searchGames: async (): Promise<PluginActorView | null | undefined> => {
          // Across a turn, so the scope must ride the async work, not the call stack.
          await new Promise((resolve) => setImmediate(resolve));

          return context?.actor.current();
        },
      };
      const { fake } = start(
        moduleWith({
          default: (given: PluginContext) => {
            context = given;

            return () => driver;
          },
        }),
      );
      fake.deliver(loadFrame());
      await frameTagged(fake, 'loaded');
      fake.deliver(callFrame(1, PRODUCT, 'invoke'));
      await completeOf(fake, 1);
      const driverTarget: CallTarget = { kind: 'driver', driverId: 1 };

      fake.deliver(callFrame(2, driverTarget, 'searchGames', ALICE));
      fake.deliver(callFrame(3, driverTarget, 'searchGames', BOB));
      await completeOf(fake, 2);
      await completeOf(fake, 3);

      expect(nextValueOf(fake, 1)).toEqual({ driverId: 1, operations: ['searchGames'] });
      expect(nextValueOf(fake, 2)).toEqual(ALICE);
      expect(nextValueOf(fake, 3)).toEqual(BOB);
    });

    it('answers a call that arrives before the plugin has loaded with error', async () => {
      const { fake } = start(moduleWith({ default: () => () => ({}) }));

      fake.deliver(callFrame(1, PRODUCT, 'invoke'));

      expect(await completeOf(fake, 1)).toMatchObject({ t: 'error', id: 1 });
    });

    it('answers ping with pong', async () => {
      const { fake } = start(moduleWith({ default: () => () => ({}) }));

      fake.deliver({ t: 'ping', seq: 41 });

      expect(await frameTagged(fake, 'pong')).toEqual({ t: 'pong', seq: 41 });
    });

    it("refuses a message that isn't part of the protocol, saying so in the log", async () => {
      const { fake } = start(moduleWith({ default: () => () => ({}) }));

      fake.raise('message', { t: 'grant', ability: 'manage' });

      expect(await frameTagged(fake, 'log')).toMatchObject({ t: 'log', level: 'warn' });
      expect(fake.frames.map((frame) => frame.t)).toEqual(['log']);
      expect(fake.exit).not.toHaveBeenCalled();
    });

    it.each([
      ['call with error', { t: 'call', id: 7, target: { kind: 'process' }, op: 'invoke' }, { t: 'error', id: 7 }],
      ['load with load-failed', { t: 'load', v: PROTOCOL_VERSION, entrypoint: 42 }, { t: 'load-failed' }],
    ] as const)('answers a malformed %s at once, and still warns (#197)', async (_case, malformed, answer) => {
      const { fake, importModule } = start(moduleWith({ default: () => () => ({}) }));

      fake.raise('message', malformed);

      expect(await frameTagged(fake, answer.t)).toMatchObject({
        ...answer,
        error: expect.objectContaining({ name: 'TypeError' }),
      });
      expect(await frameTagged(fake, 'log')).toMatchObject({ t: 'log', level: 'warn' });
      expect(importModule).not.toHaveBeenCalled();
    });

    it("rejects the plugin's request at once when the server's reply to it is malformed (#197)", async () => {
      let pending: Promise<Response> | undefined;
      const { fake } = start(
        moduleWith({
          default: (given: PluginContext) => {
            pending = given.http.fetch('https://api.example.com/games', { method: 'GET', headers: {} });

            return () => ({});
          },
        }),
      );
      fake.deliver(loadFrame());
      await frameTagged(fake, 'loaded');
      const request = await frameTagged(fake, 'request');

      fake.raise('message', { t: 'reply', id: request.t === 'request' ? request.id : -1, ok: 'maybe' });

      await expect(pending).rejects.toMatchObject({ name: 'TypeError' });
    });
  });

  describe('dispose', () => {
    it('dispose disposes every driver even when one throws, then sends disposed before exiting', async () => {
      const order: string[] = [];
      let context: PluginContext | undefined;
      const drivers = [
        {
          dispose: () => {
            order.push('driver 1');
            throw new Error('driver 1 would not let go');
          },
        },
        {
          dispose: async () => {
            order.push(`driver 2 as ${JSON.stringify(context?.actor.current())}`);
          },
        },
      ];
      let built = 0;
      const product = Object.assign(() => drivers[built++], { dispose: () => void order.push('product') });
      const { fake } = start(
        moduleWith({
          default: (given: PluginContext) => {
            context = given;

            return product;
          },
        }),
      );
      fake.deliver(loadFrame());
      await frameTagged(fake, 'loaded');
      fake.deliver(callFrame(1, PRODUCT, 'invoke'));
      fake.deliver(callFrame(2, PRODUCT, 'invoke'));
      await completeOf(fake, 2);
      fake.events.length = 0;

      fake.deliver({ t: 'dispose' });
      await frameTagged(fake, 'disposed');
      await new Promise((resolve) => setImmediate(resolve));

      expect(order).toEqual(['driver 1', `driver 2 as ${JSON.stringify(LOAD_ACTOR)}`, 'product']);
      expect(fake.events).toEqual(['send:log', 'send:disposed', 'exit:0']);
      expect(fake.exit).toHaveBeenCalledTimes(1);
    });

    it('disposes and exits even before anything was loaded', async () => {
      const { fake } = start(moduleWith({ default: () => () => ({}) }));

      fake.deliver({ t: 'dispose' });
      await frameTagged(fake, 'disposed');
      await new Promise((resolve) => setImmediate(resolve));

      expect(fake.exit).toHaveBeenCalledWith(0);
    });
  });

  describe('the channel', () => {
    it("a plugin that replaces process.send doesn't break the channel", async () => {
      const fake = new FakeProcess();
      const replacedSend = jest.fn(() => true);
      const replacedExit = jest.fn();
      start(
        moduleWith({
          default: () => {
            fake.send = replacedSend;
            fake.exit = replacedExit;
            fake.on = (): FakeProcess => fake;

            return () => ({});
          },
        }),
        fake,
      );

      fake.deliver(loadFrame());
      await frameTagged(fake, 'loaded');
      fake.deliver({ t: 'ping', seq: 1 });
      fake.deliver({ t: 'dispose' });
      await frameTagged(fake, 'disposed');
      await new Promise((resolve) => setImmediate(resolve));

      expect(fake.frames.map((frame) => frame.t)).toEqual(['loaded', 'pong', 'disposed']);
      expect(replacedSend).not.toHaveBeenCalled();
      expect(replacedExit).not.toHaveBeenCalled();
      expect(fake.events.at(-1)).toBe('exit:0');
    });

    it('exits with 0 when the IPC channel closes', () => {
      const { fake } = start(moduleWith({ default: () => () => ({}) }));

      fake.raise('disconnect');

      expect(fake.exit).toHaveBeenCalledWith(0);
    });

    it.each(['uncaughtException', 'unhandledRejection'])(
      'logs an %s and exits with 1 once the line is sent',
      async (event) => {
        const { fake } = start(moduleWith({ default: () => () => ({}) }));

        fake.raise(event, new Error('kaboom'));
        await new Promise((resolve) => setImmediate(resolve));

        expect(fake.frames).toEqual([{ t: 'log', level: 'error', message: expect.stringContaining('kaboom') }]);
        expect(fake.events).toEqual(['send:log', 'exit:1']);
      },
    );

    it(`exits after ${EXIT_FLUSH_FALLBACK_MS} ms when the last frame never flushes, and only once`, () => {
      jest.useFakeTimers();
      const { fake } = start(moduleWith({ default: () => () => ({}) }));
      fake.flushes = false;

      fake.raise('uncaughtException', new Error('kaboom'));
      fake.raise('disconnect');
      jest.advanceTimersByTime(EXIT_FLUSH_FALLBACK_MS - 1);

      expect(fake.exit).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);

      expect(fake.exit).toHaveBeenCalledTimes(1);
      expect(fake.exit).toHaveBeenCalledWith(1);
    });

    it('refuses to start without an IPC channel', () => {
      const fake = new FakeProcess();
      fake.send = undefined;

      expect(() => startChild(fake, async () => ({}))).toThrow(/IPC channel/);
    });
  });
});
