import { AuditContextModule } from '@bge/actor-context';
import { DatabaseModule } from '@bge/database';
import { NotificationsServiceModule } from '@bge/notifications-service';
import { Module } from '@nestjs/common';
import { NpmAdvisoryClient } from './advisory/npm-advisory.client';
import { PluginAdvisoryCheck } from './advisory/plugin-advisory-check';
import { PluginArtifactInstaller } from './install/plugin-artifact.installer';
import { PluginArtifactReceiver } from './receive/plugin-artifact.receiver';
import { PluginRegistrySourceService } from './registry/plugin-registry-source.service';
import { PluginRegistryCatalog } from './registry/plugin-registry.catalog';
import { PluginRegistryClient } from './registry/plugin-registry.client';
import { PluginArtifactStager } from './stage/plugin-artifact.stager';
import { PluginArtifactStore } from './store/plugin-artifact.store';
import { PluginArtifactSweepService } from './sweep/plugin-artifact-sweep.service';
import { PluginAdvisoryNotifier } from './update-check/plugin-advisory-notifier';
import { PluginAuthorClient } from './update-check/plugin-author.client';
import { PluginUpdateCheckScheduler } from './update-check/plugin-update-check.scheduler';
import { PluginUpdateChecker } from './update-check/plugin-update-checker';
import { PluginUpdateSettingsService } from './update-check/plugin-update-settings.service';

/**
 * The server side of the install ingress (#1094): receiving a plugin artifact
 * by link or upload, reading it back, installing it by its checksum, staging
 * it as an update of an installed plugin (#1096), and the sweep that removes
 * what nothing needs from the plugins root. Beside them are the registry
 * client and catalog (#1097), which read a plugin registry's index and look up
 * the release an install from one of its entries names, the registry source
 * service (#1101), which adds, changes and removes the sources; the update
 * settings service (#1099), which keeps a server admin's settings for a
 * plugin's updates; and the update check scheduler (#1099), which asks each
 * plugin's registry and author for newer releases, reports what it finds, and
 * tells the server admins of a security advisory.
 *
 * Its other collaborators come from global modules the host configures once.
 * The plugin runtime, `PluginModule.forRootAsync`, exports the installer, the
 * update service, the directory resolver, the authority check and its module
 * options, which name the plugins root. Importing `PluginModule` here would
 * build a second runtime with no options. `SecureHttpModule` provides the
 * download, and the request to npm's advisory database (#1095). The host's
 * `EventEmitterModule` provides the emitter the source service announces its
 * changes on. The database
 * module is not global, so it is imported, and so is `AuditContextModule`,
 * which provides the sweep's system actor scope over the host's global
 * `ClsModule`, and `NotificationsServiceModule`, which writes the server
 * admins' notifications.
 *
 * The sweep and the update check each run at boot and hourly wherever this
 * module is imported: in the api, through `PluginsApiModule`, where
 * `ScheduleModule.forRoot()` drives the hourly run.
 */
@Module({
  imports: [AuditContextModule, DatabaseModule, NotificationsServiceModule],
  providers: [
    NpmAdvisoryClient,
    PluginAdvisoryCheck,
    PluginAdvisoryNotifier,
    PluginArtifactReceiver,
    PluginArtifactInstaller,
    PluginArtifactStager,
    PluginArtifactStore,
    PluginArtifactSweepService,
    PluginAuthorClient,
    PluginRegistryCatalog,
    PluginRegistryClient,
    PluginRegistrySourceService,
    PluginUpdateCheckScheduler,
    PluginUpdateChecker,
    PluginUpdateSettingsService,
  ],
  exports: [
    PluginArtifactReceiver,
    PluginArtifactInstaller,
    PluginArtifactStager,
    PluginArtifactStore,
    PluginRegistryCatalog,
    PluginRegistryClient,
    PluginRegistrySourceService,
    PluginUpdateCheckScheduler,
    PluginUpdateSettingsService,
  ],
})
export class PluginArtifactsModule {}
