import type { Plugin, PluginCategory, PluginNotLoadedReason } from '@bge/database';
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
 * Stage and install refusal, the admin override route, the inventory and the
 * loader all ask here, so none repeats the rule.
 *
 * The order is the admin override, then `SeparateProcess` where the category
 * can run apart, then `InProcess`. The manifest's `executionMode` is only the
 * author's request: it is reported, never obeyed, and the effective mode is
 * never stored (#197).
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
  runtimeFault(): PluginNotLoadedReason | null {
    return separateProcessRuntimeFault(this.nodeVersion);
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

  modeOf(plugin: ModeInputs, manifest: Pick<PluginManifest, 'executionMode'>): ExecutionModeReading {
    return {
      effective: this.effectiveModeOf(plugin),
      requested:
        manifest.executionMode === undefined ? null : MANIFEST_EXECUTION_MODE_TO_PRISMA[manifest.executionMode],
      override: plugin.executionModeOverride,
    };
  }
}
