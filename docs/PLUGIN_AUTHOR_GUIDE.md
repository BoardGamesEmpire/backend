# Writing a plugin DataGateway

This guide is for someone writing a plugin that adds a DataGateway: a plugin
whose category is `data-gateway`. It walks through the choices that trip
authors up, and points at the two official plugins as worked examples
(#1356, #1084):

- BoardGameGeek: `plugins/boardgamegeek/src/plugin.ts`
- IGDB: `plugins/igdb/src/plugin.ts`

The general rules for every plugin live in the
[plugin contract README](../libs/plugin/contract/README.md). The
[plugin toolkit README](../libs/plugin/toolkit/README.md) covers `bge-plugin`,
the command that validates and builds a plugin artifact.

## Choose your plugin's slug

The `slug` in your plugin manifest is your plugin's permanent name on every
server: your author name, a dot and the plugin's own name, such as
`alice.s3-storage`. Choose it with care, because it can't change later (#1102).
[ADR 0012](adr/0012-plugin-slugs-carry-their-author.md) explains why.

- **The author name is your GitHub handle, in lowercase.** The official
  registry will check that the handle is yours before it lists the plugin
  (#2119). A server can't check it for a plugin installed by link or upload.
- **The plugin's own name** has 3 to 64 lowercase letters, digits and hyphens,
  and starts with a letter. It only has to differ from your other plugins'
  names: another author may use the same one.
- **If several people own the plugin, publish it under an organization.** The
  author name is then the organization's handle. An author name belongs to one
  GitHub account, and the slug can't move to another one later.
- **The slug stays when the account is renamed or the plugin changes hands.** A
  server refuses an update whose slug is not the installed plugin's.
- **A new slug is a new plugin.** Each server installs it fresh, so consent and
  settings start again. Your plugin gets a new DataGateway too: games imported
  through the old one stay linked to it, and importing one again makes a second
  game. The old DataGateway also keeps its name, so a server admin has to rename
  it before the new plugin can be installed.
- **Events and queues use the whole slug.** An event your plugin emits is named
  `plugin.alice.s3-storage.upload-finished`, and a queue starts the same way.
- **Table names are bare.** `storage.ownTables` lists a plugin-owned table as
  `digests`, with no prefix, and the server builds the real name (#1856).
  Nothing creates these tables yet (#204).

## Module format

A plugin is an ES module whose `export default` is the plugin's factory.

- Each official plugin has `"type": "module"` in its `package.json` and an
  `src/index.ts` that default-exports the factory, for example
  `export default createIgdbPlugin({ ... })` in `plugins/igdb/src/index.ts`.
- The bundler writes ES module output (`format: 'esm'` in
  `libs/scripts/src/bin/bundle-plugin.mjs`) and bundles everything the plugin
  runs into one file. A separate process can't read a dependency from anywhere
  else, so the plugin has no runtime dependencies.
- The server loads the file with `import()` and takes the module's `default`
  (`libs/plugin/runtime/src/lib/loader/plugin-factory-of.ts`). If that isn't a
  function, the load fails with a `PluginModuleShapeError`.
- A CommonJS module imported this way arrives with its own `default` wrapped
  once more, as `default.default`. The loader unwraps that one level when
  `default` is an object whose own `default` is a function. Don't rely on it:
  write an ES module. Whether the loader should keep accepting that shape is
  still open (#1356).

## The driver factory

The plugin's default export is a plugin factory. The server calls it once with
a `PluginContext`, and it returns the driver factory: the function the server
calls whenever it needs a driver for the plugin's DataGateway.

- **A new driver on each call.** The server disposes every driver it is
  handed, so the driver factory must never return the same one twice. Both
  official plugins build a new driver inside the returned function.
- **It may be async.** `plugins/igdb/src/plugin.ts` awaits `driver.start()`
  before it returns, because the driver fetches its first access token from
  Twitch there. A token Twitch refuses fails the build, so the server sees a
  plugin that can't reach IGDB instead of a driver that fails every call.
  `plugins/boardgamegeek/src/plugin.ts` returns its driver straight away.
- **Do any startup work inside the factory.** Hand the server a driver that is
  ready: the server calls only its operations and `dispose`, never a `start()`.
  If your driver has one, as IGDB's does, await it in the factory. If it
  throws, dispose the driver before you rethrow, because the server never sees
  a driver that didn't come back.
- **The build has 30 seconds.** A driver factory that takes longer fails with
  `PluginDataGatewayBuildTimeoutError`
  (`PLUGIN_DRIVER_BUILD_TIMEOUT_MS` in
  `libs/gateway/plugin-host/src/lib/plugin-data-gateway.source.ts`). Do slow
  work, if you must, in a way that fits that limit.
- **Operations are found by name.** The driver is an object whose methods are
  its operations, or a function carrying them as properties. A `Proxy` that
  makes up methods its keys don't list is refused.

## The upstream

An upstream is the external service your DataGateway draws its data from. A
plugin reaches it with `context.http.fetch` and nothing else.

- **`context.http.fetch` only.** In a separate process Node refuses every
  other way out, `fetch` and sockets included. The official plugins' shipped
  entries pass `context.http.fetch` to the driver as its upstream `fetch`
  (`fetchOf: (context) => context.http.fetch` in each `src/index.ts`).
- **Declared hosts only.** List every host in the manifest's
  `network.outboundDomains`; IGDB declares `api.igdb.com` and `id.twitch.tv`
  in `plugins/igdb/manifest.json`. A request to any other host is refused with
  `PLUGIN_OUTBOUND_DOMAIN_NOT_DECLARED`.
- **A host only the server admin knows comes from a setting.** For a service
  people host themselves, name the setting that holds its address, a `uri` or
  a `hostname`, in place of a host:

  ```json
  "network": { "outboundDomains": [{ "setting": "address" }] },
  "config": {
    "server": {
      "schema": {
        "type": "object",
        "properties": {
          "address": { "type": "string", "format": "uri", "title": "Server address" }
        }
      },
      "secrets": []
    }
  }
  ```

  The plugin may reach the host the setting holds, and nothing while it is
  empty. A change applies to the next request, so read the setting on each use.
  Give the setting a `title`: a server admin sees it before installing.
  A value that names no host, such as `ftp://nas`, is refused when it is saved.
  If your update starts to take a host from a setting that already holds such a
  value, the plugin doesn't load until a server admin corrects it. A usable
  address already stored there needs no change.

- **A named port allows that port only.** `nas.example.com:8443`, or a setting
  holding `https://nas.example.com:8443`, allows 8443 and nothing else. Leave
  the port out to allow both 80 and 443, which a service that redirects http
  to https needs.
- **A private address needs the server admin twice.** The outbound HTTP policy
  refuses private addresses whatever the plugin declares, so an admin who
  points your plugin at a machine on their own network must allow that address
  in the policy too. Until then a request fails with `SSRF_REJECTION`.
- **Redirects count.** The check runs on the first address and on every
  redirect, so a redirect to a host you didn't declare is refused too
  (`libs/plugin/contract/src/lib/context/plugin-http.ts`). So is any redirect
  from https to http. The server's outbound HTTP policy applies on top.
- **Pass an abort signal on every call.** `PluginHttpRequest` takes a
  `signal`, and a cancelled request rejects with the signal's reason. The
  official drivers pass one on each request, so the server can cancel a slow
  search, and the IGDB token request carries its own timeout.
- **Test against recorded answers.** The plugin's `src/plugin.ts` takes the
  fetch as an option. The test entry hands the driver a fetch backed by
  recorded fixtures (`src/testing/recorded-upstream.ts` in each plugin), so
  tests never touch the network.

## Credentials

A credential is a plugin secret the server admin saves for your plugin,
declared under `config.server.secrets` in the manifest. See `clientId` and
`clientSecret` in `plugins/igdb/manifest.json`.

- **Read it on each request.** Call `context.secrets.current()` when you need
  the value, as `requiredSecret` does in each `src/plugin.ts`. Never copy the
  value when the driver is built. A server admin can save a new key, or clear
  one, while the driver runs, and reading on each use is what lets the change
  reach it. The official drivers take a getter for this: `apiKey: () => string`
  in the BoardGameGeek driver, `credentials: () => IgdbCredentials` in IGDB's.
- **What you derive from a credential changes with it.** If you keep an access
  token, keep the credentials it was issued to beside it, and get a new one when
  they no longer match. `IgdbCaller` in
  `libs/gateway/driver/igdb/src/lib/igdb-caller.ts` does this, so a new
  `clientId` is never sent with the old application's token.
- **A missing credential fails by name.** `requiredSecret` throws
  `The 'apiKey' secret is not set` when the value is absent or empty. It names
  the secret and never quotes a value, so a request never goes out with
  `undefined` in its authorization header.

## Bundling

The official plugins' `bundle` target writes the bundled `dist/index.js` with
esbuild, through `libs/scripts/src/bin/bundle-plugin.mjs`. `bge-plugin build`,
which their `artifact` target runs, then packages that into the plugin
artifact in `bge-artifacts/`.

- **The `@nestjs/microservices` stub.** The generated DataGateway protos
  import `@nestjs/microservices` for the controllers a NestJS server mounts.
  A plugin mounts none, and uses the protos only for their enums. The bundler
  aliases that package to `libs/scripts/src/plugin-bundle/stubs/nestjs-microservices.ts`,
  so the real package, and the NestJS it needs, stay out of the bundle.
  The stub's decorators throw if shipped code ever applies one.
- **This is temporary.** The stub stays until #1353.
- **A missing stub export fails the build.** If esbuild reports an import the
  stub doesn't export, add it to the stub.

## What a separate process changes

Data-gateway plugins run in a child process of the server unless a server
admin overrides that. ADR 0010 explains why, and its section
[How a plugin sees the difference](adr/0010-plugins-run-in-a-child-process-without-network-access.md#how-a-plugin-sees-the-difference)
lists the edges: work started after a call has ended is refused, an emit
payload must survive the structured clone, a dispose hook gets less time, and
a driver's operations must be found by name. Write a plugin that works in both
modes.
