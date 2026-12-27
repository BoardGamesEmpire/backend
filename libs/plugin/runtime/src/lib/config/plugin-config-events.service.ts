import { describeThrown } from '@bge/logger';
import type { Redis } from '@bge/redis';
import { CACHE_REDIS_CLIENT } from '@bge/redis';
import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { z } from 'zod';
import { PLUGIN_CONFIG_UPDATE_CHANNEL } from './plugin-config.constants';

/** Message published after a plugin's server-scope config commit. */
export const pluginConfigReloadEventSchema = z
  .object({
    slug: z.string().min(1),
  })
  .readonly();

export type PluginConfigReloadEvent = z.infer<typeof pluginConfigReloadEventSchema>;

export type PluginConfigReloadHandler = (event: PluginConfigReloadEvent) => void | Promise<void>;

/**
 * Cross-process invalidation for per-plugin config snapshots. Mirrors
 * `SafeHttpPolicyEventsService` deliberately — same connection tier (cache
 * client), same publish-on-mutation / subscribe-and-reload shape, same
 * failure semantics (publish failures are logged, never thrown: the DB row
 * is the source of truth and a missed notification means subscribers stay
 * on the prior snapshot until the interval backstop).
 *
 * ioredis subscribe mode blocks other commands on the same connection, so
 * the first `subscribe()` calls `.duplicate()` for a dedicated subscriber
 * connection owned by this service. Every subscriber shares it: the server's
 * settings snapshot and its secrets snapshot both refresh on this channel,
 * each on its own (#581), and each message is handed to every subscriber.
 * The connection closes when the last subscriber leaves.
 */
@Injectable()
export class PluginConfigEventsService implements OnModuleDestroy {
  private readonly logger = new Logger(PluginConfigEventsService.name);

  /** One entry per `subscribe()` call, so the same handler subscribed twice leaves twice. */
  private readonly subscribers = new Set<{ readonly handler: PluginConfigReloadHandler }>();

  /** The subscription being set up, which subscribers arriving meanwhile wait on rather than open their own. */
  private connecting?: Promise<void>;

  private refused = false;
  private subscriberConnection?: Redis;

  constructor(@Inject(CACHE_REDIS_CLIENT) private readonly redis: Redis) {}

  async onModuleDestroy(): Promise<void> {
    this.subscribers.clear();
    // A connection still being opened is closed once it is up, not left
    // running; one that fails to open has nothing to close.
    await this.connecting?.catch(() => undefined);
    await this.closeConnection();
  }

