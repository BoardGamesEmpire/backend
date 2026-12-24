import { MutationEvent } from '@bge/actor-context';
import type { PluginRegistrySource } from '@bge/database';
import { ResourceType } from '@bge/database';
import { recordedLink } from '../receive/plugin-artifact.receiver';

/**
 * Domain mutation events for registry sources (#1101), one for each server
 * admin write, so each is audited with who did it.
 *
 * Payloads carry ROW STATE only; the acting server admin, source, and
 * correlationId live in CLS and are read at handle time by
 * `AuditPersistenceListener`, never on the payload.
 */

/**
 * A registry source as its events carry it: what a server admin decides about
 * it and who it is. The address is without its query or fragment, where a
 * token may sit. The fetch bookkeeping stays out, since a read changes it and
 * is no one's write.
 */
export type PluginRegistrySourceSnapshot = Pick<
  PluginRegistrySource,
  'enabled' | 'id' | 'indexUrl' | 'name' | 'official' | 'releaseChannels' | 'slug'
>;

export const pluginRegistrySourceSnapshot = ({
  enabled,
  id,
  indexUrl,
  name,
  official,
  releaseChannels,
  slug,
}: PluginRegistrySource): PluginRegistrySourceSnapshot => ({
  id,
  slug,
  name,
  indexUrl: recordedLink(indexUrl),
  official,
  enabled,
  releaseChannels,
});

/**
 * EventEmitter2 names for registry sources: the INTERNAL domain-event names
 * (audit and in-process listeners), not webhook wire names.
 */
export enum PluginRegistrySourceEvents {
  Added = 'plugin_registry_source.added',
  Updated = 'plugin_registry_source.updated',
  Removed = 'plugin_registry_source.removed',
}

/** Emitted once, after the insert, when a server admin adds a registry source. */
export class PluginRegistrySourceAddedEvent extends MutationEvent<PluginRegistrySourceSnapshot> {
  static readonly eventName = PluginRegistrySourceEvents.Added;
  declare readonly before: null;
  declare readonly after: PluginRegistrySourceSnapshot;
  readonly subject = ResourceType.PluginRegistrySource;
  readonly subjectId: string;

  constructor(after: PluginRegistrySourceSnapshot, initiatedAt: Date) {
    super(null, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/**
 * Emitted once, after commit, when a server admin switches a registry source
 * on or off or changes its release channels. A change that leaves both as they
 * were emits nothing.
 */
export class PluginRegistrySourceUpdatedEvent extends MutationEvent<PluginRegistrySourceSnapshot> {
  static readonly eventName = PluginRegistrySourceEvents.Updated;
  declare readonly before: PluginRegistrySourceSnapshot;
  declare readonly after: PluginRegistrySourceSnapshot;
  readonly subject = ResourceType.PluginRegistrySource;
  readonly subjectId: string;

  constructor(before: PluginRegistrySourceSnapshot, after: PluginRegistrySourceSnapshot, initiatedAt: Date) {
    super(before, after, initiatedAt);
    this.subjectId = after.id;
  }
}

/** Emitted once, after commit, when a server admin removes a registry source. */
export class PluginRegistrySourceRemovedEvent extends MutationEvent<PluginRegistrySourceSnapshot> {
  static readonly eventName = PluginRegistrySourceEvents.Removed;
  declare readonly before: PluginRegistrySourceSnapshot;
  declare readonly after: null;
  readonly subject = ResourceType.PluginRegistrySource;
  readonly subjectId: string;

  constructor(before: PluginRegistrySourceSnapshot, initiatedAt: Date) {
    super(before, null, initiatedAt);
    this.subjectId = before.id;
  }
}
