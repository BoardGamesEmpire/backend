import type { Plugin, PluginCategory } from '@bge/database';
import { PluginExecutionMode } from '@bge/database';
import type { PluginCategoryValue, PluginManifest } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable } from '@nestjs/common';
import { MANIFEST_EXECUTION_MODE_TO_PRISMA } from '../install/manifest-enum.maps';
import { PRISMA_CATEGORY_TO_MANIFEST } from '../registry/plugin-category.map';
import type { ExecutionModeReading } from './execution-mode';
import { SEPARATE_PROCESS_CATEGORIES, SEPARATE_PROCESS_CATEGORIES_TOKEN } from './execution-mode';

type ModeInputs = Pick<Plugin, 'category' | 'executionModeOverride'>;

/**
 * The one place a plugin's effective execution mode is worked out (#197).
 * Stage and install refusal, the admin override route, the inventory and the
 * loader all ask here, so none repeats the rule.
 *
 * The order is the admin override, then `SeparateProcess` where the category
 * can run apart, then `InProcess`. The manifest's `executionMode` is only the
 * author's request: it is reported, never obeyed, and the effective mode is
 * never stored (#579).
 */
@Injectable()
export class PluginExecutionPolicy {
  constructor(
    @Inject(SEPARATE_PROCESS_CATEGORIES_TOKEN)
    private readonly separateProcessCategories: ReadonlySet<PluginCategory> = SEPARATE_PROCESS_CATEGORIES,
  ) {}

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
