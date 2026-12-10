import type { PluginActorScope } from '@bge/actor-context';
import { SERVER_PLUGIN_UNIT } from '@bge/actor-context';
import { runAsServerPlugin } from './run-as-plugin';

describe('runAsServerPlugin (#197)', () => {
  it("runs the work in the plugin's actor scope as its Server-wide self, with the reason, and answers what it returns", () => {
    const run = jest.fn((_pluginId: string, _unit: unknown, _reason: string, work: () => unknown) => work());
    const asPlugin = runAsServerPlugin({ run } as unknown as PluginActorScope, 'plg_demo_sink');

    expect(asPlugin('plugin-dispose', () => 42)).toBe(42);
    expect(run).toHaveBeenCalledWith('plg_demo_sink', SERVER_PLUGIN_UNIT, 'plugin-dispose', expect.any(Function));
  });
});
