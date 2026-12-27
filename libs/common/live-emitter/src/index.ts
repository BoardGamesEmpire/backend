// `CaughtEmitter` stays inside the lib: it can emit to any room and make sockets
// join or leave one, around the check that decides who may be in it. Code
// outside publishes through `LIVE_PUBLISHER` (#1533, #1538).
export * from './lib/count-followers';
export * from './lib/emitter-live.publisher';
export * from './lib/live-emitter.module';
export * from './lib/live-presence.module';
export * from './lib/live-presence.recorder';
export * from './lib/redis-live.presence';
