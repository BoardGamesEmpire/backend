import { Logger } from '@nestjs/common';
import type { Namespace } from 'socket.io';
import { SocketLivePublisher } from './socket-live.publisher';

function fakeNamespace() {
  const excepted: string[] = [];
  const rooms: string[] = [];
  const emitted: Array<{ args: unknown[]; frame: string }> = [];
  const namespaceEmit = jest.fn();
  const namespace = {
    emit: namespaceEmit,
    to: (room: string) => {
      rooms.push(room);
      const emit = (frame: string, ...args: unknown[]) => {
        emitted.push({ frame, args });

        return true;
      };

      return {
        emit,
        except: (without: string) => {
          excepted.push(without);

          return { emit };
        },
      };
    },
  };

  // The publisher only uses `to(...).emit(...)` and `to(...).except(...).emit(...)`; a full socket.io server isn't
  // needed here.
  return { emitted, excepted, namespace: namespace as unknown as Namespace, namespaceEmit, rooms };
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

  it("relays to the live topic's room, leaving out every socket of the sender (#1549)", () => {
    const { emitted, excepted, namespace, namespaceEmit, rooms } = fakeNamespace();
    const publisher = new SocketLivePublisher();
    publisher.attach(namespace);

    publisher.relay('x:1', 'typing', { userId: 'user-1' }, 'user-1');

    expect(rooms).toEqual(['topic:x:1']);
    expect(excepted).toEqual(['user:user-1']);
    expect(emitted).toEqual([{ frame: 'typing', args: [{ topic: 'x:1', data: { userId: 'user-1' } }] }]);
    expect(namespaceEmit).not.toHaveBeenCalled();
  });

  it('logs the live topic and frame of a relay, never the data (#1549)', () => {
    const debug = jest.spyOn(Logger.prototype, 'debug');
    const { namespace } = fakeNamespace();
    const publisher = new SocketLivePublisher();
    publisher.attach(namespace);

    publisher.relay('x:1', 'typing', { secret: 'SENTINEL-DATA' }, 'user-1');

    expect(debug).toHaveBeenCalledWith('Live relay: topic=x:1 frame=typing');
    expect(JSON.stringify(debug.mock.calls)).not.toContain('SENTINEL-DATA');
  });

  it('throws before the gateway has attached its namespace, naming why', () => {
    const publisher = new SocketLivePublisher();

    expect(() => publisher.publish('x:1', 'message', {})).toThrow(/live namespace.*not.*(attached|initialised)/i);
    expect(() => publisher.relay('x:1', 'typing', {}, 'user-1')).toThrow(
      /live namespace.*not.*(attached|initialised)/i,
    );
  });
});
