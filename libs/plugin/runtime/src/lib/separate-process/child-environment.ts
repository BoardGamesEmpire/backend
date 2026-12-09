import type { ForkOptions } from 'node:child_process';

/**
 * The only environment variables a plugin's separate process starts with
 * (#197): what Node and the platform need to behave as the server does, and
 * nothing the server keeps for itself. The list is what gets through, so a
 * variable the server gains later (a database URL, a key) stays behind
 * without anyone remembering to take it out. `NODE_OPTIONS` is never one of
 * them: it would hand the child flags the server never chose for it.
 */
export const CHILD_ENVIRONMENT_ALLOWLIST = ['NODE_ENV', 'TZ', 'LANG', 'LC_ALL'] as const;

/**
 * The environment of a plugin's separate process, built from `env` by the
 * allowlist: a new record holding each allowlisted variable that is set
 * (#197).
 */
export function childEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const environment: Record<string, string> = {};

  for (const name of CHILD_ENVIRONMENT_ALLOWLIST) {
    const value = env[name];
    if (value !== undefined) {
      environment[name] = value;
    }
  }

  return environment;
}

/**
 * How the server forks a plugin's separate process (#197). `realRootDir` is
 * the real path of the plugin's artifact directory: the child starts in it,
 * and it is the one folder Node's permission model lets the child read. No
 * other `--allow-*` flag is ever passed, so Node refuses the child a file
 * write, a socket, a process of its own and a native addon.
 *
 * `maxOldSpaceMb` caps the child's heap, so a plugin that leaks ends its own
 * process, not the server's. Messages cross as the structured clone
 * (`'advanced'`), and the child's stdout and stderr come back as pipes the
 * server logs line by line; it has no stdin.
 *
 * A root whose path holds a `*` is refused: Node reads one in
 * `--allow-fs-read` as a wildcard, which would open more than the one
 * folder. The boot already refuses a plugins root that holds one
 * (`PluginsRootWildcardError`), so this only backs that check up.
 */
export function childForkOptions(realRootDir: string, maxOldSpaceMb: number): ForkOptions {
  if (realRootDir.includes('*')) {
    throw new Error(
      "A plugin's separate process can't be given an artifact directory whose path holds a '*': " +
        "Node's permission model would read it as a wildcard",
    );
  }

  return {
    cwd: realRootDir,
    execArgv: ['--permission', `--allow-fs-read=${realRootDir}`, `--max-old-space-size=${maxOldSpaceMb}`],
    env: childEnvironment(process.env),
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  };
}
