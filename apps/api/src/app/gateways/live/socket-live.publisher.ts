import type { LiveFrame, LivePublisher } from '@bge/live';
import { liveTopicRoom, userRoom } from '@bge/live';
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
    const namespace = this.attachedFor(topic, frame);

    // Only the live topic and frame are logged; the data may hold what a subscriber alone may see.
    this.logger.debug(`Live publish: topic=${topic} frame=${frame}`);

    const payload: LiveFrame<Data> = { topic, data };

    namespace.to(liveTopicRoom(topic)).emit(frame, payload);
  }

  /**
   * Sends a signal's frame to everyone following the live topic but the sender,
   * on any socket of theirs (#1549). Not on the `LivePublisher` contract: only
   * the live namespace relays, after checking its sender.
   */
  relay<Data>(topic: string, frame: string, data: Data, senderId: string): void {
    const namespace = this.attachedFor(topic, frame);

    this.logger.debug(`Live relay: topic=${topic} frame=${frame}`);

    const payload: LiveFrame<Data> = { topic, data };

    namespace.to(liveTopicRoom(topic)).except(userRoom(senderId)).emit(frame, payload);
  }

  private attachedFor(topic: string, frame: string): Namespace {
    if (!this.namespace) {
      throw new Error(
        `Cannot publish "${frame}" for live topic "${topic}": the live namespace is not attached yet. The live gateway has not initialised, so publishing during boot is too early.`,
      );
    }

    return this.namespace;
  }
}
