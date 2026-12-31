# Nx caching — deliberate exceptions

> Why a couple of targets are configured against the Nx defaults. Config files
> are strict JSON and carry no comments, so the reasoning lives here.

## `@bge/database:generate` is uncached

`libs/database/project.json` sets `"cache": false` on the `generate` target
(`prisma generate`). This is deliberate.

Nx's capture of the generated client directory is **lossy in this workspace**.
`prisma generate` writes 136 files into `libs/database/src/lib/generated`, but
restoring a cache hit produced only a subset — 108, 117, or 71 files depending
on the hash — silently dropping whole models, `Account` and `Session` among
them.

The resulting client is not merely incomplete, it is broken at the root:

```ts
// libs/database/src/lib/generated/client.ts
export const PrismaClient = $Class.getPrismaClientClass();
```

With the tree partially restored, `PrismaClient` resolves to `undefined`, and
every consumer fails on:

```
TypeError: Class extends value undefined is not a constructor or null
  at DatabaseService extends PrismaClient
```

That surfaces in two places at once — `tsc` reports
`Module './client' has no exported member 'Prisma'`, and at runtime
`prisma db seed` dies before it can connect.

Declaring `outputs` as a recursive glob instead of the bare directory does
**not** fix it. That was measured: 136 files written, 117 restored. The lossy
capture is not a glob-shape problem.

Regenerating costs roughly 500ms, which is far cheaper than the failure mode.

### Why this hid for so long

