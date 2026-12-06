import { Logger } from '@nestjs/common';
import type { Namespace } from 'socket.io';
import { SocketLivePublisher } from './socket-live.publisher';

function fakeNamespace() {
  const rooms: string[] = [];
  const emitted: Array<{ args: unknown[]; frame: string }> = [];
  const namespaceEmit = jest.fn();
  const namespace = {
    emit: namespaceEmit,
    to: (room: string) => {
      rooms.push(room);

      return {
        emit: (frame: string, ...args: unknown[]) => {
          emitted.push({ frame, args });

          return true;
        },
      };
    },
  };

  // The publisher only uses `to(...).emit(...)`; a full socket.io server isn't needed here.
  return { emitted, namespace: namespace as unknown as Namespace, namespaceEmit, rooms };
}

describe('SocketLivePublisher (#1533)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'debug').mockReturnValue(undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("emits only to the live topic's room, as { topic, data } (#1533)", () => {
    const { emitted, namespace, namespaceEmit, rooms } = fakeNamespace();
    const publisher = new SocketLivePublisher();
    publisher.attach(namespace);

    publisher.publish('x:1', 'message', { text: 'hi' });

    expect(rooms).toEqual(['topic:x:1']);
    expect(emitted).toEqual([{ frame: 'message', args: [{ topic: 'x:1', data: { text: 'hi' } }] }]);
    expect(namespaceEmit).not.toHaveBeenCalled();
  });

  it('logs the live topic and frame, never the data', () => {
    const debug = jest.spyOn(Logger.prototype, 'debug');
    const { namespace } = fakeNamespace();
    const publisher = new SocketLivePublisher();
    publisher.attach(namespace);

    publisher.publish('x:1', 'message', { secret: 'SENTINEL-DATA' });

    expect(debug).toHaveBeenCalledWith('Live publish: topic=x:1 frame=message');
    expect(JSON.stringify(debug.mock.calls)).not.toContain('SENTINEL-DATA');
  });

  it('throws before the gateway has attached its namespace, naming why', () => {
    const publisher = new SocketLivePublisher();

    expect(() => publisher.publish('x:1', 'message', {})).toThrow(/live namespace.*not.*(attached|initialised)/i);
  });
});
