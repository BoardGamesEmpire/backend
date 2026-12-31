# @bge/version

The server version, stamped into the build.

- `BGE_VERSION` is the stamp itself: `0.5.0` at a release, `0.5.1-edge.25` for the 25th merge after it, and `0.5.1-dev` for any build made outside CI's images (#2076).
  - The api checks plugin manifests' `bgeCompat` ranges against it (#212).
  - The BoardGameGeek, IGDB and stub DataGateways report it on Ping, and the server re-interviews a DataGateway when the version it reports changes (#712).
  - The coordinator reports it on its own Ping, and every process role in its telemetry (#2018).
- `serverVersion()` is the stamp to show or record, and undefined at `0.0.0`, which means "unknown" (#2018).
  - Signed-in server discovery leaves its `serverVersion` key out then, and always for an anonymous user. A feedback report stores `null`.

A running server never reads the version from its environment, so it can't disagree with the build that is running.

## How it's made

This project's `generate` target runs `libs/scripts/src/bin/generate-bge-version.js`, which writes `src/lib/generated/bge-version.ts`. The file is gitignored. Nx runs `generate` before a typecheck, test or build of any project that imports this library. The script refuses a version that isn't canonical semver, so a bad version fails the build.

The version is `BGE_BUILD_VERSION` while building, which the `Dockerfile` sets from its `VERSION` argument. CI works that out from `master`'s history (`libs/scripts/src/server-version/history.js`). Unset, it is a dev build of the patch after the root `package.json`'s version. [RELEASING.md](../../../docs/RELEASING.md) has the scheme.

Each app bundles the constant, so an app always reports the version it was built at. Changing the version re-runs every app build, because each hashes the generated file. `docs/NX_CACHING.md` says how, and what a new target that depends on the version needs.
