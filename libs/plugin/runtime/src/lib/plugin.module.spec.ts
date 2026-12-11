import { PluginActorScope } from '@bge/actor-context';
import { PLUGIN_ACTIVE_MANIFEST_READER } from '@bge/database';
import { NotificationsServiceModule } from '@bge/notifications-service';
import { ServicesModule } from '@bge/services';
import { GLOBAL_MODULE_METADATA, MODULE_METADATA } from '@nestjs/common/constants.js';
import { PluginActivityReader } from './activity/plugin-activity.reader';
import { PluginActivityRecorder } from './activity/plugin-activity.recorder';
import { PluginActivityStore } from './activity/plugin-activity.store';
import { PluginConsentActService } from './consent/plugin-consent-act.service';
import { PluginServerConsentActService } from './consent/plugin-server-consent-act.service';
import {
  NODE_VERSION_TOKEN,
  SEPARATE_PROCESS_CATEGORIES,
  SEPARATE_PROCESS_CATEGORIES_TOKEN,
} from './execution/execution-mode';
import { PluginExecutionPolicy } from './execution/plugin-execution-policy.service';
import { PluginGrantAuthorityService } from './grants/plugin-grant-authority.service';
import { InProcessPluginStarter } from './loader/in-process.starter';
import { PluginDirectoryResolverService } from './loader/plugin-directory-resolver.service';
import { IN_PROCESS_PLUGIN_STARTER, SEPARATE_PROCESS_PLUGIN_STARTER } from './loader/plugin-starter';
import { StoredActiveManifestReader } from './manifest/stored-active-manifest.reader';
import { PluginConsentNotifier } from './notifications/plugin-consent-notifier.service';
import { MODULE_OPTIONS_TOKEN } from './plugin-module.options';
import { PluginModule } from './plugin.module';
import { PluginSecretService } from './secrets/plugin-secret.service';
import { PluginProcessFactory } from './separate-process/plugin-process.factory';
import { PluginProcessSupervisor } from './separate-process/plugin-process.supervisor';
import { SeparateProcessPluginStarter } from './separate-process/separate-process.starter';

/**
 * The permissions lib injects the active-manifest reader optionally, so a
 * missing provider never fails boot: plugin actors would quietly hold
 * nothing. This pins the wiring the api relies on instead (#577, #1151).
 */
describe('PluginModule wiring (#577, #1151)', () => {
  it('provides the active-manifest reader globally, so the permissions lib can inject it', () => {
    expect(Reflect.getMetadata(GLOBAL_MODULE_METADATA, PluginModule)).toBe(true);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PluginModule)).toContainEqual({
      provide: PLUGIN_ACTIVE_MANIFEST_READER,
      useClass: StoredActiveManifestReader,
    });
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PluginModule)).toContain(PLUGIN_ACTIVE_MANIFEST_READER);
  });
});

/**
 * The API edge injects the Server unit's consent act writer, so the runtime
 * provides it and exports it beside the household and user one (#1336).
 */
describe('PluginModule exports for the consent act edges (#1336)', () => {
  it("provides and exports the household and user act writer and the Server unit's", () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PluginModule)).toEqual(
      expect.arrayContaining([PluginConsentActService, PluginServerConsentActService]),
    );
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PluginModule)).toEqual(
      expect.arrayContaining([PluginConsentActService, PluginServerConsentActService]),
    );
  });
});

/**
 * The plugin artifacts lib relies on these global exports: it cannot import
 * this module without building a second runtime that has no options.
 */
describe('PluginModule exports for the plugin artifacts lib (#1094)', () => {
  it('exports the directory resolver, the authority check and the options that name the plugins root', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PluginModule)).toEqual(
      expect.arrayContaining([PluginDirectoryResolverService, PluginGrantAuthorityService, MODULE_OPTIONS_TOKEN]),
    );
  });
});

