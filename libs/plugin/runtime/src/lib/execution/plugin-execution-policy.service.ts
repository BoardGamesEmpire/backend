import type { Plugin, PluginCategory, PluginNotRunningReason } from '@bge/database';
import { PluginExecutionMode } from '@bge/database';
import type { PluginCategoryValue, PluginManifest } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable } from '@nestjs/common';
import { MANIFEST_EXECUTION_MODE_TO_PRISMA } from '../install/manifest-enum.maps';
import { PRISMA_CATEGORY_TO_MANIFEST } from '../registry/plugin-category.map';
import type { ExecutionModeReading } from './execution-mode';
import { NODE_VERSION_TOKEN, SEPARATE_PROCESS_CATEGORIES_TOKEN, separateProcessRuntimeFault } from './execution-mode';

type ModeInputs = Pick<Plugin, 'category' | 'executionModeOverride'>;

/**
 * The one place a plugin's effective execution mode is worked out (#197).
 * Stage and install refusal, the server admin's override route, the
 * inventory and the loader all ask here, so none repeats the rule, nor the
 * rule for which plugins a process may be not running.
 *
 * The order is a server admin's override, then `SeparateProcess` where the
 * category can run apart, then `InProcess`. The manifest's `executionMode` is
 * only the author's request: it is reported, never obeyed, and the effective
 * mode is never stored (#197).
 */
@Injectable()
export class PluginExecutionPolicy {
  constructor(
    @Inject(SEPARATE_PROCESS_CATEGORIES_TOKEN)
    private readonly separateProcessCategories: ReadonlySet<PluginCategory>,
    /** The Node.js version this process runs; the module supplies `process.versions.node`. */
    @Inject(NODE_VERSION_TOKEN) readonly nodeVersion: string,
  ) {}

  /**
   * Why this process can't run a plugin whose effective mode is
   * `SeparateProcess`, or `null` when it can (#197). The loader skips such a
   * plugin and records the reason; it never runs it in-process instead.
   */
  runtimeFault(): PluginNotRunningReason | null {
    return separateProcessRuntimeFault(this.nodeVersion);
  }

  /**
   * Why this process can't run this plugin, or `null` when it can (#197):
   * {@link runtimeFault} for a plugin that {@link mayBeNotRunning}, and
   * `null` for every other.
   */
  runtimeFaultOf(plugin: ModeInputs): PluginNotRunningReason | null {
    return this.mayBeNotRunning(plugin) ? this.runtimeFault() : null;
  }

  /**
   * Whether a process may be not running this plugin for a reason it records
   * (#197): only while its effective mode is a separate process, since every
   * `PluginNotRunningReason` so far is about running it there. The loader
   * skips only such a plugin, and the inventory reports `notRunning` only for
   * one, so a server admin's override to in-process makes an earlier reason
   * moot until the restart that loads it.
   */
  mayBeNotRunning(plugin: ModeInputs): boolean {
    return this.effectiveModeOf(plugin) === PluginExecutionMode.SeparateProcess;
  }

  canRunInSeparateProcess(category: PluginCategory): boolean {
    return this.separateProcessCategories.has(category);
  }

  /** The same categories in the manifest's vocabulary, for the manifest validator. */
  separateProcessManifestCategories(): ReadonlySet<PluginCategoryValue> {
    return new Set([...this.separateProcessCategories].map((category) => PRISMA_CATEGORY_TO_MANIFEST[category]));
  }

  /**
   * Whether a server admin's override can be honoured in this category: no
   * override and an InProcess one always can, a SeparateProcess one only
   * where the category can run apart (#197). Update staging and approval
   * refuse an update whose next category fails this, and the override route
   * asks the same question.
   */
  overrideHonoured(override: PluginExecutionMode | null, category: PluginCategory): boolean {
    return override !== PluginExecutionMode.SeparateProcess || this.canRunInSeparateProcess(category);
  }

  effectiveModeOf(plugin: ModeInputs): PluginExecutionMode {
    if (plugin.executionModeOverride !== null) {
      return plugin.executionModeOverride;
    }

    return this.canRunInSeparateProcess(plugin.category)
      ? PluginExecutionMode.SeparateProcess
      : PluginExecutionMode.InProcess;
  }

  /**
   * Every override, no override (`null`) included, under which the plugin
   * keeps the effective mode it has (#1180). The override route asks for no
   * restart for a change among these, so the loader takes a row that holds
   * any of them as still naming the mode it loaded.
   */
  overridesKeepingModeOf(plugin: ModeInputs): readonly (PluginExecutionMode | null)[] {
    const mode = this.effectiveModeOf(plugin);

    return [null, ...Object.values(PluginExecutionMode)].filter(
      (executionModeOverride) => this.effectiveModeOf({ category: plugin.category, executionModeOverride }) === mode,
    );
  }

  modeOf(plugin: ModeInputs, manifest: Pick<PluginManifest, 'executionMode'>): ExecutionModeReading {
    return {
      effective: this.effectiveModeOf(plugin),
      requested:
        manifest.executionMode === undefined ? null : MANIFEST_EXECUTION_MODE_TO_PRISMA[manifest.executionMode],
      override: plugin.executionModeOverride,
    };
  }
}
