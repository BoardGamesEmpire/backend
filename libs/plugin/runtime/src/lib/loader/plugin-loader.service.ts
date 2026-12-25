import { SERVER_PLUGIN_UNIT, SystemActorScope } from '@bge/actor-context';
import type { JudgedSecretNames, Plugin, PluginNotRunningReason } from '@bge/database';
import {
  DatabaseService,
  isPrismaDependentRecordNotFoundError,
  loadJudgedSecretNames,
  PluginCategory,
  PluginExecutionMode,
} from '@bge/database';
import { describeThrown, logFailure } from '@bge/logger';
import { parseNpmJson } from '@boardgamesempire/plugin-analysis';
import type { PluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import { parsePluginArtifactSha256 } from '@boardgamesempire/plugin-contract';
import type { PluginManifest, PluginManifestValidationResult } from '@boardgamesempire/plugin-manifest';
import { isPlainJsonObject, validatePluginManifest } from '@boardgamesempire/plugin-manifest';
import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { PluginConfigIssue } from '../config/config-schema.errors';
import { PluginConfigSchemaUnusableError } from '../config/config-schema.errors';
import { missingSecretIssues } from '../config/missing-secret-issues';
import { PluginConfigSchemaService } from '../config/plugin-config-schema.service';
import { PluginConfigService } from '../config/plugin-config.service';
import { settingsSchemaTargetOf, warmSettingsSchemas } from '../config/settings-part';
import { PluginContextFactory } from '../context/plugin-context.factory';
import { PluginUnitSwitchedOffEvent } from '../events/consent-unit.events';
import { PluginLoadFailedEvent } from '../events/plugin.events';
import { SEPARATE_PROCESS_MIN_NODE_MAJOR } from '../execution/execution-mode';
import { PluginExecutionPolicy } from '../execution/plugin-execution-policy.service';
import { activeManifestOf, configDocumentIssues } from '../manifest/active-manifest';
import type { PluginModuleOptions } from '../plugin-module.options';
import { MODULE_OPTIONS_TOKEN, separateProcessMeansOf } from '../plugin-module.options';
import { PluginSecretSnapshotService } from '../secrets/plugin-secret-snapshot.service';
import { serverUnitDormancyOf } from '../units/server-settings-gate';
import type { PluginPackageDescriptor } from './entrypoint-resolver';
import { assertResolvedEntrypointContained, resolvePluginEntrypoint } from './entrypoint-resolver';
import {
  PluginDiskVersionMismatchError,
  PluginEntrypointError,
  PluginProductShapeError,
  PluginsRootWildcardError,
} from './loader.errors';
import { realpathOrNull } from './path-containment';
import type { LoadedPlugin } from './plugin-definition';
import { PluginDirectoryResolverService } from './plugin-directory-resolver.service';
import { PluginInstanceRegistry } from './plugin-instance-registry';
import { PluginLoadRecorder } from './plugin-load-recorder.service';
import type { PluginStarter } from './plugin-starter';
import { IN_PROCESS_PLUGIN_STARTER, SEPARATE_PROCESS_PLUGIN_STARTER } from './plugin-starter';

/**
 * How many times one boot looks at a plugin whose row keeps moving on before
 * it leaves the plugin for the next restart (#1180). Each pass takes another
 * approval, reinstall or switch landing in the moments between a read of the
 * row and its load record, so a second pass is rare and a third rarer still.
 */
export const PLUGIN_BOOT_LOAD_PASSES = 3;

/** A stored manifest re-validated, or why it failed. */
type ManifestReading = { readonly validated: PluginManifestValidationResult } | { readonly error: unknown };

/** The plugins' slugs, quoted, for a log line. */
const quotedSlugs = (plugins: readonly Plugin[]): string => plugins.map(({ slug }) => `'${slug}'`).join(', ');

/**
 * The boot path (#59 Phase B): loads every ENABLED plugin row of the
 * categories this process names (#1083), constructs its context, starts it
 * in its effective execution mode (#197), checks the product against its
 * category's product check, and registers it with `PluginInstanceRegistry`.
 * In-process, the factory is invoked inside a plugin-actor CLS scope; in a
 * separate process, the process loads the plugin and the app's process
 * product for the category stands for it here. Everything around the
 * starter, the checks before it and the product check, registration and
 * quarantine after, is the same for both.
 *
 * Per-plugin isolation is the load-failure contract: a plugin whose
 * directory, manifest, entrypoint, import or factory fails, whose product its
 * category's product check refuses (#1083), or whose artifact directory
 * holds another version than the row's, is QUARANTINED
 * — `LoadFailed` provenance recorded, force-disabled in the DB (a
 * quarantined plugin must not auto-retry on every boot; re-enabling is an
 * explicit admin decision), logged at error level — and boot continues.
 * Fail-loud targets silent fallbacks; a lifecycle row, a disabled flag, and
 * an error log are loud, while a broken third-party plugin bricking a
 * self-hosted server would punish the operator for the plugin author's bug.
 *
 * The whole pass runs inside a `system` actor scope (`plugin-boot-load`) so
 * the quarantine mutations and their lifecycle rows are attributed; each
 * starter runs the plugin's factory in a `plugin` actor scope as well, so
 * anything a plugin does at construction time is attributed to the plugin
 * principal. In-process, the boot system actor is its trigger. In a
 * separate process the plugin loads from the server's startup scope, where
 * nobody is in scope, so its load has no trigger but its reason (#197).
 *
 * The manifest is RE-VALIDATED from the stored `manifestJson` on every
 * load: the row was validated at install time, but the loader trusts the
 * validator, not the storage — a hand-edited or drifted row quarantines
 * instead of loading with unchecked shape.
 *
 * A plugin whose server settings (`Plugin.config`) its active settings
 * schema rejects, whose schema cannot be used, or that lacks a required
 * server secret (#581), is SKIPPED, not quarantined (#697): every reader of
 * "served" calls it unserved, so it must not run either, and nothing about
 * it failed. A server admin's settings write cures it, and the next restart
 * loads it; a quarantine would switch it off and make that admin switch it
 * on again as well.
 *
 * A plugin whose effective execution mode this process can't run (a separate
 * process on a Node.js older than `SEPARATE_PROCESS_MIN_NODE_MAJOR`, #197) is
 * SKIPPED too, before its settings are judged: never run in-process instead,
 * and never quarantined, since nothing is wrong with it. The process records
 * the reason on its plugin load record, which the inventory reports, and
 * logs it. Upgrading Node.js and restarting loads it.
 *
 * A plugin row can move on between the boot's read and the plugin's turn, as
 * when an update is approved (#1180). The load record is refused then, and the
 * same boot reads the row again and loads what it names now.
 *
 * A process that loads a category whose plugins run in a separate process
 * must be able to start one for them: its options name the category's
 * process product and the bundle the process runs. Without either the boot
 * fails before any plugin loads, since every plugin of the category would
 * otherwise quarantine for the app's fault.
 */
@Injectable()
export class PluginLoaderService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PluginLoaderService.name);

  /** The last pass of `loadAllEnabled` started, which the next one waits for. */
  private loading: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: DatabaseService,
    private readonly directories: PluginDirectoryResolverService,
    @Inject(IN_PROCESS_PLUGIN_STARTER) private readonly inProcessStarter: PluginStarter,
    @Inject(SEPARATE_PROCESS_PLUGIN_STARTER) private readonly separateProcessStarter: PluginStarter,
    private readonly contextFactory: PluginContextFactory,
    private readonly registry: PluginInstanceRegistry,
    private readonly configService: PluginConfigService,
    private readonly secretSnapshots: PluginSecretSnapshotService,
    private readonly configSchema: PluginConfigSchemaService,
    private readonly emitter: EventEmitter2,
    private readonly systemActorScope: SystemActorScope,
    private readonly recorder: PluginLoadRecorder,
    private readonly executionPolicy: PluginExecutionPolicy,
    @Inject(MODULE_OPTIONS_TOKEN) private readonly options: PluginModuleOptions,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.systemActorScope.run('plugin-boot-load', () => this.loadAllEnabled());
  }

  /**
   * Public for tests and future admin-triggered reload. Idempotent: an
   * already-registered slug is SKIPPED up front — re-running must not
   * re-import modules, re-run factory side effects, or trip the registry's
   * duplicate guard (whose throw would otherwise be routed into
   * `quarantine()` and force-disable a perfectly healthy plugin).
   *
   * A pass starts once the one before it has ended, so two at once can't
   * both find a slug unregistered while the first still loads it: a plugin
   * in a separate process takes seconds to load (#197). Each pass runs in
   * its caller's actor scope.
   */
  async loadAllEnabled(): Promise<void> {
    const pass = this.loading.then(() => this.loadAllEnabledOnce());
    // The next pass waits for this one, however it ends.
    this.loading = pass.catch(() => undefined);

    return pass;
  }

  private async loadAllEnabledOnce(): Promise<void> {
    await this.assertSeparateProcessesStartable();

    let movedOn = await this.loadPass();

    for (let passes = 1; movedOn.length > 0; passes += 1) {
      if (passes === PLUGIN_BOOT_LOAD_PASSES) {
        this.logger.warn(
          `Plugins changed each of the ${PLUGIN_BOOT_LOAD_PASSES} times this process tried to load them, and are ` +
            `not loaded until a restart: ${quotedSlugs(movedOn)}`,
        );
        break;
      }

      try {
        movedOn = await this.loadPass(movedOn);
      } catch (err) {
        // Only the read of the rows can fail a pass. The first one's failure
        // fails the boot; by now other plugins are loaded and serving.
        logFailure(
          this.logger,
          `Failed to read again the plugins that changed while this process booted; not loaded until a restart: ${quotedSlugs(movedOn)}`,
          err,
        );
        break;
      }
    }

    await this.warmOtherCategories();
  }

  /**
   * Reads the enabled plugin rows and loads each, and answers those whose row
   * moved on before their load began (#1180). With `again`, it looks only at
   * those plugins: one switched off or uninstalled meanwhile is not read back,
   * and so stays unloaded.
   */
  private async loadPass(again?: readonly Plugin[]): Promise<Plugin[]> {
    // `uninstalledAt: null` is belt-and-braces with the invariant that
    // uninstall force-disables: the tombstone predicate every C3+ query
    // carries is cheapest to keep locally true rather than provably implied.
    // Each category loads in the one process that serves it (#1083), so a
    // plugin of a category this process doesn't name is another process's.
    const plugins = await this.db.plugin.findMany({
      where: {
        enabled: true,
        uninstalledAt: null,
        category: { in: [...this.options.loadCategories] },
        ...(again === undefined ? {} : { id: { in: again.map(({ id }) => id) } }),
      },
    });
    const movedOn: Plugin[] = [];

    this.logger.log(
      again === undefined
        ? `Loading ${plugins.length} enabled plugin(s)`
        : `Loading ${plugins.length} plugin(s) again: they changed while this process booted`,
    );

    const toLoad = plugins.filter((plugin) => {
      if (this.registry.has(plugin.slug)) {
        this.logger.debug(`Plugin '${plugin.slug}' is already loaded — skipping`);

        return false;
      }

      return true;
    });

    // Every manifest is read before any plugin loads, so the names of the
    // server secrets set are read once for every plugin whose active `server`
    // part requires one, and not at all when none does (#581). A manifest
    // that fails re-validation is kept as its failure and quarantined in
    // turn below, as it always has been.
    const readings = toLoad.map((plugin) => ({ plugin, reading: this.readManifest(plugin) }));
    const serverSecrets = await this.readServerSecretNames(readings);

    for (const { plugin, reading } of readings) {
      // A manifest that fails re-validation quarantines, as it always has,
      // whatever this process can run: the fault is in the plugin, and the
      // validator asks nothing of the Node.js version. Only the runtime and
      // settings checks below skip (#197).
      if ('error' in reading) {
        await this.quarantine(plugin, reading.error);
        continue;
      }

      // Before the settings check, so the reason is recorded whatever the
      // settings say: no settings write lets this process run the plugin.
      const runtimeFault = this.executionPolicy.runtimeFaultOf(plugin);

      if (runtimeFault !== null) {
        await this.skipUnrunnable(plugin, runtimeFault);
        continue;
      }

      try {
        const { validated } = reading;
        const settingsFault =
          serverSecrets === null
            ? this.unreadSecretsFault(plugin, validated)
            : this.serverSettingsFault(
                plugin,
                validated,
                serverSecrets.of(SERVER_PLUGIN_UNIT, plugin.id).serverSecrets,
              );

        if (settingsFault !== null) {
          this.logger.warn(
            `Plugin '${plugin.slug}' v${plugin.version} is switched on but not loaded: ${settingsFault}`,
          );
          continue;
        }

        if (!(await this.loadOne(plugin, validated.manifest))) {
          movedOn.push(plugin);
          continue;
        }

        this.logger.log(`Loaded plugin '${plugin.slug}' v${plugin.version} (${plugin.category})`);
      } catch (err) {
        await this.quarantine(plugin, err);
      }
    }

    return movedOn;
  }

  /**
   * Rejects when a category this process loads runs its plugins in a
   * separate process and the process can't start one (#197): with a
   * `PluginProcessProductMissingError` when the options name no
   * process product for it or no bundle for the process, and with a
   * {@link PluginsRootWildcardError} when the plugins root's real path holds
   * a `*`, which the process's read permission would take as a wildcard.
   * Checked whatever Node.js this is: the app is put together the same way
   * on every one.
   */
  private async assertSeparateProcessesStartable(): Promise<void> {
    const runsApart = this.options.loadCategories.filter((category) =>
      this.executionPolicy.canRunInSeparateProcess(category),
    );

    for (const category of runsApart) {
      separateProcessMeansOf(this.options, category);
    }

    if (runsApart.length === 0) {
      return;
    }

    // A root that can't be resolved is left to the directory resolver,
    // which fails each plugin's load with what it found.
    const realRoot = await realpathOrNull(resolve(this.options.pluginsRoot));

    if (realRoot?.includes('*') === true) {
      throw new PluginsRootWildcardError(realRoot);
    }
  }

  /**
   * The names of the server secrets set, for every plugin whose active
   * `server` part requires one (#581), or null when the read fails. One
   * failed query is not every plugin's fault: a plugin that requires no
   * server secret loads without the names, and one that requires them is
   * skipped until a restart can read them. Not quarantined, since nothing is
   * wrong with the plugin itself.
   */
  private async readServerSecretNames(
    readings: readonly { readonly plugin: Plugin; readonly reading: ManifestReading }[],
  ): Promise<JudgedSecretNames | null> {
    try {
      return await loadJudgedSecretNames(this.db, {
        plugins: readings.map(({ plugin, reading }) => ({
          id: plugin.id,
          manifest: 'validated' in reading ? activeManifestOf(reading.validated, this.configSchema) : null,
        })),
        units: [SERVER_PLUGIN_UNIT],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `Couldn't read the server secrets set, so plugins that require one are not loaded until a restart: ${message}`,
      );

      return null;
    }
  }

  /**
   * Why a plugin is skipped when the boot couldn't read the server secrets
   * set (#581): only a plugin whose active `server` part requires one needs
   * them. The rest are judged on their document alone, which is all the rule
   * asks of them.
   */
  private unreadSecretsFault(plugin: Plugin, validated: PluginManifestValidationResult): string | null {
    if (activeManifestOf(validated, this.configSchema).requiresSecrets.server) {
      return "the server secrets it requires couldn't be read to judge its settings. The next restart judges them again";
    }

    return this.serverSettingsFault(plugin, validated, new Set<string>());
  }

  /** The plugin's stored manifest re-validated, or why it failed, which the boot quarantines it for. */
  private readManifest(plugin: Plugin): ManifestReading {
    try {
      return { validated: this.validateManifest(plugin) };
    } catch (error) {
      return { error };
    }
  }

  /**
   * Compiles the active settings schema of every switched-on plugin this
   * process does not load (#697). In the api the readers judge those
   * plugins' settings all the same: the permission catalog counts every
   * serving plugin's decisions under its edit lock, data-gateway plugins
   * included, and without this the first count after a restart would pay
   * each schema's compile inside that lock. The gateway coordinator runs no
   * catalog and pays the warm for plugins only the api judges: bounded, and
   * once per boot.
   *
   * Only a warm: nothing is judged, loaded or quarantined, since another
   * process owns these plugins and answers for them. A manifest that fails
   * re-validation is skipped as quietly, for the same reason: the readers
   * cannot read it either, so they have no schema to compile. A failed read
   * is logged and costs only the head start.
   */
  private async warmOtherCategories(): Promise<void> {
    const loaded = new Set<PluginCategory>(this.options.loadCategories);
    const others = Object.values(PluginCategory).filter((category) => !loaded.has(category));

    if (others.length === 0) {
      return;
    }

    let plugins: Pick<Plugin, 'manifestJson' | 'slug'>[];

    try {
      plugins = await this.db.plugin.findMany({
        where: { enabled: true, uninstalledAt: null, category: { in: others } },
        select: { slug: true, manifestJson: true },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Couldn't read other processes' plugins to compile their settings schemas: ${message}`);

      return;
    }

    for (const plugin of plugins) {
      let manifest: PluginManifest;

      try {
        ({ manifest } = this.validateManifest(plugin));
      } catch {
        this.logger.debug(`Plugin '${plugin.slug}' has a stored manifest that fails re-validation; not warmed`);
        continue;
      }

      warmSettingsSchemas(this.configSchema, manifest);
    }
  }

  /**
   * Why the server's settings keep the plugin from loading, or `null` when
   * they don't (#697). Asked of the dormancy rule for the Server unit, as
   * every reader of "served" asks it, so the loader and the readers cannot
   * disagree about the server's settings: the rule also rejects a document
   * that is not an object, which the schema alone may accept, and settings
   * missing a required server secret (#581).
   *
   * Judging the document compiles the active schema, so the boot pays the
   * first compile of each plugin this process loads; {@link warmOtherCategories}
   * pays it for the rest. Either way the first reader after a restart does
   * not pay it inside the permission catalog's lock window.
   *
   * The reason is worked out only for a plugin the rule refuses, from the
   * compiled schema the rule just used, so it costs no second compile.
   */
  private serverSettingsFault(
    plugin: Plugin,
    validated: PluginManifestValidationResult,
    serverSecrets: ReadonlySet<string>,
  ): string | null {
    const dormancy = serverUnitDormancyOf(this.configSchema, validated, plugin.config, serverSecrets);

    if (dormancy === null) {
      return null;
    }

    // The rule judges the server's settings by the `server` part alone (#581),
    // and a manifest with no such part has none to fail, so the target is
    // there whenever the rule refuses.
    const target = settingsSchemaTargetOf(validated.manifest, 'server');
    let issues: readonly PluginConfigIssue[];

    try {
      issues =
        target === null
          ? []
          : [
              ...configDocumentIssues(this.configSchema, target, plugin.config),
              ...missingSecretIssues(plugin.slug, validated.manifest.config.server, { secrets: serverSecrets }),
            ];
    } catch (err) {
      if (err instanceof PluginConfigSchemaUnusableError) {
        return (
          `its settings schema cannot be used (${err.detail}). ` +
          'An update to a version whose settings schema can be used cures it, and the next restart loads it'
        );
      }

      throw err;
    }

    // The rule refused, but the schema names nothing: said plainly rather
    // than as an empty list, should the rule ever refuse on more than issues.
    if (issues.length === 0) {
      return `the dormancy rule reads its Server unit as '${dormancy}', though its settings schema reports no issue`;
    }

    const named = issues.map((issue) => `${issue.path === '' ? '<root>' : issue.path}: ${issue.message}`).join('; ');

    return (
      `the server's settings don't satisfy its current version (${named}). ` +
      'A server admin saves settings it accepts, with every secret it requires, and the next restart loads it'
    );
  }

  /** Loads one plugin. Answers false, having read and run nothing, when its row has moved on (#1180). */
  private async loadOne(plugin: Plugin, manifest: PluginManifest): Promise<boolean> {
    // Recorded before anything is read from the directory, resolving it
    // included (#1094): from then on the sweep keeps it. The row was read
    // before the earlier plugins loaded, and an update approved since leaves
    // the old directory to the sweep, so the record is written only while the
    // row still names it, under the lock the sweep takes (#1180). When the
    // database can't say, the load goes ahead from the row as read, and a
    // failed load never disables a plugin whose row has since moved on (see
    // quarantine). A load that fails after this keeps the record until
    // shutdown, and with it the directory, whose code may be partly imported.
    // A checksum that is not one records nothing; the resolver refuses it.
    const sha256 = parsePluginArtifactSha256(plugin.installedSha256);

    if (sha256 !== null && !(await this.recordLoad(plugin, sha256))) {
      return false;
    }

    const directory = await this.directories.resolve(plugin.slug, plugin.installedSha256);

    // Before anything else is read from the directory, and before any of its
    // code is imported. Every plugin artifact has a directory of its own
    // (#224), so the one installedSha256 names holds the version the row
    // activated; another version there is drift, not a staged update
    // awaiting consent, and loading it would run code nobody approved.
    const diskVersion = await this.readDiskVersion(directory.manifestPath);

    if (diskVersion !== plugin.version) {
      throw new PluginDiskVersionMismatchError(plugin.slug, plugin.version, diskVersion);
    }

    const descriptor = await this.readPackageDescriptor(plugin.slug, directory.packageJsonPath);
    const entrypoint = resolvePluginEntrypoint(plugin.slug, descriptor, directory.rootDir);
    // Symlink-aware containment re-check: the lexical check inside
    // `resolvePluginEntrypoint` cannot see a `dist -> /` style link.
    const realEntrypoint = await assertResolvedEntrypointContained(plugin.slug, entrypoint, directory.rootDir);

    // Prime BEFORE the plugin starts: a plugin reading config or a server
    // secret during construction sees its stored value, not the empty
    // default (#581). A plugin in a separate process gets both in the frame
    // that loads it (#197).
    this.configService.prime(plugin.slug, plugin.config);
    await this.secretSnapshots.prime({ slug: plugin.slug, pluginId: plugin.id, manifest });

    const context = this.contextFactory.create({
      pluginId: plugin.id,
      slug: plugin.slug,
      installedAt: plugin.installedAt,
      manifest,
    });
    const executionMode = this.executionPolicy.effectiveModeOf(plugin);
    const starter =
      executionMode === PluginExecutionMode.SeparateProcess ? this.separateProcessStarter : this.inProcessStarter;
    const started = await starter.start({
      plugin,
      manifest,
      entrypoint: realEntrypoint,
      rootDir: directory.rootDir,
      context,
    });

    // The server's check, not the plugin's: the plugin says what it built,
    // and only the process hosting the category knows what it can serve.
    let productFault: string | null;

    try {
      productFault = this.options.productChecks?.[plugin.category]?.(started.product) ?? null;
    } catch (err) {
      // A check that throws refuses the product as well; the failure is the
      // check's, so it goes on unchanged (#1686).
      await started.dispose();

      throw err;
    }

    if (productFault !== null) {
      // The factory ran, so the product may hold handles of its own, or a
      // separate process runs it; the server refuses it, and lets go of
      // them first (#1686, #197).
      await started.dispose();

      throw new PluginProductShapeError(plugin.slug, productFault);
    }

    const loaded: LoadedPlugin = {
      dispose: started.dispose,
      executionMode,
      pluginId: plugin.id,
      slug: plugin.slug,
      category: plugin.category,
      scope: plugin.scope,
      sha256: directory.sha256,
      installedAt: plugin.installedAt,
      manifest,
      instance: started.product,
    };

    try {
      this.registry.register(plugin.slug, loaded, { enabled: true });
    } catch (err) {
      // The registry kept the copy it had, so nothing serves this one, and
      // nothing would let go of it, or of its separate process (#197).
      await started.dispose();

      throw err;
    }

    try {
      await this.completeLoad(plugin);
    } catch (err) {
      // A failure after `register` leaves this copy served and holding what
      // its factory opened; it is let go of before the quarantine (#1686).
      // Only this copy: never another the slug names by now (#197).
      if (this.registry.get(plugin.slug) === loaded) {
        await this.registry.drop(plugin.slug);
      }

      throw err;
    }

    return true;
  }

  /** What a load does once the plugin is registered: records it ready, and clears the self-healing flags. */
  private async completeLoad(plugin: Plugin): Promise<void> {
    // Only now does the record say the load completed (#1083): until here a
    // failure keeps the record, and with it the directory, but no other
    // process may read the plugin as loaded.
    await this.markReady(plugin.slug);

    // The code now running is the activated version — the disk check above
    // proved it — so a clean load is what clears both self-healing flags.
    if (plugin.loadFailed && (await this.clearLoadFailure(plugin))) {
      this.logger.log(`Plugin '${plugin.slug}' recovered from a prior load failure`);
    }

    if (plugin.restartRequired && (await this.clearRestartNotice(plugin))) {
      this.logger.log(`Plugin '${plugin.slug}' v${plugin.version} loaded post-update — restartRequired cleared`);
    }
  }

  /**
   * Clears an earlier load failure after a clean load, and answers whether it
   * did. A write of its own: an update approved, or the execution mode
   * changed, during the load owes a restart, but this install did load, and a
   * failure left on its row would hide it from the running plugins (#1180).
   *
   * Only while the row is still switched on (#197). The boot read the
   * failure, and a plugin in a separate process can crash its way into a new
   * quarantine before a slow write of its record lets the load finish. That
   * quarantine switched the row off, and its failure is the one a server
   * admin must see, not one this load cleared.
   */
  private async clearLoadFailure(plugin: Plugin): Promise<boolean> {
    const { count } = await this.db.plugin.updateMany({
      where: { id: plugin.id, installedAt: plugin.installedAt, enabled: true, uninstalledAt: null },
      data: { loadFailed: false, loadError: null },
    });

    return count === 1;
  }

  /**
   * Clears `restartRequired`, after a clean load or a skip, and answers
   * whether it did.
   *
   * Only while the row still names the living install, the artifact and the
   * execution mode this process read (#1180). An update approved, an
   * uninstall, or a change of mode while the plugin loaded asked for a restart
   * of its own, and clearing that notice would hide it from the server admin.
   * The mode is compared, not the override: an override that names the mode
   * the plugin already runs in asks for no restart, so it keeps no notice.
   */
  private async clearRestartNotice(plugin: Plugin): Promise<boolean> {
    const { count } = await this.db.plugin.updateMany({
      where: {
        id: plugin.id,
        uninstalledAt: null,
        installedSha256: plugin.installedSha256,
        installedAt: plugin.installedAt,
        OR: this.executionPolicy
          .overridesKeepingModeOf(plugin)
          .map((executionModeOverride) => ({ executionModeOverride })),
      },
      data: { restartRequired: false },
    });

    return count === 1;
  }

  /**
   * Skips a plugin whose execution mode this process can't run (#197). It
   * logs why, and records the reason on the plugin load record so the
   * inventory reports the plugin switched on but not running. A checksum that
   * is not one records nothing, as a load records nothing for it.
   *
   * The one write to the row clears `restartRequired`, as a clean load does:
   * restarting on the same Node.js changes nothing, and the inventory says
   * why the plugin isn't running. Nothing is quarantined or switched off.
   * Neither write's failure fails the boot or quarantines the plugin: each
   * is logged, and the heartbeat writes the record again.
   */
  private async skipUnrunnable(plugin: Plugin, reason: PluginNotRunningReason): Promise<void> {
    this.logger.error(
      `Plugin '${plugin.slug}' runs in its own process, which needs Node.js ${SEPARATE_PROCESS_MIN_NODE_MAJOR} or ` +
        `later; this process runs Node.js ${this.executionPolicy.nodeVersion}. It is switched on but not running.`,
    );

    const sha256 = parsePluginArtifactSha256(plugin.installedSha256);
    if (sha256 !== null) {
      try {
        await this.recorder.recordNotRunning(plugin.slug, sha256, plugin.installedAt, reason);
      } catch (err) {
        logFailure(
          this.logger,
          `Failed to record that plugin '${plugin.slug}' is not running; the next heartbeat writes it again`,
          err,
        );
      }
    }

    if (!plugin.restartRequired) {
      return;
    }

    try {
      if (await this.clearRestartNotice(plugin)) {
        this.logger.log(
          `Plugin '${plugin.slug}' can't run on this Node.js, so a restart on it changes nothing — restartRequired cleared`,
        );
      }
    } catch (err) {
      logFailure(this.logger, `Failed to clear restartRequired for plugin '${plugin.slug}'`, err);
    }
  }

  /**
   * Records the artifact this process is about to run (#1094), and answers
   * whether to run it: not when the plugin row no longer names it (#1180). A
   * failure never stops the load: it is logged, and the recorder's next
   * heartbeat writes the record again.
   */
  private async recordLoad(
    { id: pluginId, installedAt, slug }: Plugin,
    sha256: PluginArtifactSha256,
  ): Promise<boolean> {
    try {
      return await this.recorder.record({ installedAt, pluginId, sha256, slug });
    } catch (err) {
      logFailure(
        this.logger,
        `Failed to record the artifact plugin '${slug}' runs; the next heartbeat writes it again`,
        err,
      );

      return true;
    }
  }

  /**
   * Records that the plugin is loaded (#1083). Its failure never fails the
   * load, which has already succeeded: it is logged, and the recorder's next
   * heartbeat writes it again.
   */
  private async markReady(slug: string): Promise<void> {
    try {
      await this.recorder.markReady(slug);
    } catch (err) {
      logFailure(
        this.logger,
        `Failed to record that plugin '${slug}' is loaded; the next heartbeat writes it again`,
        err,
      );
    }
  }

  /** The version named by the on-disk manifest, or `null` when it is missing, unreadable, or not a string. */
  private async readDiskVersion(manifestPath: string): Promise<string | null> {
    try {
      const parsed: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
      const version = typeof parsed === 'object' && parsed !== null && 'version' in parsed ? parsed.version : null;

      return typeof version === 'string' ? version : null;
    } catch {
      return null;
    }
  }

  private validateManifest(plugin: Pick<Plugin, 'manifestJson'>): PluginManifestValidationResult {
    return validatePluginManifest(plugin.manifestJson, {
      bgeVersion: this.options.bgeVersion,
      defaultLocale: this.options.defaultLocale,
    });
  }

  private async readPackageDescriptor(slug: string, packageJsonPath: string): Promise<PluginPackageDescriptor> {
    const parsed = parseNpmJson(await readFile(packageJsonPath, 'utf8'));

    if (!isPlainJsonObject(parsed)) {
      throw new PluginEntrypointError(slug, 'package.json is not a JSON object');
    }

    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- data from outside the process; parse it through a schema (#1322)
    return parsed as PluginPackageDescriptor;
  }

  /**
   * Quarantines a plugin that had loaded and was running (#197): its
   * separate process kept crashing, and the supervisor stopped starting it.
   * `err` says so, and its message becomes the plugin's load error. Its row
   * is read again, since it was last read at boot, and then quarantined as a
   * load failure is: the plugin is let go of here, and switched off with the
   * failure recorded.
   *
   * The switch-off is guarded on the artifact that ran, not the one the row
   * names now: an update approved since the boot has moved the row on, and
   * the old artifact's crashes say nothing about the new one. That row stays
   * enabled, and the plugin is let go of all the same, since nothing runs
   * it.
   *
   * The copy that crashed is named by `dispose`, the one its starter
   * answered with, which the loader registered it by. A plugin the server
   * has let go of already, or whose slug names another copy, is left alone:
   * it was disabled or uninstalled while its last process crashed, and that
   * switch is its own record. That is checked again once the row is read,
   * which takes a while: only the copy whose process crashed is ever let go
   * of here, never another the slug names by then. Nobody is in scope when a
   * process crashes, so this opens a system actor scope of its own. It
   * never rejects.
   */
  async quarantineRunning(slug: string, dispose: LoadedPlugin['dispose'], err: unknown): Promise<void> {
    try {
      await this.systemActorScope.run('plugin-process-quarantine', () => this.quarantineLoaded(slug, dispose, err));
    } catch (quarantineErr) {
      logFailure(this.logger, `Failed to quarantine plugin '${slug}', which stopped running`, quarantineErr);
    }
  }

  private async quarantineLoaded(slug: string, dispose: LoadedPlugin['dispose'], err: unknown): Promise<void> {
    const loaded = this.registry.get(slug);

    if (loaded === undefined || loaded.dispose !== dispose) {
      this.warnLetGoOfAlready(slug, err);

      return;
    }

    let row: Plugin | null = null;

    try {
      row = await this.db.plugin.findUnique({ where: { id: loaded.pluginId } });
    } catch (readErr) {
      logFailure(
        this.logger,
        `Failed to read plugin '${slug}' to quarantine it; it is let go of all the same`,
        readErr,
      );
    }

    // Asked again after the read. From here to the drop nothing waits, so
    // what is dropped below is the copy whose process crashed.
    if (this.registry.get(slug) !== loaded) {
      this.warnLetGoOfAlready(slug, err);

      return;
    }

    // Nothing runs the plugin either way, so it is let go of first, as a
    // load that failed after `register` is (see `loadOne`).
    await this.registry.drop(slug);

    if (row === null) {
      // Nothing to write the failure on, or no way to: it is let go of as a
      // quarantine would.
      this.logger.warn(`Plugin '${slug}' stopped running — letting go of it: ${describeThrown(err)}`);
      this.configService.evict(slug);
      this.secretSnapshots.evict(slug);

      return;
    }

    await this.quarantine(
      { ...row, installedSha256: loaded.sha256, installedAt: loaded.installedAt },
      err,
      'stopped running',
    );
  }

  private warnLetGoOfAlready(slug: string, err: unknown): void {
    this.logger.warn(
      `Plugin '${slug}' stopped running, and is not quarantined: the server has let go of it already ` +
        `(${describeThrown(err)})`,
    );
  }

  /**
   * The load-failure contract. Ordering is deliberate: persist the
   * quarantine FIRST (the durable state matters most), then emit — the
   * lifecycle listener writes provenance post-commit from these events,
   * and the audit pipeline picks them up identically to any mutation.
   * Its own failure is caught and logged: one broken quarantine must not
   * abort the remaining plugins' boot.
   *
   * It disables the row only while the row still names the install and the
   * checksum this process tried to load, and isn't uninstalled (#1094,
   * #197). An update approved, an uninstall, or an uninstall and reinstall,
   * of the same artifact too, while the load ran or the plugin ran in a
   * separate process, has moved the row on, and the old copy failing says
   * nothing about the row now; that row is left as it is, with a warning,
   * and nothing is emitted.
   *
   * The switch-off is guarded on the row still being enabled, and its
   * event is emitted only when this call made the switch: a row an admin
   * or another process switched off in the meantime keeps that switch as
   * its own record, and the loader must not claim it (#1153). The failure
   * itself is recorded either way.
   *
   * `what` says, for the log, what the plugin did: a plugin whose separate
   * process kept crashing had loaded (#197).
   */
  private async quarantine(
    plugin: Plugin,
    err: unknown,
    what: 'failed to load' | 'stopped running' = 'failed to load',
  ): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    logFailure(this.logger, `Plugin '${plugin.slug}' ${what} — quarantining`, err);

    // The snapshots may have been primed before the failure; a quarantined
    // plugin must not keep serving config, hold decrypted secrets (#581), or
    // ride the refresh backstop.
    this.configService.evict(plugin.slug);
    this.secretSnapshots.evict(plugin.slug);

    // Nothing is dropped here: whoever registered the copy that failed has
    // let go of it already, that copy and no other the slug names (#1686,
    // #197). Before `register` there is nothing to drop.

    try {
      const initiatedAt = new Date();
      // One transaction: the switch-off and the failure record land together,
      // or, when the row has moved on, neither does (#1094).
      const stillTheCopyThatFailed = {
        id: plugin.id,
        installedSha256: plugin.installedSha256,
        installedAt: plugin.installedAt,
        uninstalledAt: null,
      };
      const { switchedOff, updated } = await this.db.$transaction(async (tx) => {
        const flipped = await tx.plugin.updateMany({
          where: { ...stillTheCopyThatFailed, enabled: true },
          data: { enabled: false },
        });
        const row = await tx.plugin.update({
          where: stillTheCopyThatFailed,
          data: { loadFailed: true, loadError: message },
          select: { id: true, slug: true, enabled: true, loadFailed: true, loadError: true },
        });

        return { switchedOff: flipped.count === 1, updated: row };
      });

      this.emitter.emit(
        PluginLoadFailedEvent.eventName,
        new PluginLoadFailedEvent(
          { id: plugin.id, slug: plugin.slug, loadFailed: plugin.loadFailed, loadError: plugin.loadError },
          { id: updated.id, slug: updated.slug, loadFailed: updated.loadFailed, loadError: updated.loadError },
          initiatedAt,
        ),
      );

      if (switchedOff) {
        this.emitter.emit(
          PluginUnitSwitchedOffEvent.eventName,
          new PluginUnitSwitchedOffEvent(
            {
              scopeType: 'Server',
              before: { id: plugin.id, slug: plugin.slug, enabled: true },
              after: { id: updated.id, slug: updated.slug, enabled: updated.enabled },
            },
            initiatedAt,
          ),
        );
      }
    } catch (persistErr) {
      if (isPrismaDependentRecordNotFoundError(persistErr)) {
        this.logger.warn(`Left plugin '${plugin.slug}' as it is: its row no longer names the install that ${what}`);
        return;
      }

      logFailure(this.logger, `Failed to persist quarantine for plugin '${plugin.slug}'`, persistErr);
    }
  }
}
