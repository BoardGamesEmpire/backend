# @bge/live-emitter

Publishes live topic frames (#1533) from processes that have no Socket.IO server, the worker and the gateway worker (#1538). `LiveEmitterModule` provides `LIVE_PUBLISHER` over `@socket.io/redis-streams-emitter`, which writes to the Redis stream the api's adapter reads, so a frame reaches the sockets of every api instance. The api provides its own `LIVE_PUBLISHER` and doesn't import this lib.

A frame is a hint: a write that fails is logged at warn with the live topic and frame name, never the data, and never throws.
