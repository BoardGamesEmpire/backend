# analytics-host

The server's side of an analytics-sink plugin (#49): the check its product must pass to load, which running sinks are analytics recipients and by what id, and the delivery of a batch to them from memory. `@bge/well-known` names the recipients in discovery, and `@bge/analytics` takes the batches.

A sink never learns who sent a batch, and the server stores none.

## Running unit tests

Run `npm run nx test analytics-host` to execute the unit tests via [Jest](https://jestjs.io).
