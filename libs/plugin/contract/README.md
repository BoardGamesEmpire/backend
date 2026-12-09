# plugin-contract

This library was generated with [Nx](https://nx.dev).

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

## Building

Run `nx build plugin-contract` to build the library.

## Running unit tests

Run `nx test plugin-contract` to execute the unit tests via [Jest](https://jestjs.io).