The task's hash covers `prisma/**/*.prisma` and `prisma.config.ts`, so it only
re-keys when the schema changes — which is rare. Whether a given hash held a
complete or a partial artifact was luck. `master` stayed green because its hash
happened to hold a good one; a schema-comment-only change (#316) moved the hash
onto a bad one and broke four typechecks plus the e2e seed. Had that merged, it
would have taken `master` with it.

`externalDependencies: ["prisma", "@prisma/client"]` was added to the same
target's `inputs` at that time. That is a separate fix: the Prisma version was
absent from the hash, so upgrading Prisma did not invalidate consumers.

## `test` depends on `^generate`

`nx.json` sets `"dependsOn": ["^build", "^generate"]` on the `test` target
default, mirroring the `^generate` that `typecheck` declares.

This is load-bearing **because** `generate` is uncached. The task now genuinely
rewrites the generated directory in place rather than restoring it atomically,
so a project whose tests import `@bge/database` can read the tree mid-write. It
manifested as `@board-games-empire/i18n:test` failing with:

```
Cannot find module './internal/prismaNamespace.js'
  from '../../database/src/lib/generated/client.ts'
```

while every other suite passed. `^generate` makes consumers wait, which is what
the dependency actually is.

## `generate` runs through a lock, not `prisma generate` directly

The target's command is `node libs/scripts/src/bin/prisma-generate.js`. That wrapper exists
because uncaching the target removed the thing that was accidentally serialising
it.

`npm start` is `nf start`, and the Procfile launches one `nx run
<app>:serve:development` per app — six separate Nx processes with six separate
task graphs. Nx dedupes a task within one invocation, never across invocations,
so every one of them runs `@bge/database:generate` for itself. While the target
was cached, five of those were restores. Uncached, they are six real
`prisma generate` runs starting within milliseconds of each other, all deleting
and rewriting the same output directory:

```
ENOTEMPTY: directory not empty, rmdir '.../generated/models'
EEXIST: file already exists, mkdir '.../generated/models'
.../generated exists and is not empty but doesn't look like a generated Prisma Client
```

Whichever error surfaces first fails that app's whole serve chain, and a
half-written tree is left on disk for the next run to trip over.

The wrapper does two things, and both are needed:

- **An exclusive lock** (`node_modules/.cache/prisma-generate/lock.json`) so only
  one run writes at a time. A free lock is taken with `link`, which fails if the
  lock already exists and creates a file that already carries its owner record —
  so a kill mid-acquire cannot strand a lock nobody can identify. A lock is stale
  when its owner died, when it outlived any plausible run, or when it has carried
  no readable owner for a couple of seconds. Freeing a stale lock and taking it
  are **separate** steps: the reclaimer renames the lock aside, which is exclusive
  (two waiters cannot both move it, the loser gets `ENOENT`), and then competes
  for the now-free lock through the ordinary `link` like anyone else. Replacing
  the lock in place instead would let two reclaimers each read back their own
  record and both conclude they hold it. The staleness threshold is deliberately
  shorter than the wait timeout: a waiter that gave up first could never reclaim
  anything, which is the defect #338 was filed for.
- **A fingerprint** over `prisma/**/*.prisma`, `prisma.config.ts`, and the
  installed `prisma` / `@prisma/client` versions, recorded in
  `node_modules/.cache/prisma-generate/stamp.json` with the file count of the
  tree it produced. A run whose fingerprint and file count already match does
  nothing.

The lock alone would be a regression dressed as a fix: six serialised runs still
rewrite the client five more times than necessary, while other apps' webpack
builds are reading it — the same mid-write read described in the previous
section. The fingerprint is what makes those five no-ops. The file count is the
integrity half of it, so a tree that was partially deleted is regenerated rather
than trusted.

To confirm it still holds, from a cold tree:

```bash
rm -rf libs/database/src/lib/generated node_modules/.cache/prisma-generate
for i in 1 2 3 4 5 6; do node libs/scripts/src/bin/prisma-generate.js & done; wait
find libs/database/src/lib/generated -type f | wc -l   # expect 136
```

Exactly one run should report `Generated Prisma Client`; the other five should
report `client is up to date, skipping`.

## If you revisit this

The honest summary is that Nx's directory-output caching is not trustworthy for
the Prisma client here. Before re-enabling it, reproduce the capture directly:

```bash
NX_NO_CLOUD=true npx nx reset
rm -rf libs/database/src/lib/generated
NX_NO_CLOUD=true npx nx run database:generate     # executes; count the files
find libs/database/src/lib/generated -type f | wc -l   # expect 136

rm -rf libs/database/src/lib/generated
NX_NO_CLOUD=true npx nx run database:generate     # restores from cache
find libs/database/src/lib/generated -type f | wc -l   # must also be 136
```

If the second count is lower, the capture is still lossy and caching must stay
off.

## `i18n-core:typecheck` names its inputs

`libs/common/i18n-core/package.json` gives the `typecheck` target an explicit
`inputs` list: the list the `@nx/js/typescript` plugin infers, unchanged, plus
`{projectRoot}/src/lib/i18n/**/*.json`.

The task emits the declarations every other project compiles against,
`dist/lib/generated/i18n.generated.d.ts` among them. The generated source is
gitignored, so it is absent from Nx's file map, and the inferred inputs cover
only the lib's TypeScript. Without the catalogs as inputs, a catalog change left
the task's hash unchanged. CI's catalog guard, since removed (#330), ran that
change's typecheck with `--skip-nx-cache`, which writes nothing, so the entry
cached before the change stayed current.
Every later run whose own diff missed the catalogs restored declarations without
the change: #615 failed on a key #605 had added (#619).

The list repeats the inferred one because, in Nx 22.7.3, an explicit `inputs`
replaces the inferred list rather than extending it, and a `"..."` entry is kept
as a literal rather than spread. After an `@nx/js` upgrade, re-derive it: remove
the `inputs` key, read the inferred list from
`nx show project @board-games-empire/i18n-core --json`, and add the catalog glob
back.

To check that the input works, run the target twice, so that the second run is a
cache hit. Then change a catalog and run it again: it should execute rather than
restore.

## `typecheck` depends on `^typecheck`

`nx.json` sets `"dependsOn": ["^typecheck", "^generate"]` on the `typecheck`
target default. The `@nx/js/typescript` plugin infers `["^typecheck"]`, and a
`targetDefaults` entry replaces the inferred value rather than merging with it,
so the default has to name it again.

The task is `tsc --build`, which brings every referenced project up to date
before checking its own. Without `^typecheck`, a project and its dependencies
start at the same time, and two `tsc --build` processes write the same
`dist/*.d.ts` files. A process that reads a half-written file fails with
`TS2306: File '.../dist/....d.ts' is not a module` or `TS6305`, and passes on a
re-run (#330).

The projects that declare their own `typecheck.dependsOn` (`apps/api`,
`@bge/database`, `i18n-core`, `proto-gateway`) replace the default too, so each
of them lists `^typecheck` as well. A new override must keep it.

`^typecheck` is also what re-keys a project when a dependency's declarations
change. The inferred inputs hash dependencies' `.d.ts` files through
`dependentTasksOutputFiles`, which follows only the tasks in `dependsOn`. Drop
`^typecheck` from an override and that project keeps its hash when a dependency
changes, and a cached run restores a verdict made against the old declarations.

That is why CI no longer bypasses the cache when the i18n catalogs change. The
catalogs are inputs of `i18n-core:typecheck`, so a catalog change re-keys it and,
through its declarations, every project that compiles against it. A re-keyed
task on CI finds no `dist`, since the workflow deletes it before running, so it
compiles from scratch. Locally, a leftover `dist` can let `tsc --build` pass a
project it should fail, so delete `dist` before trusting a local run after a
catalog edit (`docs/i18n/typed-keys.md` has the measurement).

## Generated sources are typecheck inputs

`@bge/database` and `proto-gateway` give the `typecheck` target an explicit
`inputs` list: the list the plugin infers, unchanged, plus
`{"dependentTasksOutputFiles": "**/*.ts"}`. That entry hashes the TypeScript the
project's own `generate` task wrote: the Prisma client and
`migrations-manifest.ts` in `libs/database/src/lib/generated`, and the
`buf generate` output in `libs/proto/gateway/src/gen`.

Both directories are gitignored, so they are absent from Nx's file map, and the
inferred inputs never see them change. Without the entry, a schema change, a
new migration or a `.proto` edit kept the task's hash, and every run restored
the declarations cached before it. On CI that failed every cached typecheck
after #278 added fields, on code the failing PRs never touched; only runs that
skipped the cache passed (#330).

Hashing the output rather than naming what `generate` reads means the list
cannot fall behind the generator: a new schema file, a migration, a Prisma or
`buf` upgrade and a generator script change are all covered by what they write.
It works because `generate` is in the task's `dependsOn`, and its output is
deterministic, so an unchanged tree keeps the cache.

Projects that depend on these two need nothing extra, as long as their
`typecheck` keeps `^typecheck` (see above): they hash the declarations this
task emits.

Re-derive the list after an `@nx/js` upgrade, as for `i18n-core`: remove the
`inputs` key, read the inferred list from `nx show project <name> --json`, and
add the `dependentTasksOutputFiles` entry back. To check that it works, run the
target twice so that the second run is a cache hit, then add a migration
directory with a `migration.sql` (for `@bge/database`) or a message to a `.proto` file and run it
again: it should execute rather than restore.

`@bge/database`'s `test` target gets the same entry, on the list `@nx/jest`
infers; re-derive it the same way after an `@nx/jest` upgrade. Its specs read
what `generate` writes into the gitignored directory, the client and, since
#994, `unit-id-columns.ts`, so without the entry a schema-only change replayed
a cached pass. Its `dependsOn` already holds `generate`. The `test` targets of
the projects that depend on `@bge/database` do not have it yet, so a
schema-only change still replays theirs.

`plugin-toolkit` gives its `build`, `typecheck` and `test` targets the same
entry, each on the list its plugin infers (`@nx/js` for the first two, `@nx/jest`
for `test`), and each holds `generate` in its `dependsOn`. Its `generate` stamps
the workspace version into the gitignored `src/lib/generated/bge-version.ts`,
the default `bge-plugin --bge-version` (#1093). Without the entry, a version
bump kept all three hashes: `build` restored a `dist` whose default was the old
version, and the specs that compare against the stamped version replayed a
cached pass. Re-derive the lists the same way after an `@nx/js` or `@nx/jest`
upgrade.

## A server version change re-runs what bundles or checks it

`@bge/version`'s `generate` stamps the server version into the gitignored
`src/lib/generated/bge-version.ts`, which every app bundles. The version comes
from `BGE_BUILD_VERSION`, or else from the root `package.json`, and both are
among `generate`'s inputs, with the scripts it runs (#2076). A target
that bundles or checks the version has to hash that file, or a release restores
the build before it (#2018):

- **App builds.** `@nx/webpack/plugin` infers
  `{"dependentTasksOutputFiles": "**/*", "transitive": true}`, which covers every
  `generate` a build depends on, so six of the seven need nothing. The
  coordinator's `build` names its `inputs`, which replaces the inferred list, so
  it has to repeat that entry. While it didn't, a version change restored a
  coordinator that still reported the old version, and so would a change to any
  other generated source, such as the Prisma client.
- **`@bge/version`'s `typecheck` and `test`, and the stub DataGateway's `test`.**
  Each is the list its plugin infers, plus
  `{"dependentTasksOutputFiles": "**/bge-version.ts"}`. Re-derive them after an
  `@nx/js` or `@nx/jest` upgrade, as above.
- **The official plugins' `test`.** Their inputs already hash everything the
  tasks they depend on write. They name `^generate` in `dependsOn`, because a
  project-level `dependsOn` replaces the default that has it. While they didn't,
  a version change re-ran them against whatever stamp was already on disk.
- **The api's and coordinator's `e2e`** are never cached.

A spec that only passes the version along mocks `@bge/version` instead, and then
needs no entry.

To check it, build an app twice, so that the second run is a cache hit, then
build again with `BGE_BUILD_VERSION=9.9.9` set: it should execute, and
`dist/main.js` should carry the new version.

Only the image build sets `BGE_BUILD_VERSION`, and it runs without Nx's cache.
CI's typecheck, test and build tasks leave it unset. An edge build's version
changes with every merge, so with it set, no merge could reuse an app build.

## `@bge/database:test` hashes the TypeScript that names a permission

The same `inputs` list ends with a `runtime` entry:

```sh
git grep -l -i -F --untracked permission -- 'libs/*.ts' 'apps/*.ts' ':!*.spec.ts' ':!*.d.ts' \
  | (paths=$(cat); printf '%s\n' "$paths"; printf '%s\n' "$paths" | git hash-object --stdin-paths) \
  | git hash-object --stdin
```

`revoked-grant-loaders.spec.ts` reads the source of every project for a reader
of a role's grants that does not skip a revoked grant (#772). Those readers
live in projects that depend on `@bge/database`, never in its dependencies, so
the inferred inputs do not cover them: a pull request adding an unfiltered
reader under `libs/api` kept this task's hash, CI's `run-many -t test` restored
the cached pass, and the scan never ran.

The runtime entry hashes the path and content of every `.ts` source file git
tracks or would track under `libs/` and `apps/` (a git pathspec's `*` matches
across `/`) that mentions a permission, in any case. Every line the scan can
flag names one: `permissions:`, `rolePermission`, `role_permissions`. So a
file that never does cannot change what the scan finds, and a change to it
leaves the task cached; about one source file in eight mentions a permission.
The paths are hashed too, so moving a file into or out of a directory the scan
skips re-runs it. Spec and declaration files are left out, as the scan leaves
them out. The only other files the scan reads that it leaves out are the
gitignored `buf generate` output in `libs/proto/gateway/src/gen`, which holds
no Prisma reads. The command takes about a tenth of a second, and the suite,
when it does run, about two seconds.

A new pattern in the scan must name a permission too, or this entry must widen
with it: a reader the scan can flag in a file this entry does not hash is a
cache hit, and is never scanned.

It is a runtime input, not `{workspaceRoot}/libs/**/*.ts` and
`{workspaceRoot}/apps/**/*.ts`. Nx makes a project affected by every file that
one of its targets names under `{workspaceRoot}`, and with it every project
that depends on it. With those two globs, a change to one file in
`libs/api/event` affected 57 of 86 projects instead of 3, measured with
`nx show projects --affected --files=…`, and every `affected` step in CI ran
for most of the workspace. A runtime input only changes the task's hash.

It needs git: outside a repository, `git grep` prints nothing and the hash
stays the same whatever changes. CI always checks out with git.

To check that it works, run the target twice, so that the second run is a
cache hit. Then change a `.ts` file under `libs/api` that mentions a
permission and run it again: it should execute rather than restore. A change
to one that does not should restore. `nx show projects --affected
--files=<that file>` should not list `@bge/database`.
