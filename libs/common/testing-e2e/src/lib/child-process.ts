import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Launch and stop for the application bundles the e2e suites run as child
 * processes: in `api-e2e`, the API from `global-setup` and the worker from
 * specs that opt into one (`useWorker`); in each gateway e2e app, the gateway.
 * All follow one contract, so it lives here once:
 *
 * - Output is always piped, never inherited, and the last lines are kept so a
 *   child that dies during boot can be diagnosed from its own logs. With
 *   `BGE_E2E_VERBOSE` each chunk is also teed to the parent as it arrives, which
 *   is how CI, which runs verbose (#259), shows the child's full output.
 * - Readiness is polled against a caller-supplied probe, and a child that exits
 *   before the probe passes is reported as a boot failure, not a timeout.
 * - A child that listens is given a free port, and launched again on a fresh
 *   one if another process takes that port first (`launchOnFreePort`).
 * - Stopping is SIGTERM first, SIGKILL after a grace period.
 *
 * This module also ships as `@bge/testing-e2e/child-process`, for Jest's
 * global setup and teardown. Jest loads those with Node's own resolver, which
 * cannot follow a `.js` specifier to its `.ts` source, so this file imports
 * Node built-ins only.
 */

/** libs/common/testing-e2e/src/lib → workspace root. */
export const WORKSPACE_ROOT = path.join(__dirname, '..', '..', '..', '..', '..');

/** Set to `true` to stream every child's output to the runner as it arrives. */
export const E2E_VERBOSE_VAR = 'BGE_E2E_VERBOSE';

const OUTPUT_TAIL_LINES = 120;
const SIGTERM_GRACE_MS = 10_000;

/** How long an ended child's pipes get to finish before its output is taken without the rest. */
const OUTPUT_DRAIN_MS = 1_000;

/**
 * Fails fast, naming the build target, when a bundle is missing. A child
 * spawned on a missing file exits at once with a module-not-found error that
 * says nothing about which Nx dependency was skipped.
 */
export function requireBundle(label: string, bundle: string, buildTarget: string): void {
  if (!fs.existsSync(bundle)) {
    throw new Error(
      `${label} bundle not found at ${bundle}. The suite's Nx target depends on '${buildTarget}' — ` +
        `run the suite through that target (or run '${buildTarget}' first).`,
    );
  }
}

export interface ChildLaunch {
  readonly bundle: string;

  /**
   * The child's working directory, the workspace root unless given. An app
   * reads `.env` from there, and fills even a variable set to `''` from it,
   * so a launch that has to control the child's whole environment names a
   * directory without one.
   */
  readonly cwd?: string;

  /** Appended to a timeout: what the probe was still waiting for, and why it might never arrive. */
  describeWait?(): string;

  readonly env: NodeJS.ProcessEnv;

  /**
   * Resolves true once the child is ready. A probe that cannot tell yet (the
   * server is not listening) returns false; a probe that THROWS is reporting
   * that readiness can never be observed, and the launch fails with its message.
   */
  isReady(): Promise<boolean>;

  /** How the child is named in log lines and failure messages. */
  readonly label: string;

  /**
   * Called with every line the child writes, to stdout or stderr, from its
   * first line on, readiness or not, for as long as it runs. The launch keeps
   * only the last lines, for a boot failure; a spec that checks what a child
   * logged, such as that no secret value reached it, needs them all (#1084).
   */
  readonly onLine?: (line: string) => void;

  readonly pollMs: number;
  readonly timeoutMs: number;
  readonly verbose: boolean;
}

export type ChildLaunchOutcome =
  | {
      readonly child: ChildProcess;
      readonly kind: 'ready';

      /** Kept current for the child's lifetime, for callers that report a later exit. */
      readonly outputTail: readonly string[];
    }
  | {
      readonly child: ChildProcess;
      readonly failure: string;
      readonly kind: 'exited' | 'failed';

      /** The captured output, for callers that classify a boot failure by it. */
      readonly outputTail: readonly string[];
    };

/** A reason followed by the child's output, or a pointer to it when it was streamed. */
export function withChildOutput(reason: string, verbose: boolean, outputTail: readonly string[]): string {
  const logs = verbose ? '(logs were streamed above)' : `Last output:\n${outputTail.join('\n')}`;
  return `${reason}\n${logs}`;
}

/**
 * Resolves with `promise`, or with `fallback` once `ms` has passed, whichever
 * comes first. The timer is cleared either way, so a settled race leaves
 * nothing holding the event loop open.
 */
async function settleWithin<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Splits one output stream into lines, whole, however its chunks fall: a
 * pipe can cut a line, or a multi-byte character, between two chunks. Empty
 * lines are dropped. What is left unterminated when the stream ends is a line
 * too.
 */
class OutputLines {
  private readonly decoder = new StringDecoder('utf8');
  private partial = '';

  constructor(private readonly onLine: (line: string) => void) {}

  end(): void {
    this.split(`${this.decoder.end()}\n`);
  }

  push(chunk: Buffer): void {
    this.split(this.decoder.write(chunk));
  }

  private split(text: string): void {
    const pieces = `${this.partial}${text}`.split('\n');
    this.partial = pieces.pop() ?? '';

    for (const line of pieces) {
      if (line.length > 0) {
        this.onLine(line);
      }
    }
  }
}

/**
 * Spawns `node <bundle>` and polls `isReady` until it passes, the child exits,
 * or the deadline lapses. An exit seen while a probe is out outranks what the
 * probe then answers. A probe that never settles counts as not ready, so
 * it cannot hold the launch past its deadline. A child still running when the
 * launch fails is SIGKILLed, and waited for, before this returns, so a failed
 * outcome never leaves a process behind.
 */
export async function launchChild(launch: ChildLaunch): Promise<ChildLaunchOutcome> {
  const { label, verbose } = launch;

  const child = spawn(process.execPath, [launch.bundle], {
    cwd: launch.cwd ?? WORKSPACE_ROOT,
    env: launch.env,
    // Always piped, never inherited: `launchOnFreePort` classifies a boot
    // failure by scanning this output for EADDRINUSE, and inherited stdio
    // would leave nothing to scan — making verbose runs the flaky ones.
    // Verbose mode tees each chunk through to the parent instead, so logs
    // still stream live.
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const outputTail: string[] = [];
  const keep = (line: string): void => {
    outputTail.push(line);
    if (outputTail.length > OUTPUT_TAIL_LINES) {
      outputTail.shift();
    }

    launch.onLine?.(line);
  };

  const capture = (stream: NodeJS.ReadableStream | null, sink: NodeJS.WriteStream): void => {
    const lines = new OutputLines(keep);
    stream?.on('data', (chunk: Buffer) => {
      if (verbose) {
        sink.write(chunk);
      }

      lines.push(chunk);
    });
    stream?.on('end', () => lines.end());
  };

  capture(child.stdout, process.stdout);
  capture(child.stderr, process.stderr);

  let exited = false;
  child.once('exit', () => {
    exited = true;
  });

  // 'close' comes after 'exit', once the child's pipes have closed, so it marks
  // the point where its last output has been read. Any process the child
  // started can hold the pipes open past that, which is why it is only ever
  // awaited with a bound.
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));

  // A spawn that fails (EAGAIN, ENOMEM) emits 'error', and an EventEmitter
  // with no listener for it throws instead, past everything below.
  let spawnError: Error | undefined;
  child.once('error', (error) => {
    spawnError = error;
    exited = true;
  });

  const fail = async (kind: 'exited' | 'failed', reason: string): Promise<ChildLaunchOutcome> => {
    if (!exited) {
      child.kill('SIGKILL');
    }

    // Awaited in both cases. After a SIGKILL, so the child is gone when this
    // returns. After an exit, so the report carries the final lines, which
    // 'exit' does not wait for. For a child on a free port, those include the
    // EADDRINUSE that `launchOnFreePort` retries on.
    await settleWithin(closed, OUTPUT_DRAIN_MS, undefined);

    return { kind, child, failure: withChildOutput(reason, verbose, outputTail), outputTail };
  };

  const deadline = Date.now() + launch.timeoutMs;
  for (;;) {
    if (exited) {
      return fail(
        'exited',
        spawnError
          ? `${label} process could not be started: ${spawnError.message}`
          : `${label} process exited during boot (code ${String(child.exitCode)})`,
      );
    }

    const probe = await settleWithin(launch.isReady(), Math.max(deadline - Date.now(), 0), false).then(
      (ready) => ({ ready }),
      (error: unknown) => ({ error }),
    );

    // The child died while the probe was out. Reported at the top of the loop
    // as the exit it is, whatever the probe answered: a probe can pass for a
    // child that has just died (CLIENT LIST lists a worker's connections until
    // Redis reads their close). Nor is it the timeout the check below would
    // call it.
    if (exited) {
      continue;
    }

    if ('error' in probe) {
      const { error } = probe;
      return fail(
        'failed',
        `${label} readiness probe failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (probe.ready) {
      return { kind: 'ready', child, outputTail };
    }

    if (Date.now() >= deadline) {
      const waitingOn = launch.describeWait ? ` — ${launch.describeWait()}` : '';
      return fail('failed', `${label} did not become ready within ${launch.timeoutMs}ms${waitingOn}`);
    }

    await delay(launch.pollMs);
  }
}

/** How many ports {@link launchOnFreePort} tries before a lost port is the failure. */
const PORT_ATTEMPTS = 3;

/**
 * Grabs an OS-assigned free port, then releases it for a child to bind.
 * Inherently racy (probe-then-bind): another process can claim the port in
 * the gap. {@link launchOnFreePort} compensates for that; any other caller
 * either retries on a lost port or accepts that it fails, rarely.
 */
export function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      // A TCP server that is listening always reports an AddressInfo.
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Launches a child on a port from {@link getFreePort}, and launches it again
 * on a fresh port when it loses that one in the probe-then-bind gap, up to
 * {@link PORT_ATTEMPTS} ports. Every other failure is final and thrown, with
 * the launch's failure report: the reason, then the child's output or, when
 * verbose, a pointer to where it streamed.
 *
 * A lost port is recognised by EADDRINUSE in the child's output, because
 * Node surfaces the bind error only in the child's own stderr. The parent
 * sees a plain non-zero exit.
 *
 * `launch` may be async, so a child that binds a second port, as the api's
 * operational port does (#1511), takes a fresh one on each attempt too.
 */
export async function launchOnFreePort(
  launch: (port: number) => ChildLaunch | Promise<ChildLaunch>,
): Promise<{ readonly child: ChildProcess; readonly port: number }> {
  for (let attempt = 1; ; attempt += 1) {
    const port = await getFreePort();
    const config = await launch(port);
    const outcome = await launchChild(config);

    if (outcome.kind === 'ready') {
      return { child: outcome.child, port };
    }

    const lostPortLine =
      outcome.kind === 'exited' ? outcome.outputTail.find((line) => line.includes('EADDRINUSE')) : undefined;
    if (lostPortLine !== undefined && attempt < PORT_ATTEMPTS) {
      // The child's own error names the address it lost, which may be a second
      // port its launch chose (#1511), not `port`.
      console.warn(
        `[e2e] ${config.label} lost a port on launch attempt ${attempt}/${PORT_ATTEMPTS} (${describeLostPort(lostPortLine)}), retrying on a fresh port...`,
      );
      continue;
    }

    throw new Error(outcome.failure);
  }
}

/** The child's `EADDRINUSE: address already in use <address>`, cut out of a plain or JSON log line. */
function describeLostPort(line: string): string {
  return /EADDRINUSE[^"\\\n]*/.exec(line)?.[0].trim() ?? 'EADDRINUSE';
}

/**
 * SIGTERM first — every app launched here registers graceful shutdown
 * handlers and should exit cleanly — with a SIGKILL fallback so a wedged
 * process can't hang the suite forever.
 *
 * Returns once the child's last output has been read too, so a spec that
 * stops a child and then checks what it logged has every line (#1084), even if
 * the child had already exited by itself. That wait is bounded, since a
 * process the child started can hold the pipes open.
 */
export async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child) {
    return;
  }

  const closed = untilOutputCloses(child);

  if (!hasExited(child)) {
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));

    child.kill('SIGTERM');
    await settleWithin(exited, SIGTERM_GRACE_MS, undefined);

    if (!hasExited(child)) {
      child.kill('SIGKILL');
      await exited;
    }
  }

  await settleWithin(closed, OUTPUT_DRAIN_MS, undefined);
}

const hasExited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

/** Resolves once the child's pipes have closed, at once if they already have: 'close' doesn't come twice. */
function untilOutputCloses(child: ChildProcess): Promise<void> {
  const open = [child.stdout, child.stderr].some((stream) => stream !== null && !stream.closed);

  return open ? new Promise((resolve) => child.once('close', () => resolve())) : Promise.resolve();
}

/**
 * Best-effort orphan guard: SIGKILLs the child on any normal or thrown exit of
 * THIS process. It no-ops once the child has stopped. It cannot cover a
 * SIGKILLed parent, since there is no portable parent-death signal.
 *
 * `globalSetup` only. A spec file sees Jest's copy of `process`, whose event
 * emitter is its own, so the real process's `exit` never reaches a listener
 * registered there. `useWorker` relies on its `afterAll` instead, and on the
 * shared process group for Ctrl-C.
 */
export function killOnExit(child: ChildProcess): void {
  process.once('exit', () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
  });
}
