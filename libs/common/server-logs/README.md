# @bge/server-logs

Lets a server admin follow the server's log while it runs (#876): what all four process roles write, by level, as it is written. Nothing is stored.

`ServerLogsModule.forRoot({ logger, processRole })` goes into each process role's root module. It needs `SOCKETS_REDIS_CLIENT`. Every 2 seconds it asks which levels are followed, logs at the lowest of them for as long as they are, gathers the matching records for 250 ms and publishes them on a Redis pub/sub channel. The lib also holds what both ends share: the levels, the live topics `server:logs:<level>`, the channel name and the message's schema.

The api delivers: `apps/api/src/app/gateways/live/` holds the live topic type, which admits whoever may `manage` the `ServerLog` resource type, and the relay, which subscribes to the channel and emits to its own sockets. [docs/REDIS.md](../../../docs/REDIS.md#server-logs) describes what crosses Redis.

## Nothing here may log

Nothing in this lib logs, through pino, Nest's `Logger` or `console`, and neither does anything it calls on the way to a publish, but for one line: the shared Redis client logs the first failure of an outage (`RedisModule`), and nothing more until it is connected again. A line it logged would be one more record to publish, without end. So a failed check means nobody follows, and a failed publish loses its records, both in silence. The same goes for the api's delivery of each record and frame.

## What a follower gets

A `server-logs:records` frame: `{ topic, data: { dropped, instance, level, processRole, records } }`, each record `{ fields, message, time, truncated }`.

- `instance` tells apart the processes of one process role, and is new at each start.
- A record holds the line as it was redacted for stdout, without request and response headers or the client's address.
- Of an error, `fields.err`, a record keeps only `type`, `message`, `stack` and `code`. An error from an HTTP or gRPC client carries its request along, headers and credentials included, where redaction doesn't reach. stdout has the whole error.
- A record over 16,384 characters keeps its message, context and error, each cut short, and is marked `truncated`. A line over 262,144 characters isn't read at all.
- A flush holds at most 500 records and 262,144 characters, and a connection at most 16 waiting frames. `dropped` counts the records of the level left out for either reason, so `records` can be empty while `dropped` isn't 0. What a follower's own connection missed arrives with the next frame of that level, so it stays unreported while nothing more is logged at it. It is forgotten once the socket stops following that level.
