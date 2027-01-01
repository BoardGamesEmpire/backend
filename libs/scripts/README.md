# @bge/scripts

Build-path and CI scripts that run under bare `node`, plus the modules behind them.

No project imports this library. Its entrypoints are invoked by path, from Nx targets, from CI or from the image build:

| Entrypoint                           | Invoked by                                                           |
| ------------------------------------ | -------------------------------------------------------------------- |
| `src/bin/prisma-generate.js`         | `@bge/database:generate`                                             |
| `src/bin/buf-export.js`              | `@boardgamesempire/proto-gateway:buf-export`                         |
| `src/bin/generate-bge-version.js`    | `@board-games-empire/version:generate`, `plugin-toolkit:generate`    |
| `src/bin/print-build-version.js`     | `ci.yml`'s `build-push` and `image-smoke` jobs (#2076)               |
| `src/bin/check-spec-swcrc.js`        | the "Check spec swcrc source maps" step in `ci.yml`'s `main` job     |
| `src/bin/check-migrations.js`        | `npm run db:migrate:check`, which `ci.yml`'s `main` job runs         |
| `src/bin/check-migration-history.js` | `npm run db:migrate:check-history`, which `ci.yml`'s `main` job runs |
| `src/bin/check-bundle-externals.js`  | the root `Dockerfile`, after its production-only install             |
| `src/bin/find-published-images.js`   | `ci.yml`'s `build-push` job, on `master`                             |
| `src/bin/publish-images.js`          | `ci.yml`'s `publish` job, on `master`                                |
| `src/bin/create-github-release.js`   | `ci.yml`'s `github-release` job, on a release commit                 |
| `src/bin/bundle-plugin.mjs`          | each in-tree plugin's `bundle` target (#1084)                        |

Because the call sites are command strings rather than imports, Nx cannot infer
the dependency. Each consuming target declares these files in its own `inputs`.
The CI steps need no inputs, because they run uncached. The image build mounts
`src/` from its build context, so Docker's own layer cache tracks the file.

