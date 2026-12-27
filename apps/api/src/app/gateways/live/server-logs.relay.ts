import type { LiveFrame } from '@bge/live';
import { liveTopicRoom } from '@bge/live';
import { describeThrown } from '@bge/logger';
import type { Redis } from '@bge/redis';
import { SOCKETS_REDIS_CLIENT } from '@bge/redis';
import type { ServerLogFrameData, ServerLogLevel, ServerLogMessage } from '@bge/server-logs';
import {
  SERVER_LOG_LEVELS,
  serverLogChannel,
  ServerLogFrames,
  serverLogMessageSchema,
  serverLogTopic,
} from '@bge/server-logs';
import type { BeforeApplicationShutdown } from '@nestjs/common';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Namespace, Socket } from 'socket.io';

/**
 * How many frames may wait on one connection. More are left out and counted,
 * so a client that reads slower than the server logs costs a bounded amount of
 * memory.
 */
const MAX_QUEUED_FRAMES = 16;

/** The frames sent on a connection since it last handed what was waiting to its transport. */
interface FrameQueue {
  frames: number;
}

/**
 * Sends the server's log records to this api process's own sockets that follow
 * them (#876). Every process role publishes its records on a Redis pub/sub
 * channel. Each api process subscribes to it, and emits to each follower's
 * socket itself. So unlike a frame of a `LivePublisher`, a record is never
 * written to the Redis stream the api processes share, which is stored.
 *
 * Frames aren't `volatile`: that drops a frame while the connection is still
 * writing the last one, so of six levels sent in one tick only one arrived. The
 * relay counts what waits on each connection instead, and tells the follower
 * how many records it left out.
 *
 * Nothing is logged per message or per frame: the line would be a record of
 * its own, sent back here, without end.
 */
@Injectable()
export class ServerLogsRelay implements BeforeApplicationShutdown {
  private closed = false;
  private readonly logger = new Logger(ServerLogsRelay.name);

  /** The records each socket missed since its last frame of a level, by level. */
  private readonly missed = new WeakMap<Socket, Map<ServerLogLevel, number>>();

  /** By connection, not by socket: a client may leave and rejoin the namespace on one connection. */
  private readonly queues = new WeakMap<Socket['conn'], FrameQueue>();

  private refused = false;
  private subscriber: Redis | undefined;
  private warned = false;

  constructor(@Inject(SOCKETS_REDIS_CLIENT) private readonly client: Pick<Redis, 'duplicate' | 'options'>) {}

  /**
   * Subscribes on a connection of its own, since a subscribed one takes no
   * other command, and doesn't wait for it: the api starts without Redis
   * answering. The connection reconnects by itself, and subscribes each time it
   * is ready. The driver could subscribe again by itself too, but handles no
   * rejection of it, such as a refusal or a disconnect meanwhile, and one that
   * nobody handles ends the process. The subscribe may wait for Redis for as
   * long as it takes, so the connection has neither the shared client's command
   * timeout nor its retry limit.
   */
  attach(namespace: Namespace): void {
    const channel = serverLogChannel(this.client.options.db ?? 0);
    const subscriber = this.client.duplicate({
      autoResubscribe: false,
      commandTimeout: undefined,
      maxRetriesPerRequest: null,
    });
    this.subscriber = subscriber;

    namespace.adapter.on('leave-room', (room: string, id: string) => this.forgetMissed(namespace, room, id));

    // A duplicate has none of the client's listeners, and without one for
    // `error` the driver prints every failed reconnect to stderr.
    subscriber.on('error', () => undefined);
    subscriber.on('message', (_channel: string, message: string) => this.relay(namespace, channel, message));
    subscriber.on('ready', () => void this.subscribe(subscriber, channel));
  }

  /**
   * Drops the connection and waits for nothing. With Redis down, a pending
   * subscribe never settles, and neither would `quit()`.
   */
  beforeApplicationShutdown(): void {
    this.closed = true;
    this.subscriber?.disconnect();
  }

