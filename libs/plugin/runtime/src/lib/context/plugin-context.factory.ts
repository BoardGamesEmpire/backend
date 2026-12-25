import { AuditContextService } from '@bge/actor-context';
import { PluginActivityCounter } from '@bge/database';
import { SecureHttpService } from '@bge/secure-http';
import type {
  PluginActorAccessor,
  PluginActorView,
  PluginConfigAccessor,
  PluginContext,
  PluginEventPublisher,
  PluginLogger,
  PluginSecretAccessor,
} from '@boardgamesempire/plugin-contract';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PluginActivityRecorder } from '../activity/plugin-activity.recorder';
import type { PluginActivitySample } from '../activity/plugin-activity.types';
import { PluginConfigService } from '../config/plugin-config.service';
import { PluginEmitNotDeclaredError } from '../loader/loader.errors';
import { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import { outboundHostsOf } from './outbound-hosts';
import { toPluginActorView } from './plugin-actor-view.projection';
import { buildPluginHttp } from './plugin-http';
import { PluginUnitSettingsReader } from './plugin-unit-settings.reader';
import { createRefusalLog } from './refusal-log';

export interface PluginContextInput {
  /** The plugin row's `installedAt` the loader read: which install the context serves, for its activity (#67). */
  readonly installedAt: Date;

  readonly manifest: PluginManifest;
  readonly pluginId: string;
  readonly slug: string;
}

/**
 * Builds the per-plugin capability surface (#59). One context per loaded
 * plugin, constructed at load time and closed over the plugin's identity —
 * a plugin cannot reach another plugin's config or secrets, emit under another
 * plugin's namespace, or call out to another plugin's hosts (#1083) because
 * the closures simply never carry foreign identity.
 *
 * The context also counts what the plugin does for plugin activity (#67):
 * each outbound call, each emit and each refusal reaches the recorder once,
 * under this plugin's id and slug.
 */
@Injectable()
export class PluginContextFactory {
  private readonly logger = new Logger(PluginContextFactory.name);

  /** An arrow, so the HTTP client can call it detached from the factory. */
  private readonly record = (sample: PluginActivitySample): void => this.activity.record(sample);

  constructor(
    private readonly emitter: EventEmitter2,
    private readonly configService: PluginConfigService,
    private readonly secretSnapshots: PluginSecretSnapshotService,
    private readonly auditContext: AuditContextService,
    private readonly secureHttp: SecureHttpService,
    private readonly activity: PluginActivityRecorder,
    private readonly unitSettings: PluginUnitSettingsReader,
  ) {}

  create(input: PluginContextInput): PluginContext {
    // Copied when the context is made, as the declared emits are: a later
    // mutation of the plugin manifest object must not widen where the plugin
    // may go. The settings are read on every fetch (#1083, #1293).
    const manifest = structuredClone(input.manifest);

    return {
      pluginId: input.pluginId,
      slug: input.slug,
      logger: this.buildLogger(input.slug),
      config: this.buildConfigAccessor(input.slug, input.pluginId),
      secrets: this.buildSecretAccessor(input.slug, input.pluginId),
      events: this.buildEventPublisher(input, input.manifest),
      actor: this.buildActorAccessor(),
      http: buildPluginHttp(
        input.slug,
        input.pluginId,
        input.installedAt,
        () => outboundHostsOf(manifest, this.configService.snapshotFor(input.slug)),
        this.secureHttp,
        this.record,
      ),
    };
  }

  private buildLogger(slug: string): PluginLogger {
    const logger = new Logger(`plugin:${slug}`);

    return {
      debug: (message: string): void => logger.debug(message),
      info: (message: string): void => logger.log(message),
      warn: (message: string): void => logger.warn(message),
      error: (message: string): void => logger.error(message),
    };
  }

  /**
   * The server's settings from their snapshot, and the acting unit's from
   * the database on every call, refused when that unit is not served (#581,
   * #228).
   */
  private buildConfigAccessor(slug: string, pluginId: string): PluginConfigAccessor {
    return {
      current: (): Readonly<Record<string, unknown>> => this.configService.snapshotFor(slug),
      unit: (): Promise<Readonly<Record<string, unknown>>> => this.unitSettings.config(slug, pluginId),
    };
  }

  /**
   * The server's plugin secrets, read from their own snapshot on every call
   * so a rotation reaches a plugin that keeps its context from load time
   * (#581), and the acting unit's, read and judged on every call as its
   * settings are. Never merged into `config`.
   */
  private buildSecretAccessor(slug: string, pluginId: string): PluginSecretAccessor {
    return {
      current: (): Readonly<Record<string, string>> => this.secretSnapshots.snapshotFor(slug),
      unit: (): Promise<Readonly<Record<string, string>>> => this.unitSettings.secrets(slug, pluginId),
    };
  }

  private buildEventPublisher(
    { slug, pluginId, installedAt }: PluginContextInput,
    manifest: PluginManifest,
  ): PluginEventPublisher {
    // Copied into a Set at construction: the allowlist is fixed for the
    // lifetime of the loaded version, and a later mutation of the manifest
    // object must not widen what the plugin may emit.
    const declaredEmits: ReadonlySet<string> = new Set(manifest.events.emits);
    // Once per event name, so a plugin emitting an undeclared event in a
    // loop can't flood the log; every refusal is still counted (#67).
    const logRefusal = createRefusalLog(slug, (line) => this.logger.warn(line));

    return {
      emit: (eventName: string, payload: unknown): void => {
        // The refused name is the plugin's own string, so the refusal
        // carries a fixed reason, never the name. The log line keeps the
        // name, the only place it appears (#67).
        if (!declaredEmits.has(eventName)) {
          logRefusal(eventName, () => `Refused an emit of plugin '${slug}' (undeclared_emit): ${eventName}`);
          this.record({
            pluginId,
            installedAt,
            slug,
            counter: PluginActivityCounter.Refusal,
            label: 'undeclared_emit',
            failed: false,
          });
          throw new PluginEmitNotDeclaredError(slug, eventName);
        }

        // A failed Emit records a listener's failure, not the plugin's: only
        // a listener registered on the emitter directly can throw
        // synchronously into emit(). Nest's @OnEvent wraps its handlers by
        // default, and an async listener's rejection is never seen here. The
        // plugin gets the error as it did before, and the emit still counts
        // once (#67).
        try {
          this.emitter.emit(eventName, payload);
        } catch (err) {
          this.record({
            pluginId,
            installedAt,
            slug,
            counter: PluginActivityCounter.Emit,
            label: eventName,
            failed: true,
          });
          throw err;
        }

        this.record({
          pluginId,
          installedAt,
          slug,
          counter: PluginActivityCounter.Emit,
          label: eventName,
          failed: false,
        });
      },
    };
  }

  private buildActorAccessor(): PluginActorAccessor {
    return {
      // Projected, never the live CLS object — see plugin-actor-view.projection.ts.
      current: (): PluginActorView | null => toPluginActorView(this.auditContext.getActor()),
    };
  }
}
