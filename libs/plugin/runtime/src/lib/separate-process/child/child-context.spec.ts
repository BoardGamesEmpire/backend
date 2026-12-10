import type { PluginActorView, PluginHttpRequest } from '@boardgamesempire/plugin-contract';
import { AsyncLocalStorage } from 'node:async_hooks';
import { deserialize, serialize } from 'node:v8';
import { PluginEmitNotDeclaredError } from '../../loader/loader.errors';
import type { ChildMessage, WireResponse } from '../protocol';
import { PLUGIN_PROCESS_MAX_LINE_BYTES } from '../protocol';
import type { CallScope } from './child-context';
import { ChildContext } from './child-context';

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

const URL_TEXT = 'https://api.example.com/games?page=2';

interface ContextOptions {
  /** False makes every send throw, as a closed channel does. */
  readonly channelOpen?: boolean;

  readonly config?: Record<string, unknown>;
  readonly secrets?: Record<string, string>;
}

/** A context whose frames are recorded. */
function contextWith({
  channelOpen = true,
  config = { region: 'eu', nested: { list: [1, { deep: true }] } },
  secrets = { token: 't' },
}: ContextOptions = {}): {
  child: ChildContext;
  frames: ChildMessage[];
  scope: AsyncLocalStorage<CallScope>;
} {
  const frames: ChildMessage[] = [];
  const scope = new AsyncLocalStorage<CallScope>();
  const child = new ChildContext({
    identity: { pluginId: 'plg_1', slug: 'probe' },
    loadActor: LOAD_ACTOR,
    scope,
    // As the 'advanced' channel does: a structured clone, which throws on
    // what it can't carry.
    send: (frame) => {
      if (!channelOpen) {
        throw new Error('Channel closed');
      }

      frames.push(deserialize(serialize(frame)) as ChildMessage);
    },
    config,
    emits: ['plugin.probe.seen', 'plugin.probe.idle'],
    secrets,
  });

  return { child, frames, scope };
}

/**
 * Whether `target` can be reached from `root` through own properties, and
 * the entries of a Map or a Set. A closure's captured variables can't be
 * walked, which is why `ChildContext` builds its closures where its input
 * is out of sight.
 */
function reachable(root: unknown, target: object): boolean {
  const seen = new Set<unknown>();
  const queue: unknown[] = [root];

  while (queue.length > 0) {
    const value = queue.pop();
    if (value === target) {
      return true;
    }

    if ((typeof value !== 'object' && typeof value !== 'function') || value === null || seen.has(value)) {
      continue;
    }

    seen.add(value);

    if (value instanceof Map) {
      queue.push(...value.keys(), ...value.values());
    } else if (value instanceof Set) {
      queue.push(...value.values());
    }

    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
      if (descriptor !== undefined && 'value' in descriptor) {
        queue.push(descriptor.value);
      }
    }
  }

  return false;
}

/** What `act` throws, or undefined when it returns. */
function thrownBy(act: () => void): unknown {
  try {
    act();
  } catch (err) {
    return err;
  }

  return undefined;
}

function wireResponse(overrides: Partial<WireResponse> = {}): WireResponse {
  return {
    status: 200,
    statusText: 'OK',
    url: URL_TEXT,
    redirected: false,
    headers: [['content-type', 'application/json']],
    setCookie: [],
    body: new TextEncoder().encode('{"ok":true}').buffer,
    ...overrides,
  };
}

const GET: PluginHttpRequest = { method: 'GET', headers: {} };

