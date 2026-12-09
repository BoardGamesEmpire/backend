import { categoriesLoadedBy, PluginCategory } from '@bge/database';
import { dataGatewayProcessProduct, dataGatewayProductCheck } from '@bge/gateway-plugin-host';
import { FALLBACK_LOCALE } from '@bge/i18n';
import type { PluginModuleOptions } from '@bge/plugin';
import { BGE_VERSION } from '@bge/version';
import type { ConfigService } from '@nestjs/config';
import { join } from 'node:path';

/** The coordinator's process role, which labels its plugin load records and decides which categories it loads (#1083). */
const PROCESS_ROLE = 'coordinator';

/**
 * The bundle a data-gateway plugin's separate process runs (#197). The build
 * writes it beside the coordinator's own bundle, and webpack leaves
 * `__dirname` as the directory that bundle runs from, so this names it there
 * however the coordinator is started: the image's launcher, `nx serve`, or
 * the e2e suite.
 */
const PLUGIN_CHILD_BUNDLE = 'plugin-child.cjs';

/**
 * The coordinator's options for the plugin runtime (#1083). It loads the
 * data-gateway plugins and nothing else: a plugin DataGateway runs as one
 * copy, here, and the gateway worker reaches it over the gateway gRPC
 * protocol. The api loads every other category.
 *
 * `processRole` is the one `roleLoading` answers for a data-gateway plugin:
 * the gateway worker asks this process role's plugin load records whether a
 * plugin is loaded before it routes a call to it. The categories it loads
 * are the ones `roleLoading` gives it.
 *
 * The other values come from where the api's do: the plugins root from the
 * one config both load (`@bge/plugin`'s `pluginsConfig`), the version from
 * the build, and the locale manifests fall back to from the shipped
 * catalogs.
 */
export function coordinatorPluginModuleOptions(config: ConfigService): PluginModuleOptions {
  return {
    pluginsRoot: config.getOrThrow<string>('plugins.pluginsRoot'),
    processRole: PROCESS_ROLE,
    loadCategories: categoriesLoadedBy(PROCESS_ROLE),
    productChecks: { [PluginCategory.DataGateway]: dataGatewayProductCheck },
    // What stands for a data-gateway plugin that runs in a separate process:
    // a driver factory whose drivers reach that process (#197).
    processProducts: { [PluginCategory.DataGateway]: dataGatewayProcessProduct },
    // A data-gateway plugin runs in a separate process by default, and the
    // loader refuses to boot a process that can't start one (#197).
    separateProcess: { childEntrypoint: join(__dirname, PLUGIN_CHILD_BUNDLE) },
    // A gateway worker dials this process once a record says ready, and the
    // gRPC server listens only after the plugins load: `main.ts` says when.
    readyOnceServing: true,
    bgeVersion: BGE_VERSION,
    defaultLocale: FALLBACK_LOCALE,
  };
}
