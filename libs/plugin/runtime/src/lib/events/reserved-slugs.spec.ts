import { PluginEvent } from '@boardgamesempire/plugin-contract';
import { PLUGIN_AUTHOR_PATTERN, RESERVED_PLUGIN_AUTHOR_NAMES } from '@boardgamesempire/plugin-manifest';

/**
 * Drift spec: `RESERVED_PLUGIN_AUTHOR_NAMES` is maintained by hand in the
 * framework-free manifest lib (the dependency points this way, so the
 * manifest lib cannot import `PluginEvent`); this spec is the enforcement
 * that keeps the two vocabularies from drifting silently — same pattern as
 * the `PluginCategory` and `PluginLifecycleEventType` bijection specs.
 */
describe('RESERVED_PLUGIN_AUTHOR_NAMES ↔ PluginEvent', () => {
  const LIFECYCLE_ROUTING_PREFIX = 'plugin.';

  const derivedFromLifecycleVocabulary = new Set(
    Object.values(PluginEvent).map((routingKey) =>
      routingKey.slice(LIFECYCLE_ROUTING_PREFIX.length).replace(/_/g, '-'),
    ),
  );

  it('reserves exactly the kebab-cased lifecycle routing-key suffixes — no more, no less', () => {
    expect(new Set(RESERVED_PLUGIN_AUTHOR_NAMES)).toEqual(derivedFromLifecycleVocabulary);
  });

  it('every lifecycle routing key carries the plugin. prefix the derivation assumes', () => {
    for (const routingKey of Object.values(PluginEvent)) {
      expect(routingKey.startsWith(LIFECYCLE_ROUTING_PREFIX)).toBe(true);
    }
  });

  it("every reserved name could be a slug's author part — the reservation is load-bearing (#1102)", () => {
    for (const reservedName of RESERVED_PLUGIN_AUTHOR_NAMES) {
      expect(reservedName).toMatch(PLUGIN_AUTHOR_PATTERN);
    }
  });
});