/**
 * The hooks around outbound calls, emits and driver calls live in other libs
 * and report to the recorder, so it's exported; the store it writes through
 * stays internal (#67).
 */
describe('PluginModule exports for plugin activity (#67)', () => {
  it('provides the recorder and its store, and exports only the recorder', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PluginModule)).toEqual(
      expect.arrayContaining([PluginActivityRecorder, PluginActivityStore]),
    );
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PluginModule)).toContain(PluginActivityRecorder);
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PluginModule)).not.toContain(PluginActivityStore);
  });

  it('provides and exports the reader, for the HTTP edges that read activity', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PluginModule)).toContain(PluginActivityReader);
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PluginModule)).toContain(PluginActivityReader);
  });
});

/**
 * Staging and activation tell each consent unit's people what an update asks
 * of it through the notifier, which writes through the notifications lib's
 * service; the notifier stays internal (#1645).
 */
describe('PluginModule wiring for consent notifications (#1645)', () => {
  it('imports the notifications service module and provides the notifier without exporting it', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, PluginModule)).toContain(NotificationsServiceModule);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PluginModule)).toContain(PluginConsentNotifier);
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PluginModule)).not.toContain(PluginConsentNotifier);
  });
});

/**
 * The plugin secret store encrypts with `EncryptionService`, which only
 * `ServicesModule` provides, and that module isn't global: a runtime that
 * didn't import it would fail boot in every host (#581).
 */
describe('PluginModule wiring for plugin secrets (#581)', () => {
  it('imports the module that provides EncryptionService, and provides the secret store', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, PluginModule)).toContain(ServicesModule);
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PluginModule)).toContain(PluginSecretService);
  });
});

/**
 * The stage, install, inventory and loader edges ask the policy where a
 * plugin runs, so the runtime provides it with the shipped categories and
 * exports it (#197).
 */
describe('PluginModule wiring for the execution mode policy (#197)', () => {
  it("provides the policy with the shipped categories and this process's Node.js version, and exports it", () => {
    expect(Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PluginModule)).toEqual(
      expect.arrayContaining([
        PluginExecutionPolicy,
        { provide: SEPARATE_PROCESS_CATEGORIES_TOKEN, useValue: SEPARATE_PROCESS_CATEGORIES },
        { provide: NODE_VERSION_TOKEN, useValue: process.versions.node },
      ]),
    );
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PluginModule)).toContain(PluginExecutionPolicy);
  });
});

/**
 * The loader starts each plugin with the starter for its effective execution
 * mode, so the runtime provides both, and the factory the separate-process
 * one starts a process with (#197).
 */
describe('PluginModule wiring for the plugin starters (#197)', () => {
  const providers = (): unknown[] => Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PluginModule);

  it('provides the separate-process starter and the process factory it starts a process with', () => {
    expect(providers()).toEqual(
      expect.arrayContaining([
        { provide: SEPARATE_PROCESS_PLUGIN_STARTER, useClass: SeparateProcessPluginStarter },
        PluginProcessFactory,
      ]),
    );
  });

  // The supervisor keeps each plugin's process running and lets go of them
  // at shutdown, which is the runtime's own business: nothing outside asks it.
  it("provides the supervisor of the plugins' separate processes, and doesn't export it", () => {
    expect(providers()).toContain(PluginProcessSupervisor);
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, PluginModule)).not.toContain(PluginProcessSupervisor);
  });

  it('provides an in-process starter built over the plugin actor scope', () => {
    const provider = providers().find(
      (candidate): candidate is { inject: unknown[]; useFactory: (scope: PluginActorScope) => unknown } =>
        typeof candidate === 'object' &&
        candidate !== null &&
        (candidate as { provide?: unknown }).provide === IN_PROCESS_PLUGIN_STARTER,
    );

    expect(provider?.inject).toEqual([PluginActorScope]);
    expect(provider?.useFactory({} as PluginActorScope)).toBeInstanceOf(InProcessPluginStarter);
  });
});
