import { AuditContextModule, PluginActorScope } from '@bge/actor-context';
import { DatabaseModule, PLUGIN_ACTIVE_MANIFEST_READER } from '@bge/database';
import { NotificationsServiceModule } from '@bge/notifications-service';
import { ServicesModule } from '@bge/services';
import { Global, Module } from '@nestjs/common';
import { PluginActivityReader } from './activity/plugin-activity.reader';
import { PluginActivityRecorder } from './activity/plugin-activity.recorder';
import { PluginActivityStore } from './activity/plugin-activity.store';
import { PluginConfigEventsService } from './config/plugin-config-events.service';
import { PluginConfigSchemaService } from './config/plugin-config-schema.service';
import { PluginConfigService } from './config/plugin-config.service';
import { PluginConsentActService } from './consent/plugin-consent-act.service';
import { PluginConsentCheckClassifier } from './consent/plugin-consent-check-classifier.service';
import { PluginConsentPresentationService } from './consent/plugin-consent-presentation.service';
import { PluginConsentStandingService } from './consent/plugin-consent-standing.service';
import { PluginServerConsentActService } from './consent/plugin-server-consent-act.service';
import { PluginContextFactory } from './context/plugin-context.factory';
import { PluginUnitSettingsReader } from './context/plugin-unit-settings.reader';
import {
  NODE_VERSION_TOKEN,
  SEPARATE_PROCESS_CATEGORIES,
  SEPARATE_PROCESS_CATEGORIES_TOKEN,
} from './execution/execution-mode';
import { PluginExecutionPolicy } from './execution/plugin-execution-policy.service';
import { PluginFeatureStateService } from './features/plugin-feature-state.service';
import { PluginGrantAuthorityService } from './grants/plugin-grant-authority.service';
import { PluginInstallerService } from './install/plugin-installer.service';
import { PluginStaticAnalysisService } from './install/plugin-static-analysis.service';
import { PluginInventoryService } from './inventory/plugin-inventory.service';
import { PluginLifecycleListener } from './lifecycle/plugin-lifecycle.listener';
import { PluginLifecycleService } from './lifecycle/plugin-lifecycle.service';
import { InProcessPluginStarter } from './loader/in-process.starter';
import { PluginDirectoryResolverService } from './loader/plugin-directory-resolver.service';
import { PluginInstanceRegistry } from './loader/plugin-instance-registry';
import { PluginLoadRecorder } from './loader/plugin-load-recorder.service';
import { PluginLoaderService } from './loader/plugin-loader.service';
import { IN_PROCESS_PLUGIN_STARTER, SEPARATE_PROCESS_PLUGIN_STARTER } from './loader/plugin-starter';
import { StoredActiveManifestReader } from './manifest/stored-active-manifest.reader';
import { PluginConsentNotifier } from './notifications/plugin-consent-notifier.service';
import { ConfigurableModuleClass, MODULE_OPTIONS_TOKEN } from './plugin-module.options';
import { PluginSecretSnapshotService } from './secrets/plugin-secret-snapshot.service';
import { PluginSecretService } from './secrets/plugin-secret.service';
import { PluginProcessFactory } from './separate-process/plugin-process.factory';
import { PluginProcessSupervisor } from './separate-process/plugin-process.supervisor';
import { SeparateProcessPluginStarter } from './separate-process/separate-process.starter';
import { PluginUnitLifecycleService } from './units/plugin-unit-lifecycle.service';
import { PluginUpdateService } from './update/plugin-update.service';

/**
 * The plugin runtime (#59 Phase B): boot loader, per-plugin contexts,
 * config hot-reload, and the lifecycle provenance listener. The API app
 * imports this with a thin edge — `PluginModule.forRoot({...})` (or
 * `forRootAsync`) supplying the plugin roots and version identity.
 *
 * Host prerequisites (documented rather than imported, matching how the
 * peer subsystems wire them):
 * - `ClsModule.forRoot({ global: true, ... })` — CLS lifecycle is app-owned
 *   (the `AuditContextModule` contract).
 * - `EventEmitterModule.forRoot(...)` — the lifecycle listener registers
 *   via `onAny` and is emitter-config agnostic.
 * - `@bge/redis` providing `CACHE_REDIS_CLIENT` — config hot-reload rides
 *   the cache connection tier, same placement as the SafeHttpPolicy and
 *   gateway-config channels.
 * - `ScheduleModule.forRoot()` where the config-refresh interval backstop
 *   should fire (api/worker); elsewhere the decorator is inert.
 * - `SecureHttpModule` (global) providing `SecureHttpService` — each
 *   plugin's HTTP client runs under the outbound HTTP policy (#1083).
 * - `system.encryption_key` in the host's config (`DATA_ENCRYPTION_KEY`):
 *   the imported `ServicesModule`'s `EncryptionService` refuses to construct
 *   without it, and the plugin secret store encrypts with it (#581).
 *
 * `@Global()`: a single plugin runtime per process, configured ONCE by the
 * host's `forRootAsync` — the StorageModule precedent. The HTTP surface
 * (`@bge/plugins`) mounts beside it and injects the exported services; a
 * static re-import there would instantiate a second, options-less runtime
 * and fail boot on `MODULE_OPTIONS_TOKEN`. Feature modules inject only
 * what `exports` names — global visibility does not widen the boundary.
 */
