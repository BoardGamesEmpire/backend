import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Runs work in the scope this module loaded in, which is the server's
 * startup: no request, job or call exists yet, so nobody's actor is in scope
 * there (#197).
 *
 * A plugin's separate process is first started while the server acts for
 * someone, the boot's own system actor or a server admin who enables the
 * plugin, and Node hands on every later frame, output line, timer and
 * promise callback in the scope it was set up in. Run from here, what the
 * server does for the plugin later, a frame's handling, a restart or a
 * quarantine days on, carries nothing of whoever first started it.
 */
export const fromRootScope = AsyncLocalStorage.snapshot();