  async publish(event: PluginConfigReloadEvent): Promise<void> {
    try {
      await this.redis.publish(PLUGIN_CONFIG_UPDATE_CHANNEL, JSON.stringify(event));
      this.logger.debug(`Published config reload for plugin '${event.slug}'`);
    } catch (err) {
      this.logger.error(`Failed to publish config reload: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Subscribe to config-reload events. The handler runs for every message
   * including locally published ones; handlers must be idempotent. A
   * handler that throws is logged and keeps no other subscriber from the
   * message.
   *
   * Answers an unsubscribe for this subscriber alone; the last one to leave
   * closes the connection. A subscribe whose connection fails rethrows and
   * leaves nothing behind, so the caller may retry.
   */
  async subscribe(handler: PluginConfigReloadHandler): Promise<() => Promise<void>> {
    const subscriber = { handler };
    this.subscribers.add(subscriber);

    try {
      await this.connect();
    } catch (err) {
      this.subscribers.delete(subscriber);
      throw err;
    }

    return async () => {
      if (this.subscribers.delete(subscriber) && this.subscribers.size === 0) {
        await this.closeConnection();
      }
    };
  }

  /** Opens the shared subscription, or waits for the one being opened. */
  private async connect(): Promise<void> {
    if (this.subscriberConnection) {
      return;
    }

    this.connecting ??= this.openConnection().finally(() => {
      this.connecting = undefined;
    });

    await this.connecting;
  }

  private async openConnection(): Promise<void> {
    // Not the driver's own resubscribe: it leaves a rejection unhandled, which ends the process (#2021).
    const connection = this.redis.duplicate({ autoResubscribe: false });
    // A duplicate has none of the client's listeners; without an `error` one each failed reconnect goes to stderr.
    connection.on('error', () => undefined);

    // Attached BEFORE subscribing so no message can land in the window
    // between the subscription taking effect and the listener existing.
    connection.on('message', (channel: string, message: string) => {
      if (channel !== PLUGIN_CONFIG_UPDATE_CHANNEL) {
        return;
      }

      const event = this.decode(message);
      if (!event) {
        return;
      }

      for (const { handler } of [...this.subscribers]) {
        void this.deliver(handler, event);
      }
    });

    try {
      await connection.subscribe(PLUGIN_CONFIG_UPDATE_CHANNEL);
    } catch (err) {
      // A failed subscribe must not leave the instance stuck: without this
      // the field would stay set and every retry would report an active
      // subscription that does not exist. Discard the dead connection and
      // let the caller decide whether to retry.
      await connection.quit().catch(() => undefined);
      throw err;
    }

    // Only now is the subscription real — publish the field last.
    this.subscriberConnection = connection;
    connection.on('ready', () => void this.resubscribe(connection));

    this.logger.log(`Subscribed to ${PLUGIN_CONFIG_UPDATE_CHANNEL}`);
  }

  /** Never rejects, and leaves a closed connection alone. A refusal is logged once, however often it repeats. */
  private async resubscribe(connection: Redis): Promise<void> {
    if (connection !== this.subscriberConnection) {
      return;
    }

    try {
      await connection.subscribe(PLUGIN_CONFIG_UPDATE_CHANNEL);
      this.refused = false;
    } catch (error) {
      // Closing the connection rejects a subscribe that Redis never answered.
      if (connection === this.subscriberConnection && !this.refused) {
        this.refused = true;
        this.logger.warn(`Could not subscribe to ${PLUGIN_CONFIG_UPDATE_CHANNEL} again: ${describeThrown(error)}`);
      }
    }
  }

  /** Runs one subscriber's handler, logging its failure so the others still get the message. */
  private async deliver(handler: PluginConfigReloadHandler, event: PluginConfigReloadEvent): Promise<void> {
    try {
      await handler(event);
    } catch (err) {
      this.logger.error(`Failed to handle config reload message: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async closeConnection(): Promise<void> {
    const connection = this.subscriberConnection;
    if (!connection) {
      return;
    }

    this.subscriberConnection = undefined;

    // Separate try blocks: a rejecting unsubscribe (Redis already gone)
    // must not skip quit() and leak the duplicated connection.
    try {
      await connection.unsubscribe(PLUGIN_CONFIG_UPDATE_CHANNEL);
    } catch (err) {
      this.logger.warn(`Error unsubscribing during cleanup: ${err instanceof Error ? err.message : err}`);
    }

    try {
      await connection.quit();
    } catch (err) {
      this.logger.warn(`Error closing subscriber connection: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Parses a message from the channel, or returns `undefined` after logging
   * one error line that names the channel. A message is outside data until
   * its schema accepts it, so invalid JSON and a failed schema are both
   * dropped the same way, without reaching the handler (#1322).
   */
  private decode(message: string): PluginConfigReloadEvent | undefined {
    let payload: unknown;
    try {
      payload = JSON.parse(message);
    } catch (err) {
      this.logger.error(
        `Dropped a message on ${PLUGIN_CONFIG_UPDATE_CHANNEL} that is not JSON: ${err instanceof Error ? err.message : err}`,
      );

      return undefined;
    }

    const parsed = pluginConfigReloadEventSchema.safeParse(payload);
    if (!parsed.success) {
      this.logger.error(
        `Dropped a message on ${PLUGIN_CONFIG_UPDATE_CHANNEL} that fails its schema: ${z.prettifyError(parsed.error)}`,
      );

      return undefined;
    }

    return parsed.data;
  }
}