@Global()
@Module({
  // The notifications lib's writer, for the consent notifier's rows (#1645).
  // `ServicesModule` is not global: it supplies `EncryptionService` to the
  // plugin secret store (#581).
  imports: [AuditContextModule, DatabaseModule, NotificationsServiceModule, ServicesModule],
  providers: [
    // The loader starts each plugin in its effective execution mode (#197):
    // the in-process starter imports the plugin's entrypoint here, and the
    // separate-process one starts a process for it with the factory, under
    // the supervisor, which starts it again when it crashes.
    {
      provide: IN_PROCESS_PLUGIN_STARTER,
      inject: [PluginActorScope],
      useFactory: (pluginActorScope: PluginActorScope) => new InProcessPluginStarter(pluginActorScope),
    },
    { provide: SEPARATE_PROCESS_PLUGIN_STARTER, useClass: SeparateProcessPluginStarter },
    { provide: PLUGIN_ACTIVE_MANIFEST_READER, useClass: StoredActiveManifestReader },
    { provide: SEPARATE_PROCESS_CATEGORIES_TOKEN, useValue: SEPARATE_PROCESS_CATEGORIES },
    { provide: NODE_VERSION_TOKEN, useValue: process.versions.node },
    PluginActivityReader,
    PluginActivityRecorder,
    PluginActivityStore,
    PluginConsentActService,
    PluginConsentCheckClassifier,
    PluginConsentNotifier,
    PluginConsentPresentationService,
    PluginConsentStandingService,
    PluginServerConsentActService,
    PluginDirectoryResolverService,
    PluginExecutionPolicy,
    PluginFeatureStateService,
    PluginInstanceRegistry,
    PluginContextFactory,
    PluginConfigEventsService,
    PluginConfigSchemaService,
    PluginConfigService,
    PluginGrantAuthorityService,
    PluginInstallerService,
    PluginInventoryService,
    PluginLifecycleListener,
    PluginLifecycleService,
    PluginLoaderService,
    PluginLoadRecorder,
    PluginProcessFactory,
    PluginProcessSupervisor,
    PluginSecretService,
    PluginSecretSnapshotService,
    PluginStaticAnalysisService,
    PluginUnitLifecycleService,
    PluginUnitSettingsReader,
    PluginUpdateService,
  ],
  exports: [
    // #67's activity recorder: the outbound HTTP, emit and driver call hooks
    // report each sample to it. Its store stays internal.
    PluginActivityRecorder,
    // #67's activity reader, for the HTTP edges that show a plugin's activity
    // to the server, a household or a user.
    PluginActivityReader,
    // #1150's consent act writer: switch-on, toggle and review, for the API
    // edges of household and user units.
    PluginConsentActService,
    // #1336's consent act writer for the Server unit: a server admin's
    // toggle and review.
    PluginServerConsentActService,
    PluginConsentPresentationService,
    // #1149's read-time consent standing: what a unit still owes, for the
    // API edges that report a unit's state code.
    PluginConsentStandingService,
    // #197's execution mode policy: the one place the effective mode is worked out.
    PluginExecutionPolicy,
    PluginFeatureStateService,
    PluginInstanceRegistry,
    PluginConfigService,
    PluginContextFactory,
    PluginInstallerService,
    // #354's endpoint-facing inventory reader — the only read surface that
    // answers before a slug is known.
    PluginInventoryService,
    // The one export #320 widened the boundary by: the endpoint-facing
    // lifecycle writer. Its collaborators (schema validation, registry)
    // stay internal; the authority check is exported below (#1094).
    PluginLifecycleService,
    // #323's endpoint-facing unit writer — same boundary shape as the
    // server lifecycle export above; its collaborators stay internal.
    PluginUnitLifecycleService,
    PluginUpdateService,
    // The permissions lib's snapshot read bounds a plugin's consent
    // decisions by what its active manifest requests, and the dormancy rule
    // takes the same manifest (#1151). A process without the runtime
    // registers no reader, and confers nothing on plugin actors (#577).
    PLUGIN_ACTIVE_MANIFEST_READER,
    // The plugin artifacts lib (#1094) places a received artifact under the
    // plugins root, which these options name, and confirms the directory
    // with the resolver before it assesses it. It refuses anyone but a server
    // admin with the authority check before it reads a byte. It relies on
    // these global exports: importing this module would build a second
    // runtime with no options.
    MODULE_OPTIONS_TOKEN,
    PluginDirectoryResolverService,
    PluginGrantAuthorityService,
  ],
})
export class PluginModule extends ConfigurableModuleClass {}
