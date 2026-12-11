# Plugins run in a child process without network access

A plugin whose category can run apart runs in a child process of the server that hosts it, under Node's permission model, behind the same `PluginContext` contract it has in-process. Today that is DataGateway, in the coordinator ([ADR 0006](0006-plugin-datagateways-run-in-the-coordinator.md)). The child can read its own plugin artifact and nothing else, opens no socket, and reaches the server only through the IPC channel, for every capability it has. This is not a sandbox and not a security boundary. It limits what a plugin reaches by accident, such as a dependency that reads `DATABASE_URL`, and makes a deliberate escape harder. The decision was locked on #197, which folds in #579, #1686 and #1355.

The execution mode is decided when read and never stored: a server admin's override, else a separate process where the plugin category can run there, else in-process. The plugin manifest's `executionMode` is only the author's request.

- **The child process.** The server forks `plugin-child.cjs` as `fork(childEntrypoint, [], { cwd, execArgv, env, serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })`. `cwd` is the real path (`fs.realpath`) of the plugin's artifact directory. `execArgv` is exactly `['--permission', '--allow-fs-read=<that path>', '--max-old-space-size=<PLUGIN_PROCESS_MAX_OLD_SPACE_MB>']`, 256 MiB unless set; no other `--allow-*` flag is ever passed, so the child writes no file, opens no socket, starts no process or worker and loads no addon. Its environment is built from an allowlist (`NODE_ENV`, `TZ`, `LANG`, `LC_ALL`), never copied from the server's and trimmed, so a variable the server gains later stays behind. `NODE_OPTIONS` is never passed.
- **IPC for every capability.** Settings and plugin secrets arrive as snapshots the server pushes, deep-frozen in the child, and again on each reload. `config.unit()`, `secrets.unit()` and `http.fetch` are requests the server answers through the plugin's own in-process context, so its HTTP client still holds each hop to the manifest's outbound domains. Logs and emits are frames the server writes or refuses. So the child evaluates no manifest, grant or permission catalog, and holds no risk the server must trust: activity counts (#67) come from the server's handling of each request, never from numbers the child reports. Work runs as the plugin actor, with the trigger of the call it serves; the child's own work (its load, a restart) is the plugin's Server-wide self, never whoever caused the fork.
- **Supervised.** The server pings the child every 5 s and kills one that leaves three pings unanswered (15 s). A child that exits uncalled-for is a crash: the server starts it again after 1 s, then 5 s, and the third crash within ten minutes quarantines the plugin, as a failed load does. A call in flight when the child exits fails with `UNAVAILABLE`. The server caps a child's requests in flight (32) and the lines it logs (16 KiB).
- **Node 25 or later.** Below Node 25 the permission model has no `--allow-net`, so the network would stay open. A process on an older Node skips such a plugin: it never runs it in-process, and never quarantines it. The inventory reports the plugin switched on but not running, and why.
- **One dependency-free bootstrap.** `build-plugin-child.mjs` bundles the child with esbuild into one CommonJS file, the same way for the specs and for the coordinator's build, which writes it beside the coordinator's own bundle. The child may read only the plugin's folder, so it can load no dependency: the build fails, deleting the file, unless it imports only `node:` built-ins. The `.cjs` name keeps a `"type": "module"` package above it from changing how Node loads it.

The image starts the launcher with `--disable-sigusr1`, so no process running as the same user can open the server's inspector with SIGUSR1.

## Invariants this relies on

- **A plugin artifact is self-contained** under its directory: its own bundled or vendored dependencies, and a `package.json` at its root. That `package.json` ends Node's upward search for a package scope, and the loader already reads it.
- **Archives hold only files and directories** (`libs/plugin/manifest/src/lib/archive-rules.ts`), so no symbolic link leads out of `--allow-fs-read`.

## Considered options

- **A worker thread.** It shares the server's process: a plugin that exhausts the heap, blocks a native call or crashes takes the server down with it, and Node's permission model applies to a whole process, not one thread. Set aside.
- **isolated-vm.** A V8 isolate with its own heap, but no Node APIs: every module a plugin bundles would need rewriting, and the library is a native addon the server would have to build for each platform and Node major. Set aside.
- **A dedicated process role for plugins.** It keeps a plugin away from the coordinator's other work, which a child process already does, and separate scaling isn't a goal for self-hosting (ADR 0006). Set aside.

## What it does not cover

Stated plainly, because a reader may take a separate process for more than it is. #1669 keeps third-party secret stores out of plugins.

- `--max-old-space-size` caps the JavaScript heap only, not `Buffer` or `ArrayBuffer` memory. A memory limit set on the container is the only cap on that, shared by the server and every plugin; the Compose deployment sets none.
- A child running as the same user can signal the server (`process.kill(process.ppid)`).
- `node:sqlite`'s SQL-level file operations aren't checked by the permission model.
- File descriptors a process already holds bypass the model.
- A child stuck in a loop when the server is killed with SIGKILL outside a container is left running as an orphan.
- Node must be kept patched. The permission model is still marked "active development".
- Node doesn't cap the size of an IPC frame: the only cap is the child's heap. The server caps requests in flight and line lengths, and its HTTP client caps response bodies.

## How a plugin sees the difference

The contract is the same in both modes, with these edges, which the plugin-author docs repeat (`libs/plugin/contract/README.md`):

- **Work started after a call has ended is refused.** A request (`http.fetch`, `config.unit()`, `secrets.unit()`) made for a call whose answer has settled is refused with `PLUGIN_CALL_ENDED`, and an emit for it is dropped. In-process the same work still runs, in the call's scope. A later issue can carry a background scope if a plugin needs one.
- **An emit payload must survive the structured clone.** One that can't (a function, a class instance's methods) throws `DataCloneError` to the plugin in a separate process; in-process it goes through as it is.
- **A dispose hook gets less time.** In-process a plugin's `dispose` hook gets `PLUGIN_DISPOSE_TIMEOUT_MS` (10 s). In a separate process those 10 s, and a 2 s margin, are the server's wait for the whole process to stop: the child disposes every driver it holds, together, then the product, giving each step 4 s, and then exits. A hook that fits in 4 s fits in both modes.
- **A driver's operations must be found by name.** A driver may be an object whose methods are its operations, on it or its prototypes, or a function carrying them as properties, as in-process; the child sends the names it finds, and the server checks the driver by them. A `Proxy` driver whose `get` trap makes up methods its keys don't list is refused at build time. An operation getter that throws refuses the build, where in-process the build throws the getter's error.

## Consequences

- A data-gateway plugin that crashes, hangs or exhausts its heap ends its own process. The coordinator and every other plugin keep serving, and the plugin comes back on its own unless it keeps failing.
- A server admin who needs a plugin in-process, for one of the differences above, sets the override, and the coordinator runs it there after its next restart.
- A server admin's disable or uninstall doesn't end the plugin's process in the coordinator. The coordinator drops a plugin only on a quarantine or its own shutdown, so the process keeps running until the coordinator restarts, as a plugin in-process keeps loaded there today (#332; dropping and swapping a running plugin is #1713).
- A plugin whose process hangs is killed and started again, not disabled; only the third crash within ten minutes quarantines it. Nobody is notified of a restart or a quarantine yet: the server log, the plugin's lifecycle row and `PluginLoadFailedEvent` carry it until notifications land (#66, #1638).
- A category joins the separate-process set only with a product that reaches the child, as the DataGateway driver proxy does. A process that loads such a category must name the child bundle, or it refuses to boot.
