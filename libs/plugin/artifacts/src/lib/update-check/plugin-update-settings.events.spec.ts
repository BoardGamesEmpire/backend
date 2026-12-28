import { PluginReleaseChannel, ResourceType } from '@bge/database';
import { PluginUpdateSettingsChangedEvent, PluginUpdateSettingsEvents } from './plugin-update-settings.events';

const AT = new Date('2026-12-27T12:00:00.000Z');

const before = { id: 'plugin-1', slug: 'digest', extraReleaseChannels: [], updateCheckEnabled: false };
const after = { ...before, extraReleaseChannels: [PluginReleaseChannel.Beta] };

describe("a plugin's update settings event (#1099)", () => {
  it('records a change as an update of the plugin (#1099)', () => {
    const event = new PluginUpdateSettingsChangedEvent(before, after, AT);

    expect([event.action, event.subject, event.subjectId]).toEqual(['update', ResourceType.Plugin, 'plugin-1']);
    expect(event).toMatchObject({ before, after, initiatedAt: AT });
  });

  it('is named for the in-process listeners, outside the plugin lifecycle events (#1099)', () => {
    expect(PluginUpdateSettingsChangedEvent.eventName).toBe('plugin_update_settings.changed');
    expect(Object.values(PluginUpdateSettingsEvents)).toEqual(['plugin_update_settings.changed']);
  });
});
