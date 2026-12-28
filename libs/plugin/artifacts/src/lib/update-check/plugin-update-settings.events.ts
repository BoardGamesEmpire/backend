import { MutationEvent } from '@bge/actor-context';
import type { Plugin } from '@bge/database';
import { ResourceType } from '@bge/database';

/**
 * What a server admin decides about a plugin's updates (#1099), audited with who
 * decided it. Outside the plugin lifecycle events: neither setting changes what
 * the plugin does.
 *
 * Payloads carry ROW STATE only; the acting server admin, source and
 * correlationId live in CLS and are read at handle time by
 * `AuditPersistenceListener`, never on the payload.
 */
export type PluginUpdateSettingsSnapshot = Readonly<
  Pick<Plugin, 'extraReleaseChannels' | 'id' | 'slug' | 'updateCheckEnabled'>
>;

/** EventEmitter2 names: the INTERNAL domain-event names, not webhook wire names. */
export enum PluginUpdateSettingsEvents {
  Changed = 'plugin_update_settings.changed',
}

/** Emitted once, after commit, when a server admin changes a plugin's update settings. */
export class PluginUpdateSettingsChangedEvent extends MutationEvent<Plugin> {
  static readonly eventName = PluginUpdateSettingsEvents.Changed;
  declare readonly before: PluginUpdateSettingsSnapshot;
  declare readonly after: PluginUpdateSettingsSnapshot;
  readonly subject = ResourceType.Plugin;
  readonly subjectId: string;

  constructor(before: PluginUpdateSettingsSnapshot, after: PluginUpdateSettingsSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}
