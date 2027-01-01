// The subpath, not the package root: `global-setup` imports this module, and
// Jest loads it with Node's resolver, which cannot follow the root's `.js`
// specifiers to their `.ts` sources.
import {
  E2E_VERBOSE_VAR,
  getFreePort,
  launchOnFreePort,
  requireBundle,
  WORKSPACE_ROOT,
} from '@bge/testing-e2e/child-process';
import type { ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { apiEnvOverrides } from './e2e-env';

/** The deployable artifact under test — built by the e2e target's `api:build` dependency. */
const API_BUNDLE = path.join(WORKSPACE_ROOT, 'apps', 'api', 'dist', 'main.js');

const READINESS_TIMEOUT_MS = 90_000;
const READINESS_POLL_MS = 250;

export interface LaunchedApi {
  readonly baseUrl: string;
  readonly child: ChildProcess;

  /** Where the same server answers its operational routes (#1511). */
  readonly operationalUrl: string;
}

const apiBaseUrl = (port: number): string => `http://127.0.0.1:${port}`;

/** Whether `url` answers 200 yet; a refused connection is "not yet", not a failure. */
async function answersOk(url: string): Promise<boolean> {
  try {
    const response = await fetch(url);
    return response.status === 200;
  } catch {
    // Not listening yet — keep polling.
    return false;
  }
}

/**
 * Launches the built API bundle as a real child process — the same
 * `node apps/api/dist/main.js` the `serve` target and the Docker image run —
 * and gates on `/health/ready` so the suite only starts once Postgres and
 * Redis are actually wired. The suite is black-box: the test process never
 * imports application code, it only speaks HTTP to this server.
 *
 * Output is captured and replayed on failure (or streamed live with
 * `BGE_E2E_VERBOSE`), because a server that dies during boot is useless to
 * debug without its logs. A port lost before the API could bind it is
 * retried on a fresh one (`launchOnFreePort`).
 *
 * The API binds a second port, for its operational routes (#1511). It takes a
 * fresh one on each attempt, never the public port, which the API would refuse
 * at boot. The API binds it before the public one and exits if it can't, so
 * the public port answering means it is up. Readiness checks both anyway.
 *
 * `onLine` gets every line the API logs, from its first, for a spec that reads
 * what it says at startup (#1020).
 */
export async function launchApi(
  env: NodeJS.ProcessEnv,
  mediaRoot: string,
  pluginsRoot: string,
  onLine?: (line: string) => void,
): Promise<LaunchedApi> {
  requireBundle('API', API_BUNDLE, '@boardgamesempire/api:build');

  const verbose = env[E2E_VERBOSE_VAR] === 'true';
  let operationalPort = 0;

  const { child, port } = await launchOnFreePort(async (port) => {
    do {
      operationalPort = await getFreePort();
    } while (operationalPort === port);

    const baseUrl = apiBaseUrl(port);
    const operationalUrl = apiBaseUrl(operationalPort);
    console.log(`[e2e] launching API (${API_BUNDLE}) on ${baseUrl}, operational routes on ${operationalUrl}...`);

    return {
      label: 'API',
      bundle: API_BUNDLE,
      env: { ...env, ...apiEnvOverrides({ baseUrl, mediaRoot, operationalPort, pluginsRoot, port }) },
      verbose,
      onLine,
      isReady: async () =>
        (await answersOk(`${baseUrl}/health/ready`)) && (await answersOk(`${operationalUrl}/health/live`)),
      timeoutMs: READINESS_TIMEOUT_MS,
      pollMs: READINESS_POLL_MS,
    };
  });

  return { child, baseUrl: apiBaseUrl(port), operationalUrl: apiBaseUrl(operationalPort) };
}
