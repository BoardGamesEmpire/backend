import type { LiveFrame, LivePublisher } from '@bge/live';
import { liveTopicRoom } from '@bge/live';
import { Injectable, Logger } from '@nestjs/common';
import type { Namespace } from 'socket.io';

/**
 * Sends a frame to the room of one live topic and to nobody else (#1533).
 *
 * The live gateway attaches its namespace once it has initialised. A publish
 * before that throws rather than dropping the frame, so a feature that
 * publishes during boot finds out instead of losing the update.
 */
@Injectable()
export class SocketLivePublisher implements LivePublisher {
  private readonly logger = new Logger(SocketLivePublisher.name);
  private namespace: Namespace | undefined;

  attach(namespace: Namespace): void {
    this.namespace = namespace;
  }

  publish<Data>(topic: string, frame: string, data: Data): void {
    if (!this.namespace) {
      throw new Error(
        `Cannot publish "${frame}" for live topic "${topic}": the live namespace is not attached yet. The live gateway has not initialised, so publishing during boot is too early.`,
      );
    }

    // Only the live topic and frame are logged; the data may hold what a subscriber alone may see.
    this.logger.debug(`Live publish: topic=${topic} frame=${frame}`);

    const payload: LiveFrame<Data> = { topic, data };

    this.namespace.to(liveTopicRoom(topic)).emit(frame, payload);
  }
}
