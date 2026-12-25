# plugin-contract

The contract a plugin is written against: the factory it exports by default
(`PluginFactory`), the `PluginContext` the server hands that factory, and the
errors and constants a plugin reads.

For a plugin DataGateway in particular, see the [plugin author guide](https://github.com/BoardGamesEmpire/backend/blob/master/docs/PLUGIN_AUTHOR_GUIDE.md).

## Where a plugin runs

The server decides where a plugin's code runs, its execution mode, each time
it reads the plugin (#197). A server admin's override comes first. Without
one, a plugin whose category can run in a separate process runs there, and
any other plugin runs in-process, inside the server's own process. Today only
data-gateway plugins run in a separate process. The plugin manifest's
`executionMode` is only your request.

A separate process is a child of the server, started under Node's permission
model: it reads your plugin artifact's folder and nothing else, opens no
network connection, and starts no process or worker. Everything your plugin
does through its `PluginContext` (logging, settings, plugin secrets, events
and outbound HTTP) goes to the server and back. It is not a sandbox. It keeps
a plugin from reaching what it shouldn't by accident, and a plugin that
crashes, hangs or exhausts its JavaScript heap ends only its own process,
which the server starts again. The heap cap doesn't cover `Buffer` or
`ArrayBuffer` memory: a memory limit set on the server's container bounds
that, for the server and every plugin together, and without one nothing
does. Three crashes within ten minutes quarantine the plugin.
[ADR 0010](https://github.com/BoardGamesEmpire/backend/blob/master/docs/adr/0010-plugins-run-in-a-child-process-without-network-access.md)
says why, and what it doesn't cover.

Write a plugin that works in both modes:

- **Ship everything your plugin runs inside its plugin artifact**, with a
  `package.json` at its root. A separate process can't read a dependency from
  anywhere else.
- **Reach the network only through `context.http`.** In a separate process
  every other way, `fetch` and sockets included, is refused by Node.
- **Finish a call's work before its answer settles.** In a separate process,
  a request made for a call that has ended, an `http.fetch`, `config.unit()`
  or `secrets.unit()`, is refused with an error whose `code` is
  `PLUGIN_CALL_ENDED`, and an event emitted for it is dropped. In-process the
  same work still runs.
- **Emit payloads the structured clone can carry**: plain data, not
  functions or class instances whose methods matter. In a separate process a
  payload that can't be cloned throws `DataCloneError` from `emit`;
  in-process it goes through as it is.
- **A data-gateway plugin's driver factory returns a driver whose operations
  can be found by name**: an object whose methods are the driver's
  operations, on the object or its prototypes, or a function carrying them
  as properties. A `Proxy` whose `get` trap makes up methods its keys don't
  list is refused. If reading an operation throws, the server refuses the
  driver.
- **Tell errors apart by `name` and `code`, never `instanceof`.** An error
  that crosses from the server is rebuilt in your process, and in-process
  your bundled copy of this package isn't the server's either.
- **Keep messages small.** Each log line is cut at 16 KiB, and a plugin may
  have at most 32 requests to the server in flight at once; one more is
  refused with an error whose `code` is `PLUGIN_PROCESS_BUSY`. The size of
  anything else that crosses is held only by your process's memory: its heap
  is capped (256 MiB unless the server admin sets
  `PLUGIN_PROCESS_MAX_OLD_SPACE_MB`), and a plugin that outgrows it ends its
  own process.

## Letting go: the dispose hook

What your factory returns may carry a `dispose` hook (`PluginDisposable`): a
method on an object product, or a `dispose` property set on a data-gateway
plugin's driver-factory function. The server calls it, as your plugin,
whenever it drops its copy of your plugin: an uninstall, a product it refused,
a quarantine or a shutdown. Close what your plugin holds there: open handles,
timers and connections.

The hook gets `PLUGIN_DISPOSE_TIMEOUT_MS` (10 seconds) to settle. One that
throws or takes longer is logged, and the server drops your plugin all the
same. A DataGateway driver's own `dispose` is called when the server drops
that driver, and gets 5 seconds: as long as the server waits for all its
drivers at shutdown, before it disposes the plugins themselves.

In a separate process, the server waits those 10 seconds and a 2 second
margin, 12 in all, for the whole stop of your process. Your process lets go
in two steps, each with 4 seconds to settle: first the dispose of every
driver it still holds, together, then your product's dispose hook. Then the
process ends. Keep each hook well inside 4 seconds and it fits in both
modes.

## Writing an analytics sink

An analytics-sink plugin's factory returns an `AnalyticsSink`: a `deliver`
method, and `recipientPrivacyPolicyUrl`, the privacy policy of whoever
receives the data. Give an `https:` address without a user name or password,
or `null` when the server's own operator is the receiver. Apps show it when
they ask a user to agree. `isAnalyticsSink` is the check the server runs: a
product it refuses doesn't load, and one whose address later turns invalid is
left out until it is valid again.

The server calls `deliver` with a batch of events from one device:

- **The server doesn't retry, and doesn't store a batch.** Once it has
  answered the app, a batch `deliver` rejects, or one your sink never got, is
  lost. Retry inside your plugin if you need to.
- **`deliver` must always settle.** A sink with 50 deliveries unfinished gets
  no more until one of them ends, so give every request it makes a time
  limit.
- **A sink isn't told who the user is.** A batch names a device id the app
  made for this server, and `context.actor` shows your plugin acting for the
  server, not for a user. Don't try to work out who sent it.
- **Don't treat a batch as anonymous.** The server doesn't add who the user
  is, and apps are told to leave personal details out, but it checks the shape
  of a property's value and not its meaning. A one-word name passes as a
  token, and a phone number as a count.
- **Keep the device id out of your log lines.** The server's logs name its
  users on other lines, and the device id would let the two be matched.
- **Another host makes apps ask for consent again.** A recipient is identified
  by your plugin's slug and the hosts it may send to, ports included. For a
  host taken from a setting (`{ "setting": "address" }`), that is the host the
  setting holds: the sink is offered to users once a server admin fills it in,
  and becomes a new recipient when the host changes.
- **Read the host once for each delivery, before the first `await`.** Users
  agreed to send that batch to the host that was set at the time. An admin can
  change it while `deliver` waits for something, so a later read can name a
  host they weren't asked about. Don't send it to another when you retry.
- **Send to one receiver only.** Users agree to a receiver, and the server
  can't see which one your settings pick. A setting may choose among one
  receiver's own hosts, such as its regions, but not between two companies:
  the second would get events users never agreed to send it. Write a
  plugin for each receiver instead.

## Building

Run `nx build plugin-contract` to build the library.

## Running unit tests

Run `nx test plugin-contract` to execute the unit tests via [Jest](https://jestjs.io).
