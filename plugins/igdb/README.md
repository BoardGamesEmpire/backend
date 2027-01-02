# boardgamesempire.data-gateway-igdb

IGDB as an official plugin DataGateway (#1084). A server admin installs it from
its plugin artifact, adds the client ID and client secret of a Twitch
application, and the server searches IGDB and imports its video games into the
game catalog.

The plugin is a thin shell. `src/plugin.ts` builds the driver from
`libs/gateway/driver/igdb`, the same code the remote IGDB DataGateway runs, over the
plugin context's scoped HTTP client. The driver reads the client ID and secret
from the context's secrets as one pair on each use, so a pair a server admin
saves reaches a running plugin, and a secret that has gone missing fails the
request naming the secret, never its value.

The driver factory is async. It fetches the first access token from Twitch
before it returns, so a token Twitch refuses fails the build. A build that
fails after it made a driver disposes that driver.

## What it asks for

- **Outbound domains:** `api.igdb.com` for queries and `id.twitch.tv` for
  access tokens, and no other.
- **Secrets:** `clientId` and `clientSecret`, both required. The server stores
  them encrypted.
- **Permissions, settings, events, jobs:** none.

It names no execution mode, so the server runs it in its own process.

## Files

| File                                | What it is                                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `manifest.json`                     | The plugin manifest. Its `version` is the plugin's, and the one Ping reports.                         |
| `package.json`, `package-lock.json` | What `bge-plugin build` needs. The plugin has no dependencies: the bundle carries everything it runs. |
| `src/index.ts`                      | The entry: the plugin over `context.http.fetch`.                                                      |
| `src/testing/recorded-upstream.ts`  | The same plugin over IGDB's recorded answers. The coordinator e2e loads it. Never shipped.            |
| `src/testing/expiring-token.ts`     | The test entry's one scenario: a token refresh whose starting call ends first, for the e2e.           |

`manifest.json` and `package.json` carry the same version, and `bge-plugin`
refuses the plugin when they differ (`PACKAGE_VERSION_MISMATCH`). Change both
together.

## Commands

Run them from the workspace root, as `npm run nx run <target>`:

| Target                              | What it does                                                                                                                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-data-gateway-igdb:bundle`   | Bundles the plugin whole into `dist/index.js`, with `dist/THIRD_PARTY_NOTICES.md`, the test entry in `dist-test` and the bundle's metafile in `dist-meta`. |
| `plugin-data-gateway-igdb:test`     | Runs the specs, after `bundle`. They judge the bundle itself, the license notices and the manifest.                                                        |
| `plugin-data-gateway-igdb:artifact` | Builds the plugin artifact, a `.tgz` and its checksum, into `bge-artifacts`, with the workspace's own `bge-plugin`.                                        |

The folder is not an npm workspace: nothing from `node_modules` is installed
for it, and `package-lock.json` is made with `npm install --package-lock-only`
in this folder.
