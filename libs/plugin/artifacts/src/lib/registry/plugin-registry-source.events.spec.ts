import type { PluginRegistrySource } from '@bge/database';
import { ResourceType } from '@bge/database';
import {
  PluginRegistrySourceAddedEvent,
  PluginRegistrySourceEvents,
  PluginRegistrySourceRemovedEvent,
  pluginRegistrySourceSnapshot,
  PluginRegistrySourceUpdatedEvent,
} from './plugin-registry-source.events';

const AT = new Date('2026-12-24T12:00:00.000Z');

const ROW: PluginRegistrySource = {
  id: 'src-2',
  slug: 'acme',
  name: 'Acme plugins',
  indexUrl: 'https://registry.acme.test/index.json?token=secret#part',
  official: false,
  enabled: true,
  releaseChannels: ['Stable'],
  addedById: 'admin-1',
  registrySchemaVersion: 1,
  lastFetchedAt: AT,
  lastFetchError: null,
  createdAt: AT,
  updatedAt: AT,
};

describe('registry source mutation events (#1101)', () => {
  // The audit log is read by people, so no token from the address reaches it.
  it('carries the source without the query or fragment of its address', () => {
    const snapshot = pluginRegistrySourceSnapshot(ROW);

    expect(snapshot).toEqual({
      id: 'src-2',
      slug: 'acme',
      name: 'Acme plugins',
      indexUrl: 'https://registry.acme.test/index.json',
      official: false,
      enabled: true,
      releaseChannels: ['Stable'],
    });
    expect(JSON.stringify(snapshot)).not.toContain('token');
  });

  it('records an addition as a create, a change as an update and a removal as a delete', () => {
    const snapshot = pluginRegistrySourceSnapshot(ROW);
    const off = { ...snapshot, enabled: false };

    const added = new PluginRegistrySourceAddedEvent(snapshot, AT);
    const updated = new PluginRegistrySourceUpdatedEvent(snapshot, off, AT);
    const removed = new PluginRegistrySourceRemovedEvent(snapshot, AT);

    expect([added, updated, removed].map((event) => [event.action, event.subject, event.subjectId])).toEqual([
      ['create', ResourceType.PluginRegistrySource, 'src-2'],
      ['update', ResourceType.PluginRegistrySource, 'src-2'],
      ['delete', ResourceType.PluginRegistrySource, 'src-2'],
    ]);
    expect(updated).toMatchObject({ before: snapshot, after: off });
  });

  it('names each event for the in-process listeners', () => {
    expect([
      PluginRegistrySourceAddedEvent.eventName,
      PluginRegistrySourceUpdatedEvent.eventName,
      PluginRegistrySourceRemovedEvent.eventName,
    ]).toEqual(['plugin_registry_source.added', 'plugin_registry_source.updated', 'plugin_registry_source.removed']);
    expect(Object.values(PluginRegistrySourceEvents)).toHaveLength(3);
  });
});
