# boardgamesempire.data-gateway-boardgamegeek

BoardGameGeek as an official plugin DataGateway (#1084). A server admin
installs it from its plugin artifact, adds the BoardGameGeek API key, and the
server searches BoardGameGeek and imports its board games and tabletop RPGs
into the game catalog. An RPG is imported as its RPG line, a game. Its books,
accessories and magazine issues are products, imported on their own, as board
game accessories are.

The plugin is a thin shell. `src/plugin.ts` builds the driver from
`libs/gateway/driver/boardgamegeek`, the same code the remote BoardGameGeek
DataGateway runs, over the plugin context's scoped HTTP client. The driver reads the
API key from the context's secrets on every request, so a key a server admin
saves reaches a running plugin, and a key that has gone missing fails the
request naming the secret, never its value.

## What it asks for

- **Outbound domain:** `boardgamegeek.com`, and no other.
- **Secret:** `apiKey`, required. The server stores it encrypted.
- **Permissions, settings, events, jobs:** none.

It names no execution mode, so the server runs it in its own process.

## Files

| File                                | What it is                                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `manifest.json`                     | The plugin manifest. Its `version` is the plugin's, and the one Ping reports.                         |
| `package.json`, `package-lock.json` | What `bge-plugin build` needs. The plugin has no dependencies: the bundle carries everything it runs. |
| `src/index.ts`                      | The entry: the plugin over `context.http.fetch`.                                                      |
| `src/testing/recorded-upstream.ts`  | The same plugin over BoardGameGeek's recorded answers. The coordinator e2e loads it. Never shipped.   |

`manifest.json` and `package.json` carry the same version, and `bge-plugin`
refuses the plugin when they differ (`PACKAGE_VERSION_MISMATCH`). Change both
together, and `package-lock.json` with them.

Raise the version whenever what the driver declares changes, such as a
capability or a game type it covers. A server asks an installed plugin again
only when Ping reports another version or its answers are a day old, so until
then it would route searches by the answers of the build before.

## Commands

Run them from the workspace root, as `npm run nx run <target>`:

| Target                                       | What it does                                                                                                                                               |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plugin-data-gateway-boardgamegeek:bundle`   | Bundles the plugin whole into `dist/index.js`, with `dist/THIRD_PARTY_NOTICES.md`, the test entry in `dist-test` and the bundle's metafile in `dist-meta`. |
| `plugin-data-gateway-boardgamegeek:test`     | Runs the specs, after `bundle`. They judge the bundle itself, the license notices and the manifest.                                                        |
| `plugin-data-gateway-boardgamegeek:artifact` | Builds the plugin artifact, a `.tgz` and its checksum, into `bge-artifacts`, with the workspace's own `bge-plugin`.                                        |

The folder is not an npm workspace: nothing from `node_modules` is installed
for it, and `package-lock.json` is made with `npm install --package-lock-only`
in this folder.