describe('ChildContext (#197)', () => {
  describe('http.fetch', () => {
    it('rebuilds the fetched response', async () => {
      const { child, frames } = contextWith();

      const pending = child.pluginContext.http.fetch(URL_TEXT, {
        method: 'GET',
        headers: { accept: 'application/json' },
      });

      expect(frames).toEqual([
        {
          t: 'request',
          id: 1,
          callId: null,
          kind: 'http.fetch',
          args: [URL_TEXT, { method: 'GET', headers: [['accept', 'application/json']], body: undefined }],
        },
      ]);

      child.settle({
        t: 'reply',
        id: 1,
        ok: true,
        value: wireResponse({
          status: 999,
          statusText: 'Request denied',
          url: 'https://api.example.com/moved',
          redirected: true,
          setCookie: ['a=1; Path=/', 'b=2; Path=/'],
        }),
      });
      const response = await pending;

      expect(response.status).toBe(999);
      expect(response.statusText).toBe('Request denied');
      expect(response.url).toBe('https://api.example.com/moved');
      expect(response.redirected).toBe(true);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/', 'b=2; Path=/']);
      await expect(response.json()).resolves.toEqual({ ok: true });
    });

    it("rejects with the server's error, rebuilt by name and code, never a URL", async () => {
      const { child } = contextWith();

      const pending = child.pluginContext.http.fetch(URL_TEXT, GET);
      child.settle({
        t: 'reply',
        id: 1,
        ok: false,
        error: {
          name: 'PluginHttpRequestFailedError',
          message: `request to ${URL_TEXT} failed`,
          code: 'REQUEST_TIMEOUT',
          fields: { slug: 'probe', hostname: 'api.example.com' },
        },
      });

      const failure: unknown = await pending.catch((err: unknown) => err);

      expect(failure).toMatchObject({
        name: 'PluginHttpRequestFailedError',
        code: 'REQUEST_TIMEOUT',
        hostname: 'api.example.com',
      });
      expect(String((failure as Error).message)).not.toContain(URL_TEXT);
    });

    it('rejects at once and sends nothing when the signal is already aborted', async () => {
      const { child, frames } = contextWith();
      const controller = new AbortController();
      const reason = new Error('the plugin gave up');
      controller.abort(reason);

      await expect(child.pluginContext.http.fetch(URL_TEXT, { ...GET, signal: controller.signal })).rejects.toBe(
        reason,
      );
      expect(frames).toEqual([]);
    });

    it("rejects with the plugin's own abort reason, sends http.abort, and ignores the late reply", async () => {
      const { child, frames, scope } = contextWith();
      const controller = new AbortController();
      const reason = { why: 'slow upstream' };

      const pending = scope.run({ callId: 7, actor: ALICE }, () =>
        child.pluginContext.http.fetch(URL_TEXT, { ...GET, signal: controller.signal }),
      );
      controller.abort(reason);

      await expect(pending).rejects.toBe(reason);
      expect(frames.map((frame) => (frame.t === 'request' ? [frame.kind, frame.id, frame.callId] : frame.t))).toEqual([
        ['http.fetch', 1, 7],
        ['http.abort', 1, 7],
      ]);
      expect(frames[1]).toEqual({ t: 'request', id: 1, callId: 7, kind: 'http.abort', args: [] });

      expect(() => child.settle({ t: 'reply', id: 1, ok: true, value: wireResponse() })).not.toThrow();
    });

    it('rejects and sends nothing when reading the request aborts the signal (#197)', async () => {
      const { child, frames } = contextWith();
      const controller = new AbortController();
      const reason = new Error('the plugin gave up while its headers were read');
      // Defined on the object, not spread into it: a spread would read the getter there and then.
      const request = Object.defineProperty({ method: 'GET', signal: controller.signal }, 'headers', {
        enumerable: true,
        get: (): Record<string, string> => {
          controller.abort(reason);

          return { accept: 'text/plain' };
        },
      }) as PluginHttpRequest;

      await expect(child.pluginContext.http.fetch(URL_TEXT, request)).rejects.toBe(reason);
      expect(frames).toEqual([]);
    });

    // As the server's HTTP client hears an abort in-process: another of the
    // plugin's listeners on the same signal can't keep this one from it (#197).
    it('hears an abort that an earlier listener stops from propagating (#197)', async () => {
      const { child, frames } = contextWith();
      const controller = new AbortController();
      const reason = new Error('the plugin gave up');
      // Registered before the fetch's own listener, as a plugin's can be.
      controller.signal.addEventListener('abort', (event) => event.stopImmediatePropagation());

      const pending = child.pluginContext.http.fetch(URL_TEXT, { ...GET, signal: controller.signal });
      controller.abort(reason);

      await expect(pending).rejects.toBe(reason);
      expect(frames.map((frame) => frame.t === 'request' && frame.kind)).toEqual(['http.fetch', 'http.abort']);
    });

    it('stops listening for an abort once the reply has settled', async () => {
      const { child, frames } = contextWith();
      const controller = new AbortController();
      const removed = jest.spyOn(controller.signal, 'removeEventListener');

      const pending = child.pluginContext.http.fetch(URL_TEXT, { ...GET, signal: controller.signal });
      child.settle({ t: 'reply', id: 1, ok: true, value: wireResponse() });
      await pending;
      controller.abort();

      expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(frames.map((frame) => frame.t === 'request' && frame.kind)).toEqual(['http.fetch']);
    });

    it('normalizes a URL object and refuses a stream body', async () => {
      const { child, frames } = contextWith();

      void child.pluginContext.http.fetch(new URL(URL_TEXT) as unknown as string, {
        method: 'POST',
        headers: { 'x-page': 2 as unknown as string },
        body: '{"q":"catan"}',
      });

      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        args: [URL_TEXT, { method: 'POST', headers: [['x-page', '2']], body: '{"q":"catan"}' }],
      });

      await expect(
        child.pluginContext.http.fetch(URL_TEXT, {
          method: 'POST',
          headers: {},
          body: new ReadableStream() as unknown as string,
        }),
      ).rejects.toThrow(TypeError);
      expect(frames).toHaveLength(1);
    });

    it('sends the call it serves with each request, and null outside a call', () => {
      const { child, frames, scope } = contextWith();

      void scope.run({ callId: 4, actor: ALICE }, () => child.pluginContext.http.fetch(URL_TEXT, GET));
      void child.pluginContext.http.fetch(URL_TEXT, GET);

      expect(frames.map((frame) => frame.t === 'request' && [frame.id, frame.callId])).toEqual([
        [1, 4],
        [2, null],
      ]);
    });

    it('rejects a reply that is no WireResponse', async () => {
      const { child } = contextWith();

      const pending = child.pluginContext.http.fetch(URL_TEXT, GET);
      child.settle({ t: 'reply', id: 1, ok: true, value: { status: 'teapot' } });

      await expect(pending).rejects.toThrow(TypeError);
    });
  });

  describe('config and secrets', () => {
    it('config.current is deep-frozen', () => {
      const { child } = contextWith();

      const current = child.pluginContext.config.current() as {
        nested: { list: [number, { deep: boolean }] };
        region: string;
      };

      expect(current).toEqual({ region: 'eu', nested: { list: [1, { deep: true }] } });
      expect(Object.isFrozen(current)).toBe(true);
      expect(Object.isFrozen(current.nested.list[1])).toBe(true);
      expect(() => (current.nested.list as unknown as number[]).push(2)).toThrow(TypeError);
      expect(Object.isFrozen(child.pluginContext.secrets.current())).toBe(true);
    });

    it('holds the settings and secrets it loaded with only until a snapshot replaces them (#197)', () => {
      const loadedConfig = { region: 'eu' };
      const loadedSecrets = { token: 'before-rotation' };
      const { child } = contextWith({ config: loadedConfig, secrets: loadedSecrets });
      // The walk finds them while they are current, so not finding them later means something.
      expect(reachable(child, loadedSecrets)).toBe(true);
      expect(reachable(child, loadedConfig)).toBe(true);

      child.applySnapshot({ t: 'snapshot', config: { region: 'us' }, secrets: { token: 'after-rotation' } });

      expect(reachable(child, loadedSecrets)).toBe(false);
      expect(reachable(child, loadedConfig)).toBe(false);
    });

    it('answers the latest snapshot, replacing settings and secrets each on its own', () => {
      const { child } = contextWith();

      child.applySnapshot({ t: 'snapshot', config: { region: 'us' } });

      expect(child.pluginContext.config.current()).toEqual({ region: 'us' });
      expect(Object.isFrozen(child.pluginContext.config.current())).toBe(true);
      expect(child.pluginContext.secrets.current()).toEqual({ token: 't' });

      child.applySnapshot({ t: 'snapshot', secrets: { token: 'rotated' } });

      expect(child.pluginContext.secrets.current()).toEqual({ token: 'rotated' });
      expect(child.pluginContext.config.current()).toEqual({ region: 'us' });
    });

    it.each([
      ['config.unit', 'config'],
      ['secrets.unit', 'secrets'],
    ] as const)('%s asks the server and answers its frozen record', async (kind, accessor) => {
      const { child, frames, scope } = contextWith();

      const pending = scope.run({ callId: 3, actor: ALICE }, () => child.pluginContext[accessor].unit());
      child.settle({ t: 'reply', id: 1, ok: true, value: { mine: 'household' } });
      const record = await pending;

      expect(frames).toEqual([{ t: 'request', id: 1, callId: 3, kind, args: [] }]);
      expect(record).toEqual({ mine: 'household' });
      expect(Object.isFrozen(record)).toBe(true);
    });

    it("a refused unit read rejects with the server's error, by name and code (#581)", async () => {
      const { child } = contextWith();

      const pending = child.pluginContext.config.unit();
      child.settle({
        t: 'reply',
        id: 1,
        ok: false,
        error: {
          name: 'PluginUnitNotServedError',
          message: 'not served',
          code: 'PLUGIN_UNIT_NOT_SERVED',
          fields: { pluginSlug: 'probe', scopeType: 'Household' },
        },
      });

      await expect(pending).rejects.toMatchObject({ name: 'PluginUnitNotServedError', code: 'PLUGIN_UNIT_NOT_SERVED' });
    });

    it('refuses secrets that are not all strings', async () => {
      const { child } = contextWith();

      const pending = child.pluginContext.secrets.unit();
      child.settle({ t: 'reply', id: 1, ok: true, value: { token: 1 } });

      await expect(pending).rejects.toThrow(TypeError);
    });
  });

  describe('logger, events and actor', () => {
    it('sends each level as a log frame', () => {
      const { child, frames } = contextWith();

      child.pluginContext.logger.debug('d');
      child.pluginContext.logger.info('i');
      child.pluginContext.logger.warn('w');
      child.pluginContext.logger.error('e');

      expect(frames).toEqual([
        { t: 'log', level: 'debug', message: 'd' },
        { t: 'log', level: 'info', message: 'i' },
        { t: 'log', level: 'warn', message: 'w' },
        { t: 'log', level: 'error', message: 'e' },
      ]);
    });

    it('truncates a message past 16 KiB, cutting no character in half', () => {
      const { child, frames } = contextWith();

      child.pluginContext.logger.info('é'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES));
      const sent = frames[0]?.t === 'log' ? frames[0].message : '';

      expect(sent.endsWith('… [truncated]')).toBe(true);
      expect(new TextEncoder().encode(sent).byteLength).toBeLessThanOrEqual(PLUGIN_PROCESS_MAX_LINE_BYTES);
      expect(sent).not.toContain('�');
    });

    it('leaves a message of exactly 16 KiB whole', () => {
      const { child, frames } = contextWith();
      const message = 'a'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES);

      child.pluginContext.logger.info(message);

      expect(frames).toEqual([{ t: 'log', level: 'info', message }]);
    });

    it('emits with the call it serves', () => {
      const { child, frames, scope } = contextWith();

      scope.run({ callId: 5, actor: ALICE }, () => child.pluginContext.events.emit('plugin.probe.seen', { n: 1 }));
      child.pluginContext.events.emit('plugin.probe.idle', null);

      expect(frames).toEqual([
        { t: 'emit', callId: 5, name: 'plugin.probe.seen', payload: { n: 1 } },
        { t: 'emit', callId: null, name: 'plugin.probe.idle', payload: null },
      ]);
    });

    it("throws the in-process context's error for an undeclared domain event and sends a refusal, never the emit (#197, #67)", () => {
      const { child, frames, scope } = contextWith();
      const expected = new PluginEmitNotDeclaredError('probe', 'plugin.probe.unlisted');

      const thrown = thrownBy(() =>
        scope.run({ callId: 5, actor: ALICE }, () =>
          child.pluginContext.events.emit('plugin.probe.unlisted', { n: 1 }),
        ),
      );

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).toMatchObject({
        name: expected.name,
        code: 'PLUGIN_EMIT_NOT_DECLARED',
        message: expected.message,
        slug: 'probe',
        eventName: 'plugin.probe.unlisted',
      });
      expect(frames).toEqual([{ t: 'refusal', kind: 'undeclared_emit', callId: 5, event: 'plugin.probe.unlisted' }]);
    });

    it('sends one refusal for each refused emit, throwing each time, and none for a declared one (#197, #67)', () => {
      const { child, frames } = contextWith();

      const first = thrownBy(() => child.pluginContext.events.emit('plugin.probe.unlisted', null));
      const second = thrownBy(() => child.pluginContext.events.emit('plugin.probe.unlisted', null));
      child.pluginContext.events.emit('plugin.probe.seen', null);

      expect([first, second]).toEqual([
        expect.objectContaining({ name: 'PluginEmitNotDeclaredError' }),
        expect.objectContaining({ name: 'PluginEmitNotDeclaredError' }),
      ]);
      expect(frames).toEqual([
        { t: 'refusal', kind: 'undeclared_emit', callId: null, event: 'plugin.probe.unlisted' },
        { t: 'refusal', kind: 'undeclared_emit', callId: null, event: 'plugin.probe.unlisted' },
        { t: 'emit', callId: null, name: 'plugin.probe.seen', payload: null },
      ]);
    });

    it('still throws the undeclared-emit error when the refusal cannot be sent (#197, #67)', () => {
      const { child } = contextWith({ channelOpen: false });

      expect(thrownBy(() => child.pluginContext.events.emit('plugin.probe.unlisted', null))).toMatchObject({
        name: 'PluginEmitNotDeclaredError',
        code: 'PLUGIN_EMIT_NOT_DECLARED',
      });
    });

    it("throws to the plugin when a domain event's payload can't cross to the server", () => {
      const { child } = contextWith();

      expect(() => child.pluginContext.events.emit('plugin.probe.seen', { run: () => 1 })).toThrow(
        /could not be cloned/,
      );
    });

    it("answers the call's actor inside a call and the load-time actor outside one", () => {
      const { child, scope } = contextWith();

      expect(scope.run({ callId: 1, actor: ALICE }, () => child.pluginContext.actor.current())).toBe(ALICE);
      expect(child.pluginContext.actor.current()).toBe(LOAD_ACTOR);
    });

    it('carries the identity it was loaded with', () => {
      const { child } = contextWith();

      expect(child.pluginContext).toMatchObject({ pluginId: 'plg_1', slug: 'probe' });
    });
  });
});
