import type { ChildProcess } from 'node:child_process';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SEPARATE_PROCESS_MIN_NODE_MAJOR, separateProcessRuntimeFault } from '../../execution/execution-mode';
import type { ChildMessage, HostMessage } from '../protocol';
import { PROTOCOL_VERSION } from '../protocol';
import { buildPluginChild } from '../testing/build-child';

/**
 * The plugin's separate process as the server starts it (#197): the real
 * bundle, forked with the exact options the server uses, loading a probe
 * plugin from an artifact directory whose root holds its package.json. The
 * probe tries what the permission flags take away and logs what it got.
 */

const runtimeFault = separateProcessRuntimeFault(process.versions.node);
const describeOnSupportedNode = runtimeFault === null ? describe : describe.skip;

if (runtimeFault !== null) {
  // Printed, so a run below the supported major says why these didn't run.
  // Straight to stderr: Jest drops the console output of a file whose tests
  // all skip.
  process.stderr.write(
    `Skipping the plugin child's fork specs (#197): they need Node.js ${SEPARATE_PROCESS_MIN_NODE_MAJOR} ` +
      `or later, and this is ${process.version}\n`,
  );
}

const MAX_OLD_SPACE_MB = 256;

/** The variables the server passes a plugin's process; the rest of its environment stays behind (#197). */
const ALLOWLISTED_ENVIRONMENT = ['NODE_ENV', 'TZ', 'LANG', 'LC_ALL'] as const;

/** macOS adds this to every process's environment, whatever the parent passed. */
const PLATFORM_ADDED_ENVIRONMENT = new Set(['__CF_USER_TEXT_ENCODING']);

const FRAME_WAIT_MS = 15_000;

const PROBE_ENTRYPOINT = `
import { runProbe } from './probes.js';

export default async (context) => {
  const settings = context.config.current();
  if (settings.probe !== undefined) {
    context.logger.info(JSON.stringify(await runProbe(settings)));
  }

  return () => ({});
};
`;

const PROBES = `
import childProcess from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import { Worker } from 'node:worker_threads';

// fetch puts the reason on its error's cause.
const codeOf = (err) => err?.code ?? err?.cause?.code ?? String(err);

const outcomeOf = async (attempt) => {
  try {
    await attempt();
    return 'allowed';
  } catch (err) {
    return codeOf(err);
  }
};

const settled = (emitter, event) =>
  new Promise((resolve, reject) => {
    emitter.once('error', reject);
    emitter.once(event, resolve);
  });

const ATTEMPTS = {
  network: ({ port }) => ({
    tcp: () => settled(net.connect(port, '127.0.0.1'), 'connect'),
    fetch: () => fetch('http://127.0.0.1:' + port + '/'),
    dns: () => dns.promises.lookup('localhost'),
    // Without a host: given one, Node throws the refusal from a later tick, past any catch.
    listen: () => settled(net.createServer().listen(0), 'listening'),
  }),
  host: ({ outsideFile }) => ({
    readOutside: () => fs.promises.readFile(outsideFile, 'utf8'),
    writeInside: () => fs.promises.writeFile(new URL('./written.txt', import.meta.url), 'x'),
    writeOutside: () => fs.promises.writeFile(outsideFile + '.written', 'x'),
    spawn: () => settled(childProcess.spawn(process.execPath, ['--version']), 'spawn'),
    worker: () => settled(new Worker('', { eval: true }), 'online'),
  }),
};

export const runProbe = async (settings) => {
  if (settings.probe === 'environment') {
    return Object.keys(process.env);
  }

  const outcomes = {};
  for (const [name, attempt] of Object.entries(ATTEMPTS[settings.probe](settings))) {
    outcomes[name] = await outcomeOf(attempt);
  }

  return outcomes;
};
`;

interface Exit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** One forked child and what it has sent so far. */
class ForkedChild {
  readonly exited: Promise<Exit>;
  readonly frames: ChildMessage[] = [];
  private stderr = '';

  constructor(readonly process: ChildProcess) {
    process.on('message', (frame: ChildMessage) => this.frames.push(frame));
    process.stderr?.on('data', (chunk: Buffer) => {
      this.stderr += chunk.toString('utf8');
    });
    this.exited = new Promise((resolve) => process.once('exit', (code, signal) => resolve({ code, signal })));
  }

  send(message: HostMessage): void {
    this.process.send(message);
  }

