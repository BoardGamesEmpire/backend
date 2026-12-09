import { PluginCategory, PluginExecutionMode } from '@bge/database';
import { SEPARATE_PROCESS_CATEGORIES } from './execution-mode';
import { PluginExecutionPolicy } from './plugin-execution-policy.service';

const policyFor = (categories: ReadonlySet<PluginCategory>) => new PluginExecutionPolicy(categories);

describe('PluginExecutionPolicy', () => {
  const policy = policyFor(new Set([PluginCategory.DataGateway]));

  it('an override wins over everything (#197)', () => {
    const forced = policy.modeOf(
      { category: PluginCategory.DataGateway, executionModeOverride: PluginExecutionMode.InProcess },
      { executionMode: 'separate-process' },
    );
    const pushed = policy.modeOf(
      { category: PluginCategory.FeedbackSink, executionModeOverride: PluginExecutionMode.SeparateProcess },
      { executionMode: 'in-process' },
    );

    expect(forced).toEqual({
      effective: PluginExecutionMode.InProcess,
      requested: PluginExecutionMode.SeparateProcess,
      override: PluginExecutionMode.InProcess,
    });
    expect(pushed.effective).toBe(PluginExecutionMode.SeparateProcess);
    expect(pushed.override).toBe(PluginExecutionMode.SeparateProcess);
  });

  it('defaults to SeparateProcess where the category can run apart', () => {
    const reading = policy.modeOf(
      { category: PluginCategory.DataGateway, executionModeOverride: null },
      { executionMode: undefined },
    );

    expect(policy.canRunInSeparateProcess(PluginCategory.DataGateway)).toBe(true);
    expect(reading.effective).toBe(PluginExecutionMode.SeparateProcess);
    expect(reading.override).toBeNull();
  });

  it("defaults to InProcess where it can't, whatever the manifest asks", () => {
    const reading = policy.modeOf(
      { category: PluginCategory.FeedbackSink, executionModeOverride: null },
      { executionMode: 'separate-process' },
    );

    expect(policy.canRunInSeparateProcess(PluginCategory.FeedbackSink)).toBe(false);
    expect(reading.effective).toBe(PluginExecutionMode.InProcess);
    expect(reading.requested).toBe(PluginExecutionMode.SeparateProcess);
  });

  it('requested mirrors the manifest and is null when the manifest is silent', () => {
    const plugin = { category: PluginCategory.DataGateway, executionModeOverride: null };

    expect(policy.modeOf(plugin, { executionMode: 'in-process' }).requested).toBe(PluginExecutionMode.InProcess);
    expect(policy.modeOf(plugin, { executionMode: 'separate-process' }).requested).toBe(
      PluginExecutionMode.SeparateProcess,
    );
    expect(policy.modeOf(plugin, { executionMode: undefined }).requested).toBeNull();
    expect(policy.modeOf(plugin, {}).requested).toBeNull();
  });

  it('effectiveModeOf agrees with modeOf(...).effective without a manifest', () => {
    for (const category of Object.values(PluginCategory)) {
      for (const executionModeOverride of [null, ...Object.values(PluginExecutionMode)]) {
        const plugin = { category, executionModeOverride };

        expect(policy.effectiveModeOf(plugin)).toBe(policy.modeOf(plugin, {}).effective);
      }
    }
  });

  // Update staging and approval refuse what this refuses, and the admin
  // override route asks the same question, so the rule lives here once (#197).
  it("overrideHonoured: only a SeparateProcess override in a category that can't run apart is refused", () => {
    for (const category of Object.values(PluginCategory)) {
      expect(policy.overrideHonoured(null, category)).toBe(true);
      expect(policy.overrideHonoured(PluginExecutionMode.InProcess, category)).toBe(true);
      expect(policy.overrideHonoured(PluginExecutionMode.SeparateProcess, category)).toBe(
        category === PluginCategory.DataGateway,
      );
    }
  });

  it('names the separate-process categories in the manifest vocabulary', () => {
    expect(policy.separateProcessManifestCategories()).toEqual(new Set(['data-gateway']));
  });

  it('with the shipped constant no category can run apart yet (#579)', () => {
    const shipped = new PluginExecutionPolicy(SEPARATE_PROCESS_CATEGORIES);

    expect(SEPARATE_PROCESS_CATEGORIES.size).toBe(0);
    for (const category of Object.values(PluginCategory)) {
      expect(shipped.canRunInSeparateProcess(category)).toBe(false);
      expect(shipped.effectiveModeOf({ category, executionModeOverride: null })).toBe(PluginExecutionMode.InProcess);
    }
  });
});
