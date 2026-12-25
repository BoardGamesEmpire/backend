import { PluginCategory, PluginExecutionMode, PluginNotRunningReason } from '@bge/database';
import {
  SEPARATE_PROCESS_CATEGORIES,
  SEPARATE_PROCESS_MIN_NODE_MAJOR,
  separateProcessRuntimeFault,
} from './execution-mode';
import { PluginExecutionPolicy } from './plugin-execution-policy.service';

const policyFor = (categories: ReadonlySet<PluginCategory>, nodeVersion = '26.14.0') =>
  new PluginExecutionPolicy(categories, nodeVersion);

describe('separateProcessRuntimeFault (#197)', () => {
  // Below 25, `--permission` has no `--allow-net`, so the network stays open
  // to the child: such a process skips the plugin instead (#197).
  it('separateProcessRuntimeFault is SeparateProcessUnavailable on 24.14.1 and null on 25.0.0 and 26.14.0', () => {
    expect(SEPARATE_PROCESS_MIN_NODE_MAJOR).toBe(25);
    expect(separateProcessRuntimeFault('24.14.1')).toBe(PluginNotRunningReason.SeparateProcessUnavailable);
    expect(separateProcessRuntimeFault('25.0.0')).toBeNull();
    expect(separateProcessRuntimeFault('26.14.0')).toBeNull();
  });

  it('reads a version it cannot parse as one that cannot run the separate process (#197)', () => {
    expect(separateProcessRuntimeFault('')).toBe(PluginNotRunningReason.SeparateProcessUnavailable);
    expect(separateProcessRuntimeFault('not-a-version')).toBe(PluginNotRunningReason.SeparateProcessUnavailable);
  });
});

describe('PluginExecutionPolicy (#197)', () => {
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

  // The stage warning's case: the author asks for in-process, and the server
  // still runs it apart until a server admin overrides it (#197).
  it('runs a category that can run apart in a separate process though the manifest asks for in-process', () => {
    const reading = policy.modeOf(
      { category: PluginCategory.DataGateway, executionModeOverride: null },
      { executionMode: 'in-process' },
    );

    expect(reading).toEqual({
      effective: PluginExecutionMode.SeparateProcess,
      requested: PluginExecutionMode.InProcess,
      override: null,
    });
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

  // Update staging and approval refuse what this refuses, and the server
  // admin's override route asks the same question, so the rule lives here
  // once (#197).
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

  // The DataGateway driver proxy is the one product that reaches a plugin's
  // separate process, so DataGateway is the one category that runs there.
  it('with the shipped constant exactly DataGateway runs apart, by default (#197)', () => {
    const shipped = new PluginExecutionPolicy(SEPARATE_PROCESS_CATEGORIES, '26.14.0');

    expect(SEPARATE_PROCESS_CATEGORIES).toEqual(new Set([PluginCategory.DataGateway]));
    for (const category of Object.values(PluginCategory)) {
      const runsApart = category === PluginCategory.DataGateway;

      expect(shipped.canRunInSeparateProcess(category)).toBe(runsApart);
      expect(shipped.effectiveModeOf({ category, executionModeOverride: null })).toBe(
        runsApart ? PluginExecutionMode.SeparateProcess : PluginExecutionMode.InProcess,
      );
    }
  });

  it('runtimeFault answers for the Node.js version this process runs (#197)', () => {
    expect(policyFor(new Set(), '24.14.1').runtimeFault()).toBe(PluginNotRunningReason.SeparateProcessUnavailable);
    expect(policyFor(new Set(), '26.14.0').runtimeFault()).toBeNull();
    expect(policyFor(new Set(), '24.14.1').nodeVersion).toBe('24.14.1');
  });

  // The loader's skip and the inventory's notRunning both ask these, so the
  // rule that only a separate-process plugin can be not running lives here
  // once (#197).
  it.each<[PluginCategory, PluginExecutionMode | null, (PluginExecutionMode | null)[]]>([
    [PluginCategory.FeedbackSink, null, [null, PluginExecutionMode.InProcess]],
    [PluginCategory.FeedbackSink, PluginExecutionMode.InProcess, [null, PluginExecutionMode.InProcess]],
    [PluginCategory.DataGateway, null, [null, PluginExecutionMode.SeparateProcess]],
    [PluginCategory.DataGateway, PluginExecutionMode.SeparateProcess, [null, PluginExecutionMode.SeparateProcess]],
    [PluginCategory.DataGateway, PluginExecutionMode.InProcess, [PluginExecutionMode.InProcess]],
  ])(
    'overridesKeepingModeOf: a %s plugin with the override %s keeps its mode under %j (#1180)',
    (category, executionModeOverride, keeping) => {
      const overrides = policy.overridesKeepingModeOf({ category, executionModeOverride });

      expect(new Set(overrides)).toEqual(new Set(keeping));
      expect(overrides).toHaveLength(keeping.length);
    },
  );

  it('mayBeNotRunning holds only while the effective mode is SeparateProcess (#197)', () => {
    for (const category of Object.values(PluginCategory)) {
      for (const executionModeOverride of [null, ...Object.values(PluginExecutionMode)]) {
        const plugin = { category, executionModeOverride };

        expect(policy.mayBeNotRunning(plugin)).toBe(
          policy.effectiveModeOf(plugin) === PluginExecutionMode.SeparateProcess,
        );
      }
    }
  });

  it('runtimeFaultOf names the fault only for a plugin that may be not running (#197)', () => {
    const old = policyFor(new Set([PluginCategory.DataGateway]), '24.14.1');
    const apart = { category: PluginCategory.DataGateway, executionModeOverride: null };
    const overridden = { category: PluginCategory.DataGateway, executionModeOverride: PluginExecutionMode.InProcess };

    expect(old.runtimeFaultOf(apart)).toBe(PluginNotRunningReason.SeparateProcessUnavailable);
    expect(old.runtimeFaultOf(overridden)).toBeNull();
    expect(old.runtimeFaultOf({ category: PluginCategory.FeedbackSink, executionModeOverride: null })).toBeNull();
    expect(policy.runtimeFaultOf(apart)).toBeNull();
  });
});
