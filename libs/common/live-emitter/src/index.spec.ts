import * as liveEmitter from './index';

describe('@bge/live-emitter exports (#1538)', () => {
  // The emitter can emit to any room and make sockets join or leave one. The
  // socket.io references check lets its own file through only because nothing
  // outside the lib can reach it (#1533).
  it('keeps the emitter inside the lib, so code outside publishes only through LIVE_PUBLISHER', () => {
    expect(liveEmitter).not.toHaveProperty('CaughtEmitter');
    expect(liveEmitter).toHaveProperty('EmitterLivePublisher');
  });
});
