# @bge/version

The server version, stamped into the build from the root `package.json`'s `version`.

- `BGE_VERSION` is the stamp itself, `0.0.0` until the first release (#601).
  - The api checks plugin manifests' `bgeCompat` ranges against it (#212).
  - The BoardGameGeek, IGDB and stub DataGateways report it on Ping, and the server re-interviews a DataGateway when the version it reports changes (#712).
  - The coordinator reports it on its own Ping, and every process role in its telemetry (#2018).
- `serverVersion()` is the stamp to show or record, and undefined at `0.0.0`, which means "unknown" (#2018).
  - Signed-in server discovery leaves its `serverVersion` key out then, and always for an anonymous user. A feedback report stores `null`.

Nothing reads the version from the environment, so it can't disagree with the build that is running.

## How it's made

This project's `generate` target runs `libs/scripts/src/bin/generate-bge-version.js`, which writes `src/lib/generated/bge-version.ts`. The file is gitignored. Nx runs `generate` before a typecheck, test or build of any project that imports this library. The script refuses a version that isn't valid semver, so a bad version fails the build.

Each app bundles the constant, so an app always reports the version it was built at. Changing the root version re-runs every app build, because each hashes the generated file. `docs/NX_CACHING.md` says how, and what a new target that depends on the version needs.
