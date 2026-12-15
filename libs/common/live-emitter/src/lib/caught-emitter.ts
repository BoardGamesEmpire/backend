import { LIVE_NAMESPACE_PATH, SOCKET_IO_STREAM } from '@bge/live';
import type { Redis } from '@bge/redis';
import type { BroadcastOperator } from '@socket.io/redis-streams-emitter';
import { Emitter } from '@socket.io/redis-streams-emitter';
import { MessageType } from '@socket.io/redis-streams-emitter/dist/adapter-types';

/** What the emitter hands `publish`: a cluster message, before it adds the sender and the namespace. */
type EmitterMessage = Parameters<ConstructorParameters<typeof BroadcastOperator>[0]>[0];

/**
 * Called when a write to the stream failed, with the rooms and the frame name
 * the write was for. Both are empty for a message that isn't a broadcast, which
 * `LivePublisher` never sends (#1538).
 */
export type EmitterFailureHandler = (error: unknown, rooms: readonly string[], frame: string) => void;

/**
 * The redis-streams emitter, with its failed writes handed to a callback
 * instead of left as unhandled rejections (#1538).
 *
 * `BroadcastOperator.emit` calls the emitter's `publish` and drops the promise
 * it returns, so a write that Redis refuses, or can't be reached for, would
 * otherwise be an unhandled rejection in a process whose import job already
 * finished. A frame is a hint, so the caller logs it and goes on.
 *
 * The emitter (0.1.1) has no `streamCount` and writes only to the base stream.
 * The api's adapter is pinned to that one stream, with the same name and cap
 * from `@bge/live`.
 */
export class CaughtEmitter extends Emitter {
  constructor(
    client: Redis,
    private readonly onFailure: EmitterFailureHandler,
  ) {
    super(client, { maxLen: SOCKET_IO_STREAM.maxLen, streamName: SOCKET_IO_STREAM.name }, LIVE_NAMESPACE_PATH);
  }

  protected override publish(message: EmitterMessage): Promise<void> {
    const [rooms, frame] = message.type === MessageType.BROADCAST ? broadcastOf(message.data) : [[], ''];

    try {
      // `super.publish` is typed `any`: it is the XADD promise, which rejects when Redis does (#1538).
      return Promise.resolve(super.publish(message)).then(
        () => undefined,
        (error: unknown) => this.onFailure(error, rooms, frame),
      );
    } catch (error) {
      // A client that throws before it returns a promise is a failed write too (#1538).
      this.onFailure(error, rooms, frame);
      return Promise.resolve();
    }
  }
}

function broadcastOf(data: { opts: { rooms: string[] }; packet: unknown }): [readonly string[], string] {
  const packet = data.packet;
  const first =
    typeof packet === 'object' && packet !== null && 'data' in packet && Array.isArray(packet.data)
      ? packet.data[0]
      : undefined;

  return [data.opts.rooms, typeof first === 'string' ? first : ''];
}
