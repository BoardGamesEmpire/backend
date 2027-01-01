import { env } from '@bge/env';
import { registerAs } from '@nestjs/config';
import Joi from 'joi';

/**
 * Where the installed plugins live, for every process that loads plugins:
 * the api, which installs and loads every category but one, and the
 * coordinator, which loads the data-gateway plugins the api installs
 * (#1083). Both must name the same directory, so both load this one config
 * and validate with this one schema. The other `PluginModuleOptions` values
 * are not environment-sourced: `bgeVersion` is a build-time codegen constant
 * (`@bge/version`) and `defaultLocale` is the i18n catalog fallback. There
 * is no second root for plugins shipped inside the server, because there are
 * none (#696).
 */
export interface PluginsConfig {
  /**
   * Root directory for installed plugins, one directory per plugin artifact
   * (`<pluginsRoot>/<slug>/<sha256>`, #224), which the install ingress
   * populates (#1094). Must survive OS temp-cleaning: installed `Plugin` rows
   * reference directories under this root, and a vanished root quarantines
   * (force-disables) every installed plugin on the next boot.
   */
  pluginsRoot: string;

  /**
   * The cap on the heap of each plugin's separate process, in MiB, passed
   * to it as `--max-old-space-size` (#197). A plugin that outgrows it ends
   * its own process, not the server. The one bound of that process an
   * operator sets, because machines differ in memory; the others are constants.
   */
  processMaxOldSpaceMb: number;
}

/** The heap cap of a plugin's separate process when the operator sets none, in MiB (#197). */
export const PLUGIN_PROCESS_MAX_OLD_SPACE_MB_DEFAULT = 256;

/** The least heap cap an operator can set for a plugin's separate process, in MiB (#197). */
export const PLUGIN_PROCESS_MAX_OLD_SPACE_MB_MIN = 64;

export const pluginsConfig = registerAs('plugins', () =>
  env.provideMany<PluginsConfig>([
    {
      keyTo: 'pluginsRoot',
      key: 'PLUGINS_ROOT',
      defaultValue: './data/plugins',
      defaultsFor: {
        production: '/var/lib/bge/plugins',
      },
    },
    {
      keyTo: 'processMaxOldSpaceMb',
      key: 'PLUGIN_PROCESS_MAX_OLD_SPACE_MB',
      defaultValue: PLUGIN_PROCESS_MAX_OLD_SPACE_MB_DEFAULT,
      mutators: Number,
    },
  ]),
);

/**
 * The root ships empty in `.env.example` (`PLUGINS_ROOT=`), which is how a
 * fresh `cp .env.example .env` opts into the default declared above: `@bge/env`
 * is created with `allowEmptyString: false`, so an empty value is treated as
 * unset and `defaultValue` applies.
 *
 * Joi runs first, though, and a bare `Joi.string()` rejects `''` outright —
 * boot dies on validation before the provider ever sees the key. `.allow('')`
 * hands the empty value through to the layer that knows what to do with it,
 * as auth's schema does for `OIDC_PROVIDERS`.
 *
 * The memory cap is a whole number of MiB, and an empty value reads as unset
 * here too. Its default is written in both places from one constant: in the
 * root schema Joi writes its default into `process.env` before the provider
 * reads the key, so the two must agree.
 */
export const pluginsConfigValidationSchema = {
  PLUGINS_ROOT: Joi.string()
    .optional()
    .allow('')
    .description(
      'The directory installed plugins are kept in. The api installs them there and the coordinator loads plugin DataGateways from it, so both need the same one. It must keep its files across restarts: a plugin whose files are gone is switched off at the next start.',
    )
    .meta({ group: 'plugins' }),
  PLUGIN_PROCESS_MAX_OLD_SPACE_MB: Joi.number()
    .integer()
    .min(PLUGIN_PROCESS_MAX_OLD_SPACE_MB_MIN)
    .empty('')
    .default(PLUGIN_PROCESS_MAX_OLD_SPACE_MB_DEFAULT)
    .description(
      "The most memory, in MiB, that the heap of a plugin's separate process may take. A plugin that outgrows it ends its own process, not the server.",
    )
    .meta({ group: 'plugins' }),
};
