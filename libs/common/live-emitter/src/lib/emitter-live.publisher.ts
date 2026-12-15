import type { LiveFrame, LivePublisher } from '@bge/live';
import { liveTopicRoom, topicOfRoom } from '@bge/live';
import { describeThrown } from '@bge/logger';
import type { Redis } from '@bge/redis';
import { SOCKETS_REDIS_CLIENT } from '@bge/redis';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { CaughtEmitter } from './caught-emitter';

/**
 * The `LivePublisher` of the worker processes, which have no Socket.IO server
 * (#1538). It writes each frame to the Redis stream the api's adapter reads, so
 * the sockets of every api instance following the live topic get it.
 *
 * A frame is a hint, so `publish` stays `void`: a failed write is logged at
 * warn with the live topic and the frame name, and never throws. The data is
 * never logged.
 */
@Injectable()
export class EmitterLivePublisher implements LivePublisher {
  private readonly emitter: CaughtEmitter;
  private readonly logger = new Logger(EmitterLivePublisher.name);

  constructor(@Inject(SOCKETS_REDIS_CLIENT) client: Redis) {
    this.emitter = new CaughtEmitter(client, (error, rooms, frame) => {
      const topic = (rooms[0] !== undefined ? topicOfRoom(rooms[0]) : null) ?? 'unknown';
      this.warnFailure(topic, frame, error);
    });
  }

  publish<Data>(topic: string, frame: string, data: Data): void {
    this.logger.debug(`Live publish: topic=${topic} frame=${frame}`);
    try {
      this.emitter.to(liveTopicRoom(topic)).emit(frame, { data, topic } satisfies LiveFrame<Data>);
    } catch (error) {
      // The emitter refuses reserved event names (`connect`, `disconnect`, ...)
      // synchronously, before any write, so `publish` would throw (#1538).
      this.warnFailure(topic, frame, error);
    }
  }

  private warnFailure(topic: string, frame: string, error: unknown): void {
    this.logger.warn(`Live publish failed: topic=${topic} frame=${frame}: ${describeThrown(error)}`);
  }
}
