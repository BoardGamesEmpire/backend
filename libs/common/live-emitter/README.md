# @bge/live-emitter

Publishes live topic frames (#1533) from processes that have no Socket.IO server, the worker and the gateway worker (#1538). `LiveEmitterModule` provides `LIVE_PUBLISHER` over `@socket.io/redis-streams-emitter`, which writes to the Redis stream the api's adapter reads, so a frame reaches the sockets of every api instance. The api provides its own `LIVE_PUBLISHER`.

It also answers whether anyone follows a live topic (#1538). `LIVE_PRESENCE` reads a per-topic sorted set of api instances with an unexpired entry, in one Redis call. The api imports `LivePresenceModule`, which adds the reader and the `LivePresenceRecorder` that writes this instance's entries from its adapter's room events. The worker processes get the reader alone from `LiveEmitterModule`. A failed read answers "watched": a wasted publish costs less than a frame dropped for someone waiting on it.

`countFollowers` reads the same entries for several live topics in one pipeline, and rejects when it can't, leaving the answer to its caller (#876).

A frame is a hint: a write that fails is logged at warn with the live topic and frame name, never the data, and never throws.
