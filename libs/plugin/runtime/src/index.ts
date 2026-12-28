export * from './lib/activity/plugin-activity.buckets';
export * from './lib/activity/plugin-activity.errors';
export * from './lib/activity/plugin-activity.reader';
export * from './lib/activity/plugin-activity.recorder';
export * from './lib/activity/plugin-activity.types';
export * from './lib/config/config-schema.errors';
export * from './lib/config/plugin-config-events.service';
export * from './lib/config/plugin-config-schema.service';
export * from './lib/config/plugin-config.constants';
export * from './lib/config/plugin-config.service';
export * from './lib/config/plugin-settings-read';
export * from './lib/consent/artifact-check-presentation';
export * from './lib/consent/consent-act-plan';
export * from './lib/consent/consent-classification.types';
export * from './lib/consent/consent-presentation.errors';
export * from './lib/consent/consent-presentation.types';
export * from './lib/consent/plugin-consent-act.errors';
export * from './lib/consent/plugin-consent-act.service';
export * from './lib/consent/plugin-consent-act.types';
export * from './lib/consent/plugin-consent-check-classifier.service';
export * from './lib/consent/plugin-consent-presentation.service';
export * from './lib/consent/plugin-consent-standing.service';
export * from './lib/consent/plugin-consent-standing.types';
export * from './lib/consent/plugin-server-consent-act.service';
export * from './lib/cut-text';
// The one context error the server's side of a plugin's separate process
// meets: what a call to a plugin whose process has exited fails with (#197).
export { PluginProcessExitedError } from './lib/context/context.errors';
export * from './lib/context/outbound-hosts';
export * from './lib/context/plugin-context.factory';
export * from './lib/context/plugin-unit-settings.reader';
export * from './lib/events/consent-unit.events';
export * from './lib/events/plugin-lifecycle-event-type.map';
export * from './lib/events/plugin.events';
export * from './lib/execution/execution-mode';
export * from './lib/execution/plugin-execution-policy.service';
export * from './lib/features/feature-state.errors';
export * from './lib/features/plugin-feature-state.service';
export * from './lib/grants/consent-grantability';
export * from './lib/grants/consent-scope.map';
export * from './lib/grants/plugin-grant-authority.service';
// The advisory check's retyped package names are compared as the other
// confirmations are (#1095).
export { compareExactReentry } from './lib/install/consent-gates';
export * from './lib/install/install.errors';
export * from './lib/install/manifest-enum.maps';
export * from './lib/install/plugin-installer.service';
export * from './lib/install/plugin-static-analysis.service';
// The result shapes moved with the scan into the framework-free library (#1093);
// they stay importable from here so consumers of this barrel change nothing.
export {
  MAX_ADVISORY_FINDINGS,
  MAX_GATING_EXAMPLES_PER_SPECIFIER,
  gatingFindings,
  isGatingFinding,
} from '@boardgamesempire/plugin-analysis';
export type {
  StaticAnalysisFinding,
  StaticAnalysisFindingKind,
  StaticAnalysisOptions,
  StaticAnalysisReport,
  StaticAnalysisScanScope,
  StaticAnalysisSeverity,
} from '@boardgamesempire/plugin-analysis';
export * from './lib/inventory/inventory.errors';
export * from './lib/inventory/plugin-inventory.service';
export * from './lib/lifecycle/lifecycle.errors';
export * from './lib/lifecycle/plugin-lifecycle.listener';
export * from './lib/lifecycle/plugin-lifecycle.service';
export * from './lib/loader/entrypoint-resolver';
export * from './lib/loader/loader.errors';
export * from './lib/loader/path-containment';
export * from './lib/loader/plugin-artifact-lock';
export * from './lib/loader/plugin-definition';
export * from './lib/loader/plugin-directory-resolver.service';
export * from './lib/loader/plugin-instance-registry';
export * from './lib/loader/plugin-load-recorder.service';
export * from './lib/loader/plugin-loader.service';
export * from './lib/loader/plugin-starter';
export * from './lib/loader/process-role';
export * from './lib/loader/run-as-plugin';
export * from './lib/loader/within-bound';
export * from './lib/manifest/manifest-move';
export * from './lib/manifest/stored-manifest';
export * from './lib/plugin-module.options';
export * from './lib/plugin.module';
export * from './lib/plugins-root.config';
export * from './lib/recorded-link';
export * from './lib/registry/plugin-category.map';
export * from './lib/registry/plugin-release-channel.map';
export * from './lib/secrets/plugin-secret.errors';
export * from './lib/secrets/plugin-secret.service';
export { PluginProcess } from './lib/separate-process/plugin-process';
export type { PluginProcessStartInput } from './lib/separate-process/plugin-process';
export * from './lib/separate-process/process-source';
export type { DriverHandle } from './lib/separate-process/protocol';
export * from './lib/testing/plugin-module-options.fixture';
export * from './lib/units/plugin-unit-lifecycle.service';
export * from './lib/units/plugin-unit-state';
export * from './lib/units/unit.errors';
export * from './lib/update-check/accepted-channels';
export * from './lib/update-check/release-offer';
export * from './lib/update-check/update-check-reading';
export * from './lib/update/escalation-comparator';
export * from './lib/update/plugin-update.service';
export * from './lib/update/update-escalation.types';
export * from './lib/update/update.errors';
