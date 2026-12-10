import type { Actor, AuditContextService, PluginActor } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import type { DatabaseService } from '@bge/database';
import { PluginActivityCounter } from '@bge/database';
import type { SafeHttpRequestOptions, SecureHttpService } from '@bge/secure-http';
import { HostNotAllowedError } from '@bge/secure-http';
import { createMockDatabaseService } from '@bge/testing';
import type { PluginContext, PluginHttpRequest } from '@boardgamesempire/plugin-contract';
import { PLUGIN_DISPOSE_TIMEOUT_MS } from '@boardgamesempire/plugin-contract';
import { buildPluginManifest } from '@boardgamesempire/plugin-manifest';
import { Logger } from '@nestjs/common';
import type { EventEmitter2 } from '@nestjs/event-emitter';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { lastValueFrom, toArray } from 'rxjs';
import type { PluginActivityRecorder } from '../activity/plugin-activity.recorder';
import type { PluginActivitySample } from '../activity/plugin-activity.types';
import type { PluginConfigEventsService } from '../config/plugin-config-events.service';
import { PluginConfigService } from '../config/plugin-config.service';
import {
  PluginHttpRequestFailedError,
  PluginProcessExitedError,
  PluginProcessLoadTimeoutError,
} from '../context/context.errors';
import { toPluginActorView } from '../context/plugin-actor-view.projection';
import { PluginContextFactory } from '../context/plugin-context.factory';
import type { PluginUnitSettingsReader } from '../context/plugin-unit-settings.reader';
import { SEPARATE_PROCESS_MIN_NODE_MAJOR, separateProcessRuntimeFault } from '../execution/execution-mode';
import type { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import {
  PLUGIN_PROCESS_EXIT_MARGIN_MS,
  PLUGIN_PROCESS_LOAD_TIMEOUT_MS,
  PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS,
  PluginProcess,
} from './plugin-process';
import { PLUGIN_PROCESS_MAX_LINE_BYTES } from './protocol';
import { buildPluginChild } from './testing/build-child.fixture';
import { PluginCallEndedError } from './wire-errors';

/**
 * The server's side of one plugin's separate process (#197), against the
 * real bundle: each spec forks it with the options the server uses and loads
 * a fixture plugin from an artifact directory of its own. The server context
 * is a fake whose calls run in a stand-in for the server's CLS, so a spec
 * can read which actor a request ran as.
 */

const runtimeFault = separateProcessRuntimeFault(process.versions.node);
const describeOnSupportedNode = runtimeFault === null ? describe : describe.skip;

if (runtimeFault !== null) {
  // Printed, so a run below the supported major says why these didn't run.
  // Straight to stderr: Jest drops the console output of a file whose tests
  // all skip.
  process.stderr.write(
    `Skipping the plugin process's fork specs (#197): they need Node.js ${SEPARATE_PROCESS_MIN_NODE_MAJOR} ` +
      `or later, and this is ${process.version}\n`,
  );
}

const SLUG = 'demo-sink';
const PLUGIN_ID = 'plg_demo_sink';
const DECLARED_EVENT = 'plugin.demo-sink.digest-sent';
const UNDECLARED_EVENT = 'plugin.demo-sink.never-declared';
const UPSTREAM = 'https://api.example.com/games?page=1';
const TRUNCATED = '… [truncated]';
const MAX_OLD_SPACE_MB = 128;

/** Taken before any spec fakes the timers, so waiting on the child stays real. */
const realSetTimeout = globalThis.setTimeout;

/** Every timer but `setTimeout`, so a spec can run out one of the server's bounds without waiting for it. */
const ONLY_TIMEOUTS_FAKED = {
  doNotFake: [
    'Date',
    'hrtime',
    'nextTick',
    'performance',
    'queueMicrotask',
    'setImmediate',
    'clearImmediate',
    'setInterval',
    'clearInterval',
  ],
} satisfies Parameters<typeof jest.useFakeTimers>[0];

const FIXTURE_PLUGIN = `
import fs from 'node:fs';

const forever = new Promise(() => {});

export default async (context) => {
  const settings = context.config.current();
  const loadActor = context.actor.current();

  if (settings.mode === 'throws') {
    throw Object.assign(new TypeError('the fixture refuses to load'), { code: 'FIXTURE_REFUSED' });
  }

  if (settings.mode === 'never-loads') {
    context.logger.info('pid:' + process.pid);
    await forever;
  }

  if (settings.mode === 'exits-at-load') {
    process.exit(9);
  }

  if (settings.mode === 'unit-at-load') {
    context.logger.info('unit:' + JSON.stringify(await context.config.unit()));
  }

  const describe = (err) => ({ name: err?.name, code: err?.code, hostname: err?.hostname, message: err?.message });
  const get = (url, signal) => context.http.fetch(url, { method: 'GET', headers: { accept: 'text/plain' }, signal });

  const driver = {
    echo: (value) => value,
    nothing: () => undefined,
    pid: () => process.pid,
    cwd: () => process.cwd(),
    loadActor: () => loadActor,
    actor: () => context.actor.current(),
    currentConfig: () => context.config.current(),
    currentSecrets: () => context.secrets.current(),
    unitConfig: () => context.config.unit(),
    unsupported: () => {
      throw Object.assign(new Error('the fixture does not search'), { code: 12 });
    },
    ticks: () => ({
      subscribe(observer) {
        const timer = setInterval(() => observer.next('tick'), 10);

        return {
          unsubscribe() {
            clearInterval(timer);
            context.logger.info('ticks stopped');
          },
        };
      },
    }),
    count: (upTo) => ({
      subscribe(observer) {
        for (let n = 1; n <= upTo; n += 1) {
          observer.next(n);
        }

        observer.complete();

        return { unsubscribe() {} };
      },
    }),
    hang: () => forever,
    fetchText: async (url) => {
      const response = await get(url);

      return { status: response.status, text: await response.text() };
    },
    fetchOutcome: (url) => get(url).then(() => 'answered', describe),
    fetchWith: (url, method) =>
      context.http.fetch(url, { method, headers: {} }).then((response) => response.text(), describe),
    fetchAndHang: (url) => get(url),
    fetchAndLog: (url) => {
      get(url).then(
        () => context.logger.info('fetched:answered'),
        (err) => context.logger.info('fetched:' + err.name + ':' + err.code),
      );

      return forever;
    },
    fetchMany: (url, count) => {
      const outcomes = Array.from({ length: count }, () =>
        get(url).then(() => 'answered', (err) => err.name + ':' + err.code),
      );

      return outcomes[count - 1];
    },
    abortedFetch: (url) => {
      const controller = new AbortController();
      const fetching = get(url, controller.signal).then(() => 'answered', describe);
      setTimeout(() => controller.abort(), 20);

      return fetching;
    },
    lateUnit: () => {
      setTimeout(() => {
        context.config.unit().then(
          () => context.logger.info('late:answered'),
          (err) => context.logger.info('late:' + err.name + ':' + err.code),
        );
      }, 20);

      return 'returned';
    },
    emit: (name, payload) => {
      try {
        context.events.emit(name, payload);

        return 'emitted';
      } catch (err) {
        return err.name + ':' + err.code;
      }
    },
    log: (level, message) => {
      context.logger[level](message);
    },
    // What a plugin can send by hand, past its context: the channel is its process's own.
    send: (frame) => {
      process.send(frame);

      return 'sent';
    },
    rawReplyTo: (frame) =>
      new Promise((resolve) => {
        const onMessage = (message) => {
          if (message?.t === 'reply' && message.id === frame.id) {
            process.off('message', onMessage);
            resolve(message);
          }
        };

        process.on('message', onMessage);
        process.send(frame);
      }),
    print: (text, times) => {
      process.stdout.write(text.repeat(times));
    },
    // Past every handler the child has, as the kernel's out-of-memory kill is.
    dieAbruptly: () => {
      fs.writeSync(2, 'first line\\nlast words');
      process.kill(process.pid, 'SIGKILL');
    },
    exit: (code) => process.exit(code),
    spin: () => {
      for (;;) {}
    },
    leaveChannel: () => {
      process.removeAllListeners('disconnect');
      process.disconnect();
      setInterval(() => {}, 1_000);

      return forever;
    },
    dispose: () => context.logger.info('driver disposed'),
  };

  const product = () => driver;
  product.dispose = () => context.logger.info('product disposed');

  return product;
};
`;

type LogLevel = 'debug' | 'error' | 'info' | 'warn';

/** A server context whose every capability is a mock, and what the mocks read. */
interface FakeServer {
  readonly context: PluginContext;
  readonly emit: jest.Mock<void, [string, unknown]>;
  readonly fetch: jest.Mock<Promise<Response>, [string, PluginHttpRequest]>;
  readonly log: Record<LogLevel, jest.Mock<void, [string]>>;
  secrets: Record<string, string>;
  settings: Record<string, unknown>;
  readonly unitConfig: jest.Mock<Promise<Record<string, unknown>>, []>;
  readonly unitSecrets: jest.Mock<Promise<Record<string, string>>, []>;
}

/** What a real plugin context was built over, and each sample it recorded with the actor in scope then. */
interface RealServer {
  readonly context: PluginContext;
  readonly emitter: { readonly emit: jest.Mock };
  readonly recorded: { actor: Actor | null; sample: PluginActivitySample }[];
  readonly secureHttp: { readonly request: jest.Mock };
}

interface ServerLogger {
  readonly debug: jest.Mock<void, [string]>;
  readonly error: jest.Mock<void, [string, string?]>;
  readonly log: jest.Mock<void, [string]>;
  readonly warn: jest.Mock<void, [string]>;
}

type Outcome = { readonly value: unknown } | { readonly error: unknown };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => realSetTimeout(resolve, ms));

