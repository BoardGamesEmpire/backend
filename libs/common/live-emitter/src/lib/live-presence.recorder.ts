import { LIVE_PRESENCE_HEARTBEAT_MS, LIVE_PRESENCE_TTL_MS, livePresenceKey, topicOfRoom } from '@bge/live';
import { describeThrown } from '@bge/logger';
import type { Redis } from '@bge/redis';
import { SOCKETS_REDIS_CLIENT } from '@bge/redis';
import type { BeforeApplicationShutdown } from '@nestjs/common';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { WRITE_PRESENCE_SCRIPT } from './live-presence.scripts';

/**
 * What the recorder needs of the live namespace: its adapter's room events.
 * Typed by that alone, not as socket.io's `Namespace`, so the recorder holds
 * nothing it could emit to a room with, which is what the api's check on who
 * references socket.io keeps feature code from doing (#1533, #1538).
 */
export interface PresenceNamespace {
  readonly adapter: {
    on(event: 'create-room' | 'delete-room', listener: (room: string) => void): unknown;
  };
}

/**
 * Writes this api instance's presence for each live topic one of its sockets
 * follows (#1538): a member of the sorted set `bge:live:presence:<topic>`,
 * scored by when it expires on Redis's own clock (`WRITE_PRESENCE_SCRIPT`),
 * which also drops the entries that have already expired.
 *
 * It reads the namespace adapter's `create-room` and `delete-room`, which fire
 * when a room gets its first socket and loses its last. They fire for every way
 * a socket joins or leaves, a disconnect included: the socket leaves its rooms
 * through `delAll`, which ends in `delete-room`. So presence needs no hook in
 * the gateway's subscribe, unsubscribe or disconnect handling.
 *
 * Each handler sends its write before it returns, on one client, so Redis
 * applies the writes in the order the room events happened. A late add can't
 * undo a delete that came after it. A failed write is logged at warn and never
 * thrown: the handler runs inside socket.io's join and leave, which a throw
 * would break. An add that fails leaves the live topic unrecorded until the
 * next heartbeat writes it.
 *
 * An entry lasts {@link LIVE_PRESENCE_TTL_MS} and a heartbeat refreshes every
 * held live topic, so an instance that dies without cleaning up stops counting
 * after the TTL, and its key's own expiry is pushed out by the next write.
 */
@Injectable()
export class LivePresenceRecorder implements BeforeApplicationShutdown {
  /** This api instance's member in every presence set. */
  readonly instanceId = randomUUID();

  private closed = false;
  private readonly held = new Set<string>();
  private heartbeat: NodeJS.Timeout | undefined;
  private readonly logger = new Logger(LivePresenceRecorder.name);

  constructor(@Inject(SOCKETS_REDIS_CLIENT) private readonly client: Redis) {}

  /** Starts recording from the live namespace's rooms, and the heartbeat. */
  attach(namespace: PresenceNamespace): void {
    namespace.adapter.on('create-room', (room: string) => this.onCreateRoom(room));
    namespace.adapter.on('delete-room', (room: string) => this.onDeleteRoom(room));

    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => this.refresh(), LIVE_PRESENCE_HEARTBEAT_MS);
      this.heartbeat.unref();
    }
  }

  /**
   * Removes this instance from every live topic it holds, before the shared
   * client quits (`RedisLifecycleManager` quits it on application shutdown), so
   * a clean stop doesn't leave entries to expire. A pipeline, not a
   * transaction, for the reason {@link writeEntries} gives. The client's
   * command timeout bounds the wait, so a Redis that stops answering costs a
   * warning, not the shutdown.
   */
  async beforeApplicationShutdown(): Promise<void> {
    this.closed = true;
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;

    const topics = [...this.held];
    this.held.clear();

    if (topics.length === 0) {
      return;
    }

    await this.send(topics, () => {
      const batch = this.client.pipeline();
      for (const topic of topics) {
        batch.zrem(livePresenceKey(topic), this.instanceId);
      }

      return batch.exec();
    });
  }

  private onCreateRoom(room: string): void {
    const topic = topicOfRoom(room);
    if (topic === null || this.closed) {
      return;
    }

    this.held.add(topic);
    void this.send([topic], () => this.writeEntries([topic]));
  }

  private onDeleteRoom(room: string): void {
    const topic = topicOfRoom(room);
    if (topic === null || this.closed) {
      return;
    }

    this.held.delete(topic);
    void this.send([topic], () => this.client.zrem(livePresenceKey(topic), this.instanceId));
  }

  private refresh(): void {
    if (this.held.size === 0) {
      return;
    }

    const topics = [...this.held];
    void this.send(topics, () => this.writeEntries(topics));
  }

  /**
   * One pipeline with a write script for each live topic. Not a transaction:
   * each script reaches only its own key, so the keys may sit in different
   * slots, and one topic's entry needs nothing of another's.
   */
  private writeEntries(topics: readonly string[]): Promise<unknown> {
    const batch = this.client.pipeline();
    for (const topic of topics) {
      batch.eval(WRITE_PRESENCE_SCRIPT, 1, livePresenceKey(topic), this.instanceId, LIVE_PRESENCE_TTL_MS);
    }

    return batch.exec();
  }

  /**
   * Starts a write and turns every way it can fail into a warn: a throw before
   * it is sent, a rejection, and a command in a delivered batch that Redis
   * refused.
   */
  private async send(topics: readonly string[], write: () => Promise<unknown>): Promise<void> {
    try {
      const results = await write();
      const refused = Array.isArray(results) ? results.find((result) => Array.isArray(result) && result[0]) : undefined;
      if (refused) {
        this.warnFailure(topics, refused[0]);
      }
    } catch (error) {
      this.warnFailure(topics, error);
    }
  }

  private warnFailure(topics: readonly string[], error: unknown): void {
    this.logger.warn(`Live presence write failed: topic=${topics.join(',')}: ${describeThrown(error)}`);
  }
}