The two image entrypoints, `print-build-version.js` and `create-github-release.js`
run on the runner's own Node, with no install, in jobs that hold a token that
writes the images' packages or the repository's contents. So they use nothing but
Node's own modules, and nothing Node 20 lacks: the arm64 runner ships Node 20,
and the amd64 runner Node 22 (#600).

## The environment variable list

The modules in `src/environment-reference/` have no entrypoint here.
`tool/environment-reference/generate.ts` loads them by relative path, with the
apps' schemas and configs. It sits in `tool/` because it imports from `apps/`,
which a library may not, and no project lints or tests it.

`npm run env:reference` runs it, and writes `site/src/data/environment.json`:
every environment variable an operator can set (#2092). `ci.yml`'s `main` job
runs `npm run env:reference:check`, which writes nothing. It fails when the
committed list is out of date, or when the list can't be made whole: a Joi rule
with no words for it, a variable with no description, a default the list can't
show, or a name in `.env.example` or `compose.yaml` that the list lacks.

- `reference.js` turns the schemas and the configs' defaults into entries, and
  reports every problem at once.
- `outside-schemas.js` holds the groups, and the variables no schema declares.
  An entry marked `developmentOnly` is checked and left out of the list.
- `names.js` finds the names in `.env.example` and `compose.yaml` that the list
  lacks.

To add a variable, describe it where it is declared, run
`npm run env:reference`, and commit the list with the change:

- **On a schema**, give it `.description()` and `.meta({ group })`, with a group
  id from `outside-schemas.js`. A name ending in `SECRET`, `PASSWORD`, `TOKEN`
  or `_KEY` needs `secret: true` or `secret: false` in the meta as well. A
  config has to read it through `env.provideMany`, and a config a module loads
  with `forFeature` also needs its import in the script's `loadReaders`.
- **When no schema declares it**, add an entry to `outside-schemas.js`.

A rule on a whole schema, such as `.or()` or `.custom()`, belongs to no one
variable, so the script reports it. To keep a `.custom()` one, say what it does
in a variable's description, give the rule a name as its second argument, and
add that name to the process's `describedRules` in `loadReaders`. A variable a
process's schema declares but that does nothing there goes in its `unused`.

A description is for an operator: one to three sentences of plain text, with no
Markdown or issue numbers.

## Why it is unbuilt

There is deliberately **no `tsconfig`** here, so the `@nx/js/typescript` plugin
infers neither `typecheck` nor `build`. The entrypoints sit ahead of
`@bge/database:generate` and `proto-gateway:buf-export`, which the whole
workspace waits on through `^generate`;
compiling them would put a build step in front of that, once per Nx process, and
six of those run under `npm start`. The sources are plain CommonJS `.js` for the
same reason — they run before anything has been built.

`jest.config.cts` matches the repo convention; the sources it tests are JS.

`bundle-plugin.mjs` is the one ES module here, because it imports `esbuild`.
The two stubs it swaps into a plugin's bundle, in `src/plugin-bundle/stubs/`,
are TypeScript: esbuild compiles them into the bundle, so nothing builds them
here (#1084).

## What is tested

`src/prisma-generate/lock.spec.js` covers the lock's acquire, reclaim, and
release paths. The clock, process liveness, and the poll wait are injected, so
the reclaim races are driven deterministically rather than chased with signals —
see the header of `src/prisma-generate/lock.js` for which guarantees hold and
which window is knowingly left open (#338).

`src/proto-export/export.spec.js` runs the proto export against throwaway
directories, with a stand-in for buf. It covers a first export, an export that
already matches (left untouched, down to the directory's inode), one whose files
changed, one holding a `.proto` the sources no longer have, and a buf that fails
or can't be started. It checks that a run stages outside the package and leaves
nothing staged. It also covers the ways another run can land first: while
this one exports, while it waits for the lock it compares and moves under, and
between its delete and its rename. buf runs outside that lock, and the lock is
released when the move fails. The header of
`src/proto-export/export.js` explains why `npm start` needs it (#313).

`src/spec-swcrc/check.spec.js` runs the `.spec.swcrc` check against throwaway
git repositories. It covers the values that pass and fail, a file that isn't
JSON, finding no files at all, and which files count: tracked, or untracked and
not ignored, with a conflicted file listed once. It also covers which repository
gets checked: a root below the top is refused, and git hook variables pointing
elsewhere are ignored. The header of `src/spec-swcrc/check.js` explains why
coverage needs `"inline"` (#524).

`src/bundle-externals/check.spec.js` runs the bundle-externals check against
throwaway directories laid out like the image. It covers externals that resolve
and one that does not, a subpath through a package's `exports`, a package
installed under one app's own `node_modules` (found for that app only), text
that mentions `require` without being an external, and a bundle with no
externals it can read, which it reports instead of passing. The header of
`src/bundle-externals/check.js` explains why the image needs it (#593).

`src/migration-check/shadow-database.spec.js` covers the check
`db:migrate:check` makes before Prisma runs. It covers an unset shadow database,
one of its own, and the main database's name on another host or port, and
under another scheme, schema or database role. It covers a URL naming no
database, read as Prisma, libpq and the app's driver read it, PGDATABASE and
PGUSER included. It also covers a URL it can't read, which it
refuses rather than guess at, and the schema the comparison runs in: the shadow
URL's, whatever `DATABASE_URL` names. The header of
`src/migration-check/shadow-database.js` explains why Prisma 7.8 needs it (#586).

`src/migration-check/history.spec.js` runs the migration history check
against throwaway git repositories. It covers a change that adds a migration
or edits one in place (both pass), one that renames or deletes a migration on
master, or leaves its directory without a `migration.sql` (each fails, naming
it), and a stacked branch renaming a migration only its base branch holds
(passes, since the base is the merge base with `origin/master`). It also
covers an explicit base, as a push to master passes, and a base git can't
read, which fails rather than passes. The header of
`src/migration-check/history.js` explains why the boot needs it (#1148).

`src/eslint-rules/no-nested-ceiling.spec.js` tests a rule that lives in the
root `eslint.config.mjs`, not in this library. Every project's lint target
already hashes the root config, so keeping the rule there means an edit to it
re-lints the whole tree. A file here would be an input of no lint target. For
the same reason, this project's `test` target lists the root config among its
inputs, in `package.json`. The rule flags a permission ceiling under an
`include`, a `select` or a nested write's `data`, or in a variable named for
one, where it fails open (#559). The spec covers each ceiling call it knows,
each of those keys and names, nesting, and the shapes it leaves alone: a scoped
read that is itself the value of one of those keys, a `compose()` that isn't
the scope composer's, a variable named for something else, and the rule's
known gap, a ceiling that reaches the include through a variable or a call.

`src/image-tags/rules.spec.js` covers the rules the image jobs publish by
(#600): whether build-push builds an image or tests an earlier attempt's again,
whether `edge` moves, whether an index lists exactly the digests the smoke
suite tested, which version a commit releases, and whether that version's tag is
written, already there or refused (#601). It drives them with the registry's answers as data, and with a
stand-in for GitHub's compare over a line of commits, so a comparison asked the
wrong way round, which would move `edge` back, fails a test. The calls that
fetch those answers, in `registry.js` and `github.js`, have no unit tests, apart
from the release tag lookup: `github.spec.js` covers it over a stand-in for
GitHub's answers, annotated tags included. The header of
`src/image-tags/rules.js` explains the rules.

`src/server-version/history.spec.js` works out the server version of commits in
throwaway git repositories (#2076): a release, a release that arrived by a merge,
a merged branch and a squash after one, and the next release. It covers changes
to `package.json` that aren't a release, a dependency's and its layout, and a
clone without file contents, as CI's is. It also covers what has to fail rather
than guess, because a wrong guess calls an edge build a release: a shallow clone,
a file git can't fetch, a version that isn't a plain `X.Y.Z`, and one below the
last release's, as a reverted release commit leaves it.
`src/server-version/stamp.spec.js` covers what `generate-bge-version.js` then
stamps: the version a build is given, a dev build's when it is given none, and
the plain version the plugin author CLI holds. `docs/RELEASING.md` has the scheme.

`src/release/rules.spec.js` covers where a release's notes start (#601): the
newest earlier version that has a GitHub Release, by version and never at a
plugin's release, a release candidate or a draft. `docs/RELEASING.md` explains how
releases are made.

`src/environment-reference/reference.spec.js` builds entries from real Joi
schemas, and config defaults given as data (#2092): the limits in words, how the
processes that read one variable are merged, and the entries no schema declares.
It covers what has to be a problem rather than be left out, such as a rule with
no words, a name that looks secret with no `secret` flag, and a variable a
config reads that its schema lacks. `names.spec.js` covers how names are found
in `.env.example`, commented-out lines included, and in `compose.yaml`.
`outside-schemas.spec.js` checks that each hand-written entry is whole. The
script in `tool/` has no spec: CI's check is what runs it.

`src/bgg` and `src/igdb` are **not** part of this library; those ad-hoc scripts
still live in the top-level `scripts/` directory and are covered by no target
(#345).