const outcomeOf = (pending: Promise<unknown>): Promise<Outcome> =>
  pending.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

/** Waits until `condition` holds, failing with `what` when it never does. */
async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`);
    }

    await sleep(10);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch {
    return false;
  }
}

/** One driver of the fixture plugin, as the server addresses it. */
class FixtureDriver {
  constructor(
    private readonly pluginProcess: PluginProcess,
    private readonly driverId: number,
  ) {}

  /** Every answer of one operation, once it completes. */
  answers(op: string, ...args: unknown[]): Promise<unknown[]> {
    return lastValueFrom(this.stream(op, ...args).pipe(toArray()));
  }

  /** The one answer of an operation. */
  async call(op: string, ...args: unknown[]): Promise<unknown> {
    const answers = await this.answers(op, ...args);

    return answers[0];
  }

  stream(op: string, ...args: unknown[]): ReturnType<PluginProcess['call']> {
    return this.pluginProcess.call({ kind: 'driver', driverId: this.driverId }, op, args);
  }
}

describeOnSupportedNode("the server's side of a plugin's separate process (#197)", () => {
  /** Stands in for the server's CLS: the actor a piece of work runs as. */
  const cls = new AsyncLocalStorage<Actor>();

  const householdActor: PluginActor = {
    kind: 'plugin',
    pluginId: PLUGIN_ID,
    unit: { scopeType: 'Household', householdId: 'household-1' },
    trigger: { kind: 'user', userId: 'user-1' },
  };

  /** The plugin's Server-wide self, as `PluginActorScope.run` builds it with no actor in scope. */
  const serverWideActor = (reason: string): PluginActor => ({
    kind: 'plugin',
    pluginId: PLUGIN_ID,
    unit: SERVER_PLUGIN_UNIT,
    trigger: { kind: 'system', reason },
  });

  let childEntrypoint: string;
  let rootDir: string;
  let linkDir: string;
  let entrypoint: string;
  let logger: ServerLogger;
  let runAsPlugin: jest.Mock;
  const started: PluginProcess[] = [];
  const strayPids: number[] = [];
  /** Each folder setup made, as it made it, so teardown removes only those after a setup that failed part-way. */
  const madeDirs: string[] = [];

  beforeAll(() => {
    childEntrypoint = buildPluginChild();
    madeDirs.push(path.dirname(childEntrypoint));

    // A temp folder's path can run through a symlink (/var on macOS); the
    // loader hands over an entrypoint's real path, as it does an artifact's.
    rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bge-process-plugin-')));
    madeDirs.push(rootDir);
    mkdirSync(path.join(rootDir, 'dist'));
    writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }));
    entrypoint = path.join(rootDir, 'dist', 'index.js');
    writeFileSync(entrypoint, FIXTURE_PLUGIN);

    linkDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bge-process-link-')));
    madeDirs.push(linkDir);
    symlinkSync(rootDir, path.join(linkDir, 'linked'));
  }, 60_000);

  beforeEach(() => {
    logger = { debug: jest.fn(), error: jest.fn(), log: jest.fn(), warn: jest.fn() };
    // As `PluginActorScope.run` does: whoever is in scope becomes the trigger,
    // and the server, by the reason given, only when nobody is.
    runAsPlugin = jest.fn((reason: string, work: () => unknown) =>
      cls.run({ ...serverWideActor(reason), trigger: cls.getStore() ?? { kind: 'system', reason } }, work),
    );
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();

    for (const pluginProcess of started.splice(0)) {
      pluginProcess.kill();
      await pluginProcess.exited;
    }

    for (const pid of strayPids.splice(0)) {
      if (isAlive(pid)) {
        process.kill(pid, 'SIGKILL');
      }
    }
  });

  afterAll(() => {
    for (const dir of madeDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function fakeServer(settings: Record<string, unknown> = {}): FakeServer {
    const log: FakeServer['log'] = { debug: jest.fn(), error: jest.fn(), info: jest.fn(), warn: jest.fn() };
    const server: FakeServer = {
      settings,
      secrets: {},
      log,
      emit: jest.fn(),
      fetch: jest.fn(),
      unitConfig: jest.fn(async () => ({})),
      unitSecrets: jest.fn(async () => ({})),
      context: {
        pluginId: PLUGIN_ID,
        slug: SLUG,
        logger: log,
        config: { current: () => server.settings, unit: () => server.unitConfig() },
        secrets: { current: () => server.secrets, unit: () => server.unitSecrets() },
        events: { emit: (name, payload) => server.emit(name, payload) },
        actor: { current: () => toPluginActorView(cls.getStore() ?? null) },
        http: { fetch: (url, request) => server.fetch(url, request) },
      },
    };

    return server;
  }

  /** The server's own context for the fixture's manifest, counting into `recorded` with the actor in scope. */
  function realServer(): RealServer {
    const emitter = { emit: jest.fn() };
    const secureHttp = { request: jest.fn() };
    const recorded: RealServer['recorded'] = [];
    const factory = new PluginContextFactory(
      emitter as unknown as EventEmitter2,
      { snapshotFor: () => Object.freeze({}) } as unknown as PluginConfigService,
      { snapshotFor: () => Object.freeze({}) } as unknown as PluginSecretSnapshotService,
      { getActor: () => cls.getStore() ?? null } as unknown as AuditContextService,
      secureHttp as unknown as SecureHttpService,
      {
        record: (sample: PluginActivitySample) => recorded.push({ sample, actor: cls.getStore() ?? null }),
      } as unknown as PluginActivityRecorder,
      {} as PluginUnitSettingsReader,
    );
    const context = factory.create({
      pluginId: PLUGIN_ID,
      slug: SLUG,
      installedAt: new Date('2026-12-08T09:00:00.000Z'),
      manifest: buildPluginManifest({
        events: { emits: [DECLARED_EVENT] },
        network: { outboundDomains: ['api.example.com'] },
      }),
    });

    return { context, emitter, secureHttp, recorded };
  }

  function start(
    serverContext: PluginContext,
    overrides: Partial<Parameters<typeof PluginProcess.start>[0]> = {},
  ): Promise<PluginProcess> {
    return PluginProcess.start({
      slug: SLUG,
      pluginId: PLUGIN_ID,
      rootDir,
      entrypoint,
      serverContext,
      emits: [DECLARED_EVENT],
      runAsPlugin,
      childEntrypoint,
      maxOldSpaceMb: MAX_OLD_SPACE_MB,
      logger: logger as unknown as Logger,
      ...overrides,
    }).then((pluginProcess) => {
      started.push(pluginProcess);

      return pluginProcess;
    });
  }

  /** Invokes the fixture's product, as the server does a driver factory, and answers the driver it built. */
  async function driverOf(pluginProcess: PluginProcess): Promise<FixtureDriver> {
    const [answer] = await lastValueFrom(pluginProcess.call({ kind: 'product' }, 'invoke', []).pipe(toArray()));

    return new FixtureDriver(pluginProcess, (answer as { driverId: number }).driverId);
  }

  async function startedDriver(server: FakeServer | RealServer = fakeServer()): Promise<FixtureDriver> {
    return driverOf(await start(server.context));
  }

  const infoLines = (server: FakeServer): string[] => server.log.info.mock.calls.map(([line]) => line);

  /** The lines the child wrote to `stream`, as the server logged them, without the server's prefix. */
  const outputLines = (stream: 'stderr' | 'stdout'): string[] => {
    const prefix = `Plugin '${SLUG}' ${stream}: `;
    const calls = stream === 'stdout' ? logger.log.mock.calls : logger.warn.mock.calls;

    return calls.map(([line]) => line).flatMap((line) => (line.startsWith(prefix) ? [line.slice(prefix.length)] : []));
  };

  /** The pid a fixture that never finishes loading logged, kept so a failed spec leaves no process behind. */
  async function pidOfLoading(server: FakeServer): Promise<number> {
    await waitFor(() => infoLines(server).some((line) => line.startsWith('pid:')), 'the child to say its pid');
    const pid = Number(infoLines(server)[0]?.slice('pid:'.length));
    strayPids.push(pid);

    return pid;
  }

  describe('starting', () => {
    it('loads the plugin with its settings, secrets and identity, and says what its factory built', async () => {
      const server = fakeServer({ greeting: 'hello' });
      server.secrets = { token: 'tok-0123456789' };

      const pluginProcess = await start(server.context);
      const driver = await driverOf(pluginProcess);

      expect(pluginProcess.productKind).toBe('function');
      expect(await driver.call('currentConfig')).toEqual({ greeting: 'hello' });
      expect(await driver.call('currentSecrets')).toEqual({ token: 'tok-0123456789' });
    }, 30_000);

    it('starts the child in the real path of a linked root, the only folder it can read', async () => {
      const pluginProcess = await start(fakeServer().context, { rootDir: path.join(linkDir, 'linked') });
      const driver = await driverOf(pluginProcess);

      expect(await driver.call('cwd')).toBe(rootDir);
    }, 30_000);

    it('loads the plugin as its Server-wide self', async () => {
      const driver = await startedDriver();

      expect(await driver.call('loadActor')).toEqual(serverWideActor('plugin-separate-process'));
    }, 30_000);

    // The server starts a process while it acts for someone: a server admin
    // who enables the plugin, say. What the process then does outside every
    // call is the plugin's own, so none of it may carry that person (#197).
    it('what the process does outside every call carries nothing of whoever started it', async () => {
      const starter: Actor = { kind: 'user', userId: 'user-who-started-it' };
      const server = fakeServer({ mode: 'unit-at-load' });
      const requestedAs: (Actor | undefined)[] = [];
      const loggedAs: (Actor | undefined)[] = [];
      const printedAs: (Actor | undefined)[] = [];
      const heardAs: (Actor | undefined)[] = [];
      server.unitConfig.mockImplementation(async () => {
        requestedAs.push(cls.getStore());

        return {};
      });
      server.log.info.mockImplementation(() => {
        loggedAs.push(cls.getStore());
      });
      logger.log.mockImplementation(() => {
        printedAs.push(cls.getStore());
      });

      const pluginProcess = await cls.run(starter, () => start(server.context));
      const driver = await driverOf(pluginProcess);
      pluginProcess.onPong(() => heardAs.push(cls.getStore()));
      cls.run(starter, () => pluginProcess.ping(7));
      await cls.run(starter, () => driver.call('print', 'a line\n', 1));
      await waitFor(() => heardAs.length === 1 && printedAs.length === 1, 'the pong and the printed line');

      // The load and the request ran as the plugin's Server-wide self, with
      // the server as what caused them. The log frame, the pong and the
      // printed line were handled with nobody in scope, so a restart a pong
      // leads to is nobody's either.
      expect({ loadedAs: await driver.call('loadActor'), requestedAs, loggedAs, heardAs, printedAs }).toEqual({
        loadedAs: serverWideActor('plugin-separate-process'),
        requestedAs: [serverWideActor('plugin-separate-process')],
        loggedAs: [undefined],
        heardAs: [undefined],
        printedAs: [undefined],
      });
    }, 30_000);

    it("fails the load with the plugin's own error when its factory throws, and kills the child", async () => {
      const server = fakeServer({ mode: 'throws' });

      const { error } = (await outcomeOf(start(server.context))) as { error: Error & { code?: unknown } };

      expect(error).toMatchObject({
        name: 'TypeError',
        message: 'the fixture refuses to load',
        code: 'FIXTURE_REFUSED',
      });
    }, 30_000);

    it('fails the load and kills the child when it never reports loaded', async () => {
      const server = fakeServer({ mode: 'never-loads' });
      jest.useFakeTimers(ONLY_TIMEOUTS_FAKED);

      const loading = outcomeOf(start(server.context));
      const pid = await pidOfLoading(server);
      jest.advanceTimersByTime(PLUGIN_PROCESS_LOAD_TIMEOUT_MS - 1);
      await sleep(50);

      expect(isAlive(pid)).toBe(true);

      jest.advanceTimersByTime(1);
      const { error } = (await loading) as { error: unknown };

      expect(error).toBeInstanceOf(PluginProcessLoadTimeoutError);
      expect((error as Error).message).toBe(
        `Plugin '${SLUG}' did not finish loading in its separate process within ${PLUGIN_PROCESS_LOAD_TIMEOUT_MS} ms`,
      );
      await waitFor(() => !isAlive(pid), 'the child to be killed');
    }, 30_000);

    it('aborting start kills the child', async () => {
      const server = fakeServer({ mode: 'never-loads' });
      const controller = new AbortController();
      const reason = new Error('the plugin was dropped while it started');

      const loading = outcomeOf(start(server.context, { signal: controller.signal }));
      const pid = await pidOfLoading(server);
      controller.abort(reason);

      expect(await loading).toEqual({ error: reason });
      await waitFor(() => !isAlive(pid), 'the child to be killed');
    }, 30_000);

    it('starts no child for a signal that has already aborted', async () => {
      const server = fakeServer({ mode: 'never-loads' });
      const reason = new Error('dropped before it started');

      expect(await outcomeOf(start(server.context, { signal: AbortSignal.abort(reason) }))).toEqual({ error: reason });
      await sleep(200);

      expect(infoLines(server)).toEqual([]);
    }, 30_000);

    it('fails the load when the child exits before it has loaded', async () => {
      const { error } = (await outcomeOf(start(fakeServer({ mode: 'exits-at-load' }).context))) as { error: unknown };

      expect(error).toBeInstanceOf(PluginProcessExitedError);
    }, 30_000);

    it('fails the load when the bundle cannot be run, with what Node said of it already in the log', async () => {
      const missing = path.join(rootDir, 'no-such-bundle.cjs');

      const { error } = (await outcomeOf(start(fakeServer().context, { childEntrypoint: missing }))) as {
        error: unknown;
      };

      expect(error).toBeInstanceOf(PluginProcessExitedError);
      expect(outputLines('stderr').join('\n')).toContain('no-such-bundle.cjs');
    }, 30_000);

    // The child answers a frame it can't read with load-failed, whenever it
    // arrives; once the plugin has loaded there is no load left to fail.
    it('ignores a load-failed, or a second loaded, that arrives once the plugin has loaded', async () => {
      const pluginProcess = await start(fakeServer().context);
      const driver = await driverOf(pluginProcess);

      await driver.call('send', { t: 'load-failed', error: { name: 'Error', message: 'too late to fail' } });
      await driver.call('send', { t: 'loaded', productKind: 'object' });

      expect(await driver.call('echo', 'still serving')).toBe('still serving');
      expect(pluginProcess.productKind).toBe('function');
    }, 30_000);
  });

  describe('calls', () => {
    it('answers a call with what the driver returned, a value or nothing', async () => {
      const driver = await startedDriver();

      expect(await driver.answers('echo', { rows: [1, 2], when: new Date('2026-12-08T09:00:00.000Z') })).toEqual([
        { rows: [1, 2], when: new Date('2026-12-08T09:00:00.000Z') },
      ]);
      expect(await driver.answers('nothing')).toEqual([undefined]);
      expect(await driver.answers('count', 3)).toEqual([1, 2, 3]);
    }, 30_000);

    it("a call that fails rejects with the driver's error, its numeric code kept", async () => {
      const driver = await startedDriver();

      const { error } = (await outcomeOf(driver.call('unsupported'))) as { error: unknown };

      expect(error).toMatchObject({ name: 'Error', message: 'the fixture does not search', code: 12 });
    }, 30_000);

    it('each call carries the actor it was made as', async () => {
      const driver = await startedDriver();

      expect(await cls.run(householdActor, () => driver.call('actor'))).toEqual(householdActor);
      expect(await driver.call('actor')).toBeNull();
    }, 30_000);

    it("delivers a call's answers in the scope it was subscribed in", async () => {
      const driver = await startedDriver();
      const seen: (Actor | undefined)[] = [];

      await cls.run(
        householdActor,
        () =>
          new Promise<void>((resolve, reject) => {
            driver.stream('count', 2).subscribe({
              next: () => seen.push(cls.getStore()),
              error: reject,
              complete: () => {
                seen.push(cls.getStore());
                resolve();
              },
            });
          }),
      );

      expect(seen).toEqual([householdActor, householdActor, householdActor]);
    }, 30_000);

    // The bound on a driver call abandons it by unsubscribing (#1355), and the
    // plugin's code must stop in its own process too.
    it('unsubscribing a call sends unsubscribe to the child', async () => {
      const server = fakeServer();
      const driver = await startedDriver(server);
      const ticks: unknown[] = [];

      const subscription = driver.stream('ticks').subscribe((tick) => ticks.push(tick));
      await waitFor(() => ticks.length >= 2, 'the stream to answer');
      subscription.unsubscribe();
      await waitFor(() => infoLines(server).includes('ticks stopped'), 'the child to stop the stream');
      const answered = ticks.length;
      await sleep(60);

      expect(ticks).toHaveLength(answered);
    }, 30_000);

    it('ignores frames for unknown call ids', async () => {
      const driver = await startedDriver();

      expect(await driver.call('send', { t: 'next', id: 424_242, value: 'forged' })).toBe('sent');
      expect(await driver.call('send', { t: 'error', id: 424_242, error: { name: 'Error', message: 'forged' } })).toBe(
        'sent',
      );
      expect(await driver.call('send', { t: 'complete', id: 424_242 })).toBe('sent');

      expect(await driver.call('echo', 'still serving')).toBe('still serving');
      expect(logger.debug.mock.calls.map(([line]) => line).filter((line) => line.includes('424242'))).toHaveLength(3);
      expect(logger.error).not.toHaveBeenCalled();
    }, 30_000);

    it("ignores a frame that isn't the protocol's, saying so once", async () => {
      const driver = await startedDriver();

      await driver.call('send', { t: 'grant', permission: 'all' });
      await driver.call('send', 'not a frame');

      expect(await driver.call('echo', 'still serving')).toBe('still serving');
      expect(logger.warn).toHaveBeenCalledTimes(1);
    }, 30_000);
  });

  describe('what the plugin asks for', () => {
    it("a fetch from the child goes through the server context's http and is counted there with the calling unit (#67)", async () => {
      const server = realServer();
      const body = new TextEncoder().encode('hello from the server').buffer;
      server.secureHttp.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        finalUrl: UPSTREAM,
        redirectCount: 0,
        headers: { 'content-type': 'text/plain' },
        setCookie: [],
        body,
        raw: body,
        durationMs: 3,
      });
      const driver = await startedDriver(server);

      const answer = await cls.run(householdActor, () => driver.call('fetchText', UPSTREAM));

      expect(answer).toEqual({ status: 200, text: 'hello from the server' });
      expect(server.secureHttp.request).toHaveBeenCalledTimes(1);
      expect(server.secureHttp.request).toHaveBeenCalledWith(
        UPSTREAM,
        expect.objectContaining({ method: 'GET', headers: { accept: 'text/plain', 'accept-encoding': 'identity' } }),
      );
      expect(server.recorded).toEqual([
        {
          actor: householdActor,
          sample: expect.objectContaining({
            pluginId: PLUGIN_ID,
            slug: SLUG,
            counter: PluginActivityCounter.OutboundCall,
            label: 'api.example.com',
            failed: false,
          }),
        },
      ]);
    }, 30_000);

    it("a fetch to a host the manifest doesn't declare is refused and counted by the server, never sent", async () => {
      const server = realServer();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      // As the service does: it asks the caller's host rule before anything leaves.
      server.secureHttp.request.mockImplementation(async (url: string, options: SafeHttpRequestOptions) => {
        const { hostname } = new URL(url);
        if (options.allowHost?.(hostname) !== true) {
          throw new HostNotAllowedError(hostname);
        }

        throw new Error('the request would have left the server');
      });
      const driver = await startedDriver(server);

      const answer = await cls.run(householdActor, () => driver.call('fetchOutcome', 'https://elsewhere.example.org/'));

      expect(answer).toMatchObject({
        name: 'PluginOutboundDomainNotDeclaredError',
        code: 'PLUGIN_OUTBOUND_DOMAIN_NOT_DECLARED',
      });
      expect(server.recorded).toEqual([
        {
          actor: householdActor,
          sample: expect.objectContaining({ counter: PluginActivityCounter.Refusal, label: 'undeclared_host' }),
        },
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
    }, 30_000);

    it("hands the server context's http the request as the plugin made it, with a signal of the server's own", async () => {
      const server = fakeServer();
      server.fetch.mockResolvedValue(new Response('ok', { status: 200 }));
      const driver = await startedDriver(server);

      await driver.call('fetchText', UPSTREAM);

      expect(server.fetch).toHaveBeenCalledWith(UPSTREAM, {
        method: 'GET',
        headers: { accept: 'text/plain' },
        body: undefined,
        signal: expect.any(AbortSignal),
      });
    }, 30_000);

    // The contract types GET and POST, but a JavaScript plugin can name any
    // method. In-process it reaches the server's HTTP client as given, and
    // that client decides; a separate process changes nothing of that (#1083).
    it("a fetch with a method the contract's type lacks reaches the server's HTTP client, as it does in-process", async () => {
      const server = realServer();
      const body = new TextEncoder().encode('gone').buffer;
      server.secureHttp.request.mockResolvedValue({
        status: 200,
        statusText: 'OK',
        finalUrl: UPSTREAM,
        redirectCount: 0,
        headers: {},
        setCookie: [],
        body,
        raw: body,
        durationMs: 3,
      });
      const driver = await startedDriver(server);

      expect(await driver.call('fetchWith', UPSTREAM, 'DELETE')).toBe('gone');
      expect(server.secureHttp.request).toHaveBeenCalledWith(UPSTREAM, expect.objectContaining({ method: 'DELETE' }));
    }, 30_000);

    it("a fetch with a method the server's HTTP client has not is refused, never sent", async () => {
      const server = realServer();
      const driver = await startedDriver(server);

      expect(await driver.call('fetchWith', UPSTREAM, 'TRACE')).toMatchObject({ name: 'TypeError' });
      expect(server.secureHttp.request).not.toHaveBeenCalled();
      expect(server.recorded).toEqual([]);
    }, 30_000);

    it("a failed fetch rejects in the plugin with the server's error, by name and code, naming only the host", async () => {
      const server = fakeServer();
      server.fetch.mockRejectedValue(new PluginHttpRequestFailedError(SLUG, 'REQUEST_TIMEOUT', 'api.example.com'));
      const driver = await startedDriver(server);

      expect(await driver.call('fetchOutcome', UPSTREAM)).toEqual({
        name: 'PluginHttpRequestFailedError',
        code: 'REQUEST_TIMEOUT',
        hostname: 'api.example.com',
        message: `Plugin '${SLUG}': the request to 'api.example.com' failed (REQUEST_TIMEOUT)`,
      });
    }, 30_000);

    it("a fetch the plugin aborts stops the server's request, and frees its place for exactly one more", async () => {
      const server = fakeServer();
      const signals: AbortSignal[] = [];
      server.fetch.mockImplementation(
        (_url, request) =>
          new Promise((_resolve, reject) => {
            const signal = request.signal as AbortSignal;
            signals.push(signal);
            signal.addEventListener('abort', () => reject(signal.reason));
          }),
      );
      const driver = await startedDriver(server);
      // Every place but one held by requests that never answer, so the
      // aborted request holds the last.
      const held = driver.stream('fetchMany', UPSTREAM, PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS - 1).subscribe();
      await waitFor(() => signals.length === PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS - 1, 'the held requests');

      expect(await driver.call('abortedFetch', UPSTREAM)).toMatchObject({ name: 'AbortError' });
      await waitFor(
        () => signals[PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS - 1]?.aborted === true,
        "the server's request to stop",
      );

      // Two more: the first takes the place the abort freed, the second finds none.
      expect(await driver.call('fetchMany', UPSTREAM, 2)).toBe('PluginProcessBusyError:PLUGIN_PROCESS_BUSY');
      expect(server.fetch).toHaveBeenCalledTimes(PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS + 1);

      held.unsubscribe();
    }, 30_000);

    // A request the plugin made without a signal of its own would otherwise
    // run on after its call was cancelled, and hold its place until it
    // answered: enough cancelled calls, and the plugin could serve no one (#197).
    it('a call the server stops listening to stops its requests, frees their places, and tells the plugin it ended', async () => {
      const server = fakeServer();
      const signals: AbortSignal[] = [];
      server.fetch.mockImplementation((_url, request) => {
        signals.push(request.signal as AbortSignal);

        return new Promise(() => undefined);
      });
      const driver = await startedDriver(server);
      const ended = (): string[] => infoLines(server).filter((line) => line.startsWith('fetched:'));

      const cancelled = Array.from({ length: PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS }, () =>
        driver.stream('fetchAndLog', UPSTREAM).subscribe(),
      );
      await waitFor(
        () => signals.length === PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS,
        'every request to reach the server',
      );
      for (const subscription of cancelled) {
        subscription.unsubscribe();
      }

      await waitFor(
        () => ended().length === PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS,
        'the plugin to hear each call ended',
      );

      expect(new Set(ended())).toEqual(new Set(['fetched:PluginCallEndedError:PLUGIN_CALL_ENDED']));
      expect(signals.every((signal) => signal.reason instanceof PluginCallEndedError)).toBe(true);

      server.fetch.mockResolvedValueOnce(new Response('after', { status: 200 }));

      expect(await driver.call('fetchText', UPSTREAM)).toEqual({ status: 200, text: 'after' });
    }, 30_000);

    it("config.unit with no call in progress answers the Server unit's settings", async () => {
      const server = fakeServer({ mode: 'unit-at-load' });
      const askedAs: (Actor | undefined)[] = [];
      server.unitConfig.mockImplementation(async () => {
        askedAs.push(cls.getStore());

        return { region: 'the-server-units-own' };
      });

      await start(server.context);

      expect(infoLines(server)).toContain('unit:{"region":"the-server-units-own"}');
      expect(askedAs).toEqual([serverWideActor('plugin-separate-process')]);
      expect(runAsPlugin).toHaveBeenCalledWith('plugin-separate-process', expect.any(Function));
    }, 30_000);

    it('config.unit inside a call is answered for the unit that call was made for', async () => {
      const server = fakeServer();
      const askedAs: (Actor | undefined)[] = [];
      server.unitConfig.mockImplementation(async () => {
        askedAs.push(cls.getStore());

        return { region: 'the-households-own' };
      });
      const driver = await startedDriver(server);

      const answer = await cls.run(householdActor, () => driver.call('unitConfig'));

      expect(answer).toEqual({ region: 'the-households-own' });
      expect(askedAs).toEqual([householdActor]);
    }, 30_000);

    it('a request for an ended call is refused with PluginCallEndedError', async () => {
      const server = fakeServer();
      const driver = await startedDriver(server);

      expect(await cls.run(householdActor, () => driver.call('lateUnit'))).toBe('returned');
      await waitFor(
        () => infoLines(server).some((line) => line.startsWith('late:')),
        'the late request to be answered',
      );

      expect(infoLines(server)).toContain('late:PluginCallEndedError:PLUGIN_CALL_ENDED');
      // Never as the plugin's Server-wide self, nor as anyone else.
      expect(server.unitConfig).not.toHaveBeenCalled();
    }, 30_000);

    it('the 33rd concurrent request is refused with PluginProcessBusyError', async () => {
      const server = fakeServer();
      const answer: ((response: Response) => void)[] = [];
      server.fetch.mockImplementation(() => new Promise((resolve) => answer.push(resolve)));
      const driver = await startedDriver(server);

      const lastOutcome = await driver.call('fetchMany', UPSTREAM, PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS + 1);

      expect(PLUGIN_PROCESS_MAX_IN_FLIGHT_REQUESTS).toBe(32);
      expect(lastOutcome).toBe('PluginProcessBusyError:PLUGIN_PROCESS_BUSY');
      expect(server.fetch).toHaveBeenCalledTimes(32);

      // A request that settles frees its place for the next one.
      answer[0]?.(new Response('first', { status: 200 }));
      await sleep(50);
      server.fetch.mockResolvedValueOnce(new Response('next', { status: 200 }));

      expect(await driver.call('fetchText', UPSTREAM)).toEqual({ status: 200, text: 'next' });
    }, 30_000);

    it.each([
      ['an http.fetch whose request is malformed', { kind: 'http.fetch', args: [UPSTREAM, { headers: 'none' }] }],
      ['a kind the server does not answer', { kind: 'fs.read', args: ['/etc/passwd'] }],
    ])(
      'refuses %s, rather than leave the plugin waiting',
      async (_what, request) => {
        const server = fakeServer();
        const driver = await startedDriver(server);

        const reply = await driver.call('rawReplyTo', { t: 'request', id: 900_001, callId: null, ...request });

        expect(reply).toMatchObject({ t: 'reply', id: 900_001, ok: false, error: { name: 'TypeError' } });
        expect(server.fetch).not.toHaveBeenCalled();
      },
      30_000,
    );
  });

  describe('emits, refusals and logs', () => {
    it("an emit from the child reaches the server's event bus, counted for the calling unit (#67)", async () => {
      const server = realServer();
      const driver = await startedDriver(server);

      expect(await cls.run(householdActor, () => driver.call('emit', DECLARED_EVENT, { sent: 2 }))).toBe('emitted');

      expect(server.emitter.emit).toHaveBeenCalledTimes(1);
      expect(server.emitter.emit).toHaveBeenCalledWith(DECLARED_EVENT, { sent: 2 });
      expect(server.recorded).toEqual([
        {
          actor: householdActor,
          sample: expect.objectContaining({
            counter: PluginActivityCounter.Emit,
            label: DECLARED_EVENT,
            failed: false,
          }),
        },
      ]);
    }, 30_000);

    it('counts an emit the child refused for the unit of the call it came from, and logs its name once (#67)', async () => {
      const server = realServer();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const driver = await startedDriver(server);

      const outcomes = await cls.run(householdActor, async () => [
        await driver.call('emit', UNDECLARED_EVENT, { secret: 1 }),
        await driver.call('emit', UNDECLARED_EVENT, { secret: 2 }),
      ]);
      // A round trip after the refusals, so the server has handled both.
      await driver.call('echo', 'after');

      expect(outcomes).toEqual([
        'PluginEmitNotDeclaredError:PLUGIN_EMIT_NOT_DECLARED',
        'PluginEmitNotDeclaredError:PLUGIN_EMIT_NOT_DECLARED',
      ]);
      expect(server.emitter.emit).not.toHaveBeenCalled();
      expect(server.recorded).toHaveLength(2);
      for (const { actor, sample } of server.recorded) {
        expect(actor).toEqual(householdActor);
        expect(sample).toMatchObject({
          counter: PluginActivityCounter.Refusal,
          label: 'undeclared_emit',
          failed: false,
        });
        // The refused name is the plugin's own string: it is logged, never counted.
        expect(JSON.stringify(sample)).not.toContain(UNDECLARED_EVENT);
      }

      expect(warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(UNDECLARED_EVENT))).toEqual([
        `Refused an emit of plugin '${SLUG}' (undeclared_emit): ${UNDECLARED_EVENT}; logged once`,
      ]);
    }, 30_000);

    it('counts a refusal outside every call for the Server unit', async () => {
      const server = realServer();
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const driver = await startedDriver(server);

      await driver.call('send', { t: 'refusal', kind: 'undeclared_emit', callId: null, event: UNDECLARED_EVENT });
      await driver.call('echo', 'after');

      expect(server.recorded).toEqual([
        {
          actor: serverWideActor('plugin-separate-process'),
          sample: expect.objectContaining({ counter: PluginActivityCounter.Refusal, label: 'undeclared_emit' }),
        },
      ]);
    }, 30_000);

    it('ignores a refusal that names a declared event or an ended call: nothing is emitted or counted', async () => {
      const server = realServer();
      const driver = await startedDriver(server);

      await driver.call('send', { t: 'refusal', kind: 'undeclared_emit', callId: null, event: DECLARED_EVENT });
      await driver.call('send', { t: 'refusal', kind: 'undeclared_emit', callId: 424_242, event: UNDECLARED_EVENT });
      await driver.call('echo', 'after');

      expect(server.emitter.emit).not.toHaveBeenCalled();
      expect(server.recorded).toEqual([]);
    }, 30_000);

    it('refuses and counts an undeclared emit a plugin sends by hand, as the in-process context does (#67)', async () => {
      const server = realServer();
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const driver = await startedDriver(server);

      await driver.call('send', { t: 'emit', callId: null, name: UNDECLARED_EVENT, payload: { forged: true } });
      await driver.call('echo', 'after');

      expect(server.emitter.emit).not.toHaveBeenCalled();
      expect(server.recorded).toEqual([
        {
          actor: serverWideActor('plugin-separate-process'),
          sample: expect.objectContaining({ counter: PluginActivityCounter.Refusal, label: 'undeclared_emit' }),
        },
      ]);
      expect(logger.error).not.toHaveBeenCalled();
    }, 30_000);

    it('drops an emit for a call that has ended, rather than emit it as the Server-wide plugin', async () => {
      const server = fakeServer();
      const driver = await startedDriver(server);

      await driver.call('send', { t: 'emit', callId: 424_242, name: DECLARED_EVENT, payload: 1 });
      await driver.call('echo', 'after');

      expect(server.emit).not.toHaveBeenCalled();
    }, 30_000);

    it("a listener's failure on the server is logged, and the process keeps serving", async () => {
      const server = fakeServer();
      server.emit.mockImplementation(() => {
        throw new Error('a listener threw');
      });
      const driver = await startedDriver(server);

      expect(await driver.call('emit', DECLARED_EVENT, {})).toBe('emitted');
      expect(await driver.call('echo', 'still serving')).toBe('still serving');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('a listener threw'));
    }, 30_000);

    it("sends the plugin's log lines to the server context's logger at their level, cut at 16 KiB", async () => {
      const server = fakeServer();
      const driver = await startedDriver(server);

      for (const level of ['debug', 'info', 'warn', 'error'] as const) {
        await driver.call('log', level, `a line at ${level}`);
      }

      await driver.call('send', { t: 'log', level: 'info', message: 'x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES * 4) });
      await driver.call('echo', 'after');

      expect(server.log.debug).toHaveBeenCalledWith('a line at debug');
      expect(server.log.warn).toHaveBeenCalledWith('a line at warn');
      expect(server.log.error).toHaveBeenCalledWith('a line at error');
      expect(infoLines(server)).toEqual([
        'a line at info',
        'x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES - Buffer.byteLength(TRUNCATED)) + TRUNCATED,
      ]);
    }, 30_000);
  });

  describe('snapshots', () => {
    it("a config refresh reaches the child's config.current", async () => {
      const db = createMockDatabaseService();
      const configService = new PluginConfigService(
        db as unknown as DatabaseService,
        { subscribe: jest.fn() } as unknown as PluginConfigEventsService,
      );
      jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      configService.prime(SLUG, { greeting: 'before' });
      const server = fakeServer();
      Object.defineProperty(server, 'settings', { get: () => configService.snapshotFor(SLUG) });
      const pluginProcess = await start(server.context);
      const driver = await driverOf(pluginProcess);
      // As the process's owner does for its slug.
      configService.onRefreshed((slug) => {
        if (slug === SLUG) {
          pluginProcess.pushSnapshot();
        }
      });

      expect(await driver.call('currentConfig')).toEqual({ greeting: 'before' });

      db.plugin.findUnique.mockResolvedValue({ config: { greeting: 'after' }, uninstalledAt: null } as never);
      await configService.refresh(SLUG);

      expect(await driver.call('currentConfig')).toEqual({ greeting: 'after' });
    }, 30_000);

    it("a pushed snapshot carries the secrets too, so a rotation reaches the child's secrets.current", async () => {
      const server = fakeServer();
      server.secrets = { token: 'tok-before' };
      const pluginProcess = await start(server.context);
      const driver = await driverOf(pluginProcess);

      server.secrets = { token: 'tok-after' };
      pluginProcess.pushSnapshot();

      expect(await driver.call('currentSecrets')).toEqual({ token: 'tok-after' });
    }, 30_000);
  });

  describe('when the child exits', () => {
    it('pending calls fail with PluginProcessExitedError and in-flight fetches abort when the child exits', async () => {
      const server = fakeServer();
      const signals: AbortSignal[] = [];
      server.fetch.mockImplementation((_url, request) => {
        signals.push(request.signal as AbortSignal);

        return new Promise(() => undefined);
      });
      const pluginProcess = await start(server.context);
      const driver = await driverOf(pluginProcess);

      const fetching = outcomeOf(driver.call('fetchAndHang', UPSTREAM));
      const hanging = outcomeOf(driver.call('hang'));
      await waitFor(() => signals.length === 1, 'the fetch to reach the server');
      const exiting = outcomeOf(driver.call('exit', 3));

      expect(await pluginProcess.exited).toEqual({ code: 3, signal: null });
      for (const outcome of [await fetching, await hanging, await exiting]) {
        expect(outcome).toEqual({ error: expect.any(PluginProcessExitedError) });
      }

      expect(signals[0]?.aborted).toBe(true);
      // A call made after the exit fails the same way, and at once.
      expect(await outcomeOf(driver.call('echo', 'too late'))).toEqual({ error: expect.any(PluginProcessExitedError) });
    }, 30_000);

    it("a crash's last stderr line is logged before exited resolves", async () => {
      const pluginProcess = await start(fakeServer().context);
      const driver = await driverOf(pluginProcess);

      const dying = outcomeOf(driver.call('dieAbruptly'));
      const exit = await pluginProcess.exited;

      // Read at once: nothing is still on its way when `exited` resolves.
      expect(outputLines('stderr')).toEqual(['first line', 'last words']);
      expect(exit).toEqual({ code: null, signal: 'SIGKILL' });
      expect(await dying).toEqual({ error: expect.any(PluginProcessExitedError) });
    }, 30_000);

    it('a 1 MiB line without a newline is cut at 16 KiB', async () => {
      const driver = await startedDriver();

      await driver.call('print', 'x', 1024 * 1024);
      await driver.call('print', '\nthe next line\n', 1);
      await waitFor(() => outputLines('stdout').includes('the next line'), 'the next line to be logged');

      const [cut, ...rest] = outputLines('stdout');

      expect(Buffer.byteLength(cut ?? '')).toBe(PLUGIN_PROCESS_MAX_LINE_BYTES);
      expect(cut).toBe('x'.repeat(PLUGIN_PROCESS_MAX_LINE_BYTES - Buffer.byteLength(TRUNCATED)) + TRUNCATED);
      expect(rest).toEqual(['the next line']);
    }, 30_000);

    it('kills a child that closes its channel and stays up', async () => {
      const pluginProcess = await start(fakeServer().context);
      const driver = await driverOf(pluginProcess);

      const leaving = outcomeOf(driver.call('leaveChannel'));

      expect(await pluginProcess.exited).toEqual({ code: null, signal: 'SIGKILL' });
      expect(await leaving).toEqual({ error: expect.any(PluginProcessExitedError) });
    }, 30_000);

    // Node hands on nothing of a process that has exited. Should a frame
    // arrive all the same, nothing is done for a plugin that isn't running.
    it('ignores a frame that arrives once the process has exited', async () => {
      const fork = jest.spyOn(childProcess, 'fork');
      const server = fakeServer();
      const pluginProcess = await start(server.context);
      const child = fork.mock.results[0]?.value as ChildProcess;
      pluginProcess.kill();
      await pluginProcess.exited;
      runAsPlugin.mockClear();

      const fetchInit = { method: 'GET', headers: [], body: undefined };
      child.emit('message', { t: 'request', id: 1, callId: null, kind: 'http.fetch', args: [UPSTREAM, fetchInit] });
      child.emit('message', { t: 'request', id: 2, callId: null, kind: 'config.unit', args: [] });
      child.emit('message', { t: 'emit', callId: null, name: DECLARED_EVENT, payload: {} });
      child.emit('message', { t: 'refusal', callId: null, kind: 'undeclared_emit', event: UNDECLARED_EVENT });
      child.emit('message', { t: 'log', level: 'info', message: 'after the exit' });
      await sleep(50);

      expect(server.fetch).not.toHaveBeenCalled();
      expect(server.unitConfig).not.toHaveBeenCalled();
      expect(server.emit).not.toHaveBeenCalled();
      expect(server.log.info).not.toHaveBeenCalled();
      expect(runAsPlugin).not.toHaveBeenCalled();
    }, 30_000);

    it('says so in the log when the child exits without being asked to', async () => {
      const pluginProcess = await start(fakeServer().context);
      const driver = await driverOf(pluginProcess);

      void outcomeOf(driver.call('exit', 3));
      await pluginProcess.exited;

      expect(logger.warn).toHaveBeenCalledWith(
        `Plugin '${SLUG}': its separate process exited without being asked to (code 3, signal none)`,
      );
    }, 30_000);
  });

  describe('disposing, killing and pinging', () => {
    it("dispose runs the plugin's dispose hooks, and resolves once the child has exited", async () => {
      const server = fakeServer();
      const pluginProcess = await start(server.context);
      await driverOf(pluginProcess);

      await pluginProcess.dispose();

      expect(await pluginProcess.exited).toEqual({ code: 0, signal: null });
      expect(infoLines(server)).toEqual(['driver disposed', 'product disposed']);
      expect(logger.warn).not.toHaveBeenCalled();
    }, 30_000);

    it('dispose is one disposal however often it is asked for, and never rejects after the exit', async () => {
      const server = fakeServer();
      const pluginProcess = await start(server.context);

      const disposals = [pluginProcess.dispose(), pluginProcess.dispose()];

      expect(disposals[0]).toBe(disposals[1]);
      await Promise.all(disposals);
      await expect(pluginProcess.dispose()).resolves.toBeUndefined();
      expect(infoLines(server)).toEqual(['product disposed']);
    }, 30_000);

    it('kills a child that has not exited within the dispose bound and its margin', async () => {
      const pluginProcess = await start(fakeServer().context);
      const driver = await driverOf(pluginProcess);
      const pid = (await driver.call('pid')) as number;
      strayPids.push(pid);
      jest.useFakeTimers(ONLY_TIMEOUTS_FAKED);

      // The child never reads the dispose frame: its plugin holds the event loop.
      void outcomeOf(driver.call('spin'));
      const disposing = pluginProcess.dispose();
      jest.advanceTimersByTime(PLUGIN_DISPOSE_TIMEOUT_MS + PLUGIN_PROCESS_EXIT_MARGIN_MS - 1);
      await sleep(50);

      expect(isAlive(pid)).toBe(true);

      jest.advanceTimersByTime(1);
      await disposing;

      expect(await pluginProcess.exited).toEqual({ code: null, signal: 'SIGKILL' });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('did not exit'));
    }, 30_000);

    it('kill ends the child at once, and its exit is not reported as unasked for', async () => {
      const pluginProcess = await start(fakeServer().context);

      pluginProcess.kill();

      expect(await pluginProcess.exited).toEqual({ code: null, signal: 'SIGKILL' });
      expect(logger.warn).not.toHaveBeenCalled();
    }, 30_000);

    it('tells onPong listeners of each pong until they leave', async () => {
      const pluginProcess = await start(fakeServer().context);
      const driver = await driverOf(pluginProcess);
      const pongs: number[] = [];
      const leave = pluginProcess.onPong((seq) => pongs.push(seq));

      pluginProcess.ping(1);
      pluginProcess.ping(2);
      await driver.call('echo', 'after');
      leave();
      pluginProcess.ping(3);
      await driver.call('echo', 'after');

      expect(pongs).toEqual([1, 2]);
    }, 30_000);
  });
});