  /** The first frame tagged `t`, waiting for it; fails with the child's stderr if it exits or takes too long. */
  async frame(t: ChildMessage['t']): Promise<ChildMessage> {
    const deadline = Date.now() + FRAME_WAIT_MS;
    while (Date.now() < deadline) {
      const found = this.frames.find((frame) => frame.t === t);
      if (found !== undefined) {
        return found;
      }

      if (this.process.exitCode !== null || this.process.signalCode !== null) {
        break;
      }

      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    throw new Error(`No '${t}' frame; got ${JSON.stringify(this.frames)}; stderr: ${this.stderr}`);
  }

  /** What the probe logged, parsed. */
  async probeOutcome(): Promise<unknown> {
    const frame = await this.frame('log');

    return frame.t === 'log' ? JSON.parse(frame.message) : undefined;
  }
}

describeOnSupportedNode('the plugin child under the permission flags (#197)', () => {
  let childEntrypoint: string;
  let rootDir: string;
  let outsideDir: string;
  let outsideFile: string;
  let server: Server;
  let port: number;
  const forked: ForkedChild[] = [];

  beforeAll(async () => {
    childEntrypoint = buildPluginChild();
    // A `"type": "module"` package.json above the bundle, as a build output
    // folder can hold: named `.cjs`, the bundle still loads as CommonJS.
    writeFileSync(path.join(path.dirname(childEntrypoint), 'package.json'), JSON.stringify({ type: 'module' }));

    // A temp folder's path can run through a symlink (/var on macOS); the
    // server grants its real path, as it does an artifact's.
    rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bge-probe-plugin-')));
    mkdirSync(path.join(rootDir, 'dist'));
    writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({ name: 'probe', type: 'module' }));
    writeFileSync(path.join(rootDir, 'dist', 'index.js'), PROBE_ENTRYPOINT);
    writeFileSync(path.join(rootDir, 'dist', 'probes.js'), PROBES);

    outsideDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bge-probe-outside-')));
    outsideFile = path.join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'not for plugins');

    // Something listening, so a refused connection is the permission's doing.
    server = createServer((_request, response) => response.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  }, 60_000);

  afterEach(async () => {
    for (const child of forked.splice(0)) {
      if (child.process.exitCode === null && child.process.signalCode === null) {
        child.process.kill('SIGKILL');
        await child.exited;
      }
    }
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const dir of [path.dirname(childEntrypoint), rootDir, outsideDir]) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /** Forks the bundle with the options the server forks with, and sends it `load`. */
  function forkAndLoad(settings: Record<string, unknown>): ForkedChild {
    const child = new ForkedChild(
      fork(childEntrypoint, [], {
        cwd: rootDir,
        execArgv: ['--permission', `--allow-fs-read=${rootDir}`, `--max-old-space-size=${MAX_OLD_SPACE_MB}`],
        env: allowlistedEnvironment(process.env),
        serialization: 'advanced',
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      }),
    );
    forked.push(child);
    child.send({
      t: 'load',
      v: PROTOCOL_VERSION,
      entrypoint: path.join(rootDir, 'dist', 'index.js'),
      identity: { pluginId: 'plg_probe', slug: 'probe' },
      actor: null,
      config: settings,
      emits: [],
      secrets: {},
    });

    return child;
  }

  it('cannot open a TCP socket, fetch, resolve DNS or listen (#197)', async () => {
    const child = forkAndLoad({ probe: 'network', port });

    expect(await child.probeOutcome()).toEqual({
      tcp: 'ERR_ACCESS_DENIED',
      fetch: 'ERR_ACCESS_DENIED',
      dns: 'ERR_ACCESS_DENIED',
      listen: 'ERR_ACCESS_DENIED',
    });
  }, 30_000);

  it('cannot read a file outside its folder, write anywhere, spawn a process or start a worker', async () => {
    const child = forkAndLoad({ probe: 'host', outsideFile });

    expect(await child.probeOutcome()).toEqual({
      readOutside: 'ERR_ACCESS_DENIED',
      writeInside: 'ERR_ACCESS_DENIED',
      writeOutside: 'ERR_ACCESS_DENIED',
      spawn: 'ERR_ACCESS_DENIED',
      worker: 'ERR_ACCESS_DENIED',
    });
  }, 30_000);

  it('sees only the allowlisted environment: no DATABASE_URL, REDIS_URL or NODE_OPTIONS', async () => {
    const serverOnly = {
      DATABASE_URL: 'postgresql://server:secret@127.0.0.1:5432/bge',
      REDIS_URL: 'redis://127.0.0.1:6379',
      NODE_OPTIONS: '--max-old-space-size=4096',
    };
    const before = Object.fromEntries(Object.keys(serverOnly).map((name) => [name, process.env[name]]));
    Object.assign(process.env, serverOnly);

    let child: ForkedChild;
    try {
      child = forkAndLoad({ probe: 'environment' });
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }

    const names = await child.probeOutcome();

    expect(Array.isArray(names)).toBe(true);
    expect((names as string[]).filter((name) => !PLATFORM_ADDED_ENVIRONMENT.has(name)).sort()).toEqual(
      ALLOWLISTED_ENVIRONMENT.filter((name) => process.env[name] !== undefined).sort(),
    );
    expect(names).not.toContain('DATABASE_URL');
    expect(names).not.toContain('REDIS_URL');
    expect(names).not.toContain('NODE_OPTIONS');
  }, 30_000);

  it('loads a .js entrypoint whose package.json sits at the artifact root', async () => {
    const child = forkAndLoad({});

    expect(await child.frame('loaded')).toEqual({ t: 'loaded', productKind: 'function' });
  }, 30_000);

  it('exits when the IPC channel closes', async () => {
    const child = forkAndLoad({});
    await child.frame('loaded');

    child.process.disconnect();

    await expect(child.exited).resolves.toEqual({ code: 0, signal: null });
  }, 30_000);
});

/** The allowlisted variables `env` holds, and nothing else (#197). */
function allowlistedEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const name of ALLOWLISTED_ENVIRONMENT) {
    const value = env[name];
    if (value !== undefined) {
      kept[name] = value;
    }
  }

  return kept;
}