  /** Never rejects. A refusal is logged once, however often the connection comes back to the same one. */
  private async subscribe(subscriber: Redis, channel: string): Promise<void> {
    try {
      await subscriber.subscribe(channel);
      this.refused = false;
    } catch (error) {
      // Shutdown rejects a subscribe that Redis never answered.
      if (!this.closed && !this.refused) {
        this.refused = true;
        this.logger.warn(`Could not subscribe to ${channel}, so nobody gets server logs: ${describeThrown(error)}`);
      }
    }
  }

  /** One pub/sub message to its followers here. It never throws into the driver, which would end the process. */
  private relay(namespace: Namespace, channel: string, message: string): void {
    let payload: unknown;
    try {
      payload = JSON.parse(message);
    } catch {
      // Not the error's own text: it quotes the message, which is log text.
      this.warnOnce(channel, 'it is not JSON');

      return;
    }

    try {
      const parsed = serverLogMessageSchema.safeParse(payload);
      if (parsed.success) {
        this.deliver(namespace, parsed.data);
      } else {
        // The first problem alone: a message holds up to 500 records, each with problems of its own.
        const [issue] = parsed.error.issues;
        this.warnOnce(channel, `${issue?.message} at "${issue?.path.join('.')}"`);
      }
    } catch (error) {
      this.warnOnce(channel, describeThrown(error));
    }
  }

  private deliver(namespace: Namespace, message: ServerLogMessage): void {
    for (const level of SERVER_LOG_LEVELS) {
      const batch = message.levels[level];
      if (!batch) {
        continue;
      }

      const { instance, processRole } = message;
      for (const id of namespace.adapter.rooms.get(liveTopicRoom(serverLogTopic(level))) ?? []) {
        const socket = namespace.sockets.get(id);
        if (socket) {
          this.send(socket, { ...batch, instance, level, processRole });
        }
      }
    }
  }

  /**
   * Sends one frame, or, with too many waiting, adds its records to what the
   * socket missed of that level, for the next frame that goes out to report.
   */
  private send(socket: Socket, batch: ServerLogFrameData): void {
    const { level, records } = batch;
    const missed = this.missedBy(socket);
    const dropped = batch.dropped + (missed.get(level) ?? 0);
    const queue = this.queueOf(socket.conn);
    if (queue.frames >= MAX_QUEUED_FRAMES) {
      missed.set(level, dropped + records.length);

      return;
    }

    missed.delete(level);
    // Counted before the emit: on an idle connection `drain` fires inside it.
    queue.frames += 1;
    const frame: LiveFrame<ServerLogFrameData> = { data: { ...batch, dropped }, topic: serverLogTopic(level) };
    // The socket's own emit, not a room's, which would go through the adapter to the shared stream.
    socket.emit(ServerLogFrames.Records, frame);
  }

  /** A socket that follows a level again starts from nothing missed. */
  private forgetMissed(namespace: Namespace, room: string, id: string): void {
    const level = SERVER_LOG_LEVELS.find((each) => liveTopicRoom(serverLogTopic(each)) === room);
    const socket = namespace.sockets.get(id);
    if (level && socket) {
      this.missed.get(socket)?.delete(level);
    }
  }

  private missedBy(socket: Socket): Map<ServerLogLevel, number> {
    const existing = this.missed.get(socket);
    if (existing) {
      return existing;
    }

    const created = new Map<ServerLogLevel, number>();
    this.missed.set(socket, created);

    return created;
  }

  /**
   * The connection's queue, watched from its first frame. engine.io emits
   * `drain` each time it hands everything waiting to the transport: at once
   * when the transport is free, and otherwise when it has written the last lot,
   * or, over long polling, when the next poll arrives. The connection stays the
   * same object when its transport is upgraded.
   */
  private queueOf(connection: Socket['conn']): FrameQueue {
    const existing = this.queues.get(connection);
    if (existing) {
      return existing;
    }

    const created: FrameQueue = { frames: 0 };
    this.queues.set(connection, created);
    connection.on('drain', () => {
      created.frames = 0;
    });

    return created;
  }

  /** Once per process: the next line would be a record too, and a sender that is wrong once is wrong every time. */
  private warnOnce(channel: string, problem: string): void {
    if (!this.warned) {
      this.warned = true;
      this.logger.warn(`Dropped a message on ${channel}, and will not report another: ${problem}`);
    }
  }
}
