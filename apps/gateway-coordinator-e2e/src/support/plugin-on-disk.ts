import type { Prisma, PrismaClient } from '@bge/database';
import { PluginCategory, PluginScope } from '@bge/database';
import { BGG_FIXTURES_DIRNAME } from '@bge/gateway-driver-boardgamegeek/testing';
import { IGDB_FIXTURES_DIRNAME } from '@bge/gateway-driver-igdb/testing';
import { FALLBACK_LOCALE } from '@bge/i18n';
import { BGE_VERSION } from '@bge/version';
import type { PluginManifest } from '@boardgamesempire/plugin-manifest';
import { resolveLocalizedString, validatePluginManifest } from '@boardgamesempire/plugin-manifest';
import { afterAll, beforeAll } from '@jest/globals';
import { build as bundle } from 'esbuild';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { FixtureBuild } from './fixture-build';
import { FIRST_BUILD } from './fixture-build';

/**
 * Puts the fixture plugin where the coordinator finds an installed plugin
 * (#1083): its files under a plugins root, in the artifact directory the
 * install ingress would place them in, and its rows as an install leaves
 * them once a server admin has switched the plugin on. No api runs in this
 * suite, so nothing installs: the files and the rows are written directly.
 */

const FIXTURE_DIR = path.join(__dirname, '..', 'fixtures', 'in-memory-gateway-plugin');

/** apps/gateway-coordinator-e2e/src/support → the workspace's `libs` and `plugins`. */
const LIBS_DIR = path.join(__dirname, '..', '..', '..', '..', 'libs');
const PLUGINS_DIR = path.join(__dirname, '..', '..', '..', '..', 'plugins');

const STUBS_DIR = path.join(LIBS_DIR, 'scripts', 'src', 'plugin-bundle', 'stubs');

/** The export condition that resolves a workspace package to its sources, as `tsconfig.base.json` names it. */
const WORKSPACE_SOURCE_CONDITION = '@board-games-empire/backend';

/**
 * The fixture's entries: its plugin; one whose factory returns no driver
 * factory; and three that fail as the build asks them to, by crashing their
 * process, blocking its event loop or exhausting its heap (#197). Those three
 * run only in a separate process.
 */
export type FixtureEntry = 'index' | 'not-a-factory' | 'crash-on-search' | 'hang-on-fetch' | 'exhaust-memory';

export interface FixturePlacement {
  /** What the entry is built with: {@link FIRST_BUILD} unless set. */
  readonly build?: FixtureBuild;

  readonly entry: FixtureEntry;

  /**
   * Top-level plugin manifest fields that replace the fixture's, such as a
   * `config` whose server part has a settings schema of the spec's own (#697,
   * #581). `slug` and `version` still come from the placement and its build.
   */
  readonly manifestFields?: Readonly<Record<string, unknown>>;

  /** The plugin's slug, which names its directory under the plugins root and its rows. */
  readonly slug: string;
}

/** One version of the fixture plugin as it lies under a plugins root, in its artifact directory. */
export interface PlacedPlugin {
  /** The plugin manifest written beside its code. */
  readonly manifest: Record<string, unknown>;

  /** The checksum its artifact directory is named for, which its row records as `installedSha256`. */
  readonly sha256: string;

  readonly slug: string;
  readonly version: string;
}

export interface SeededPlugin {
  /** The plugin's DataGateway row. */
  readonly gatewayId: string;

  /** The install the rows name. */
  readonly installedAt: Date;

  readonly pluginId: string;
}

/**
 * Makes a plugins root for the spec file that calls it, in `beforeAll`: a
 * fresh directory outside the workspace, as a deployment's is, so nothing a
 * plugin imports can resolve from the workspace's `node_modules`. `afterAll`
 * removes it. The returned function names the directory.
 */
export function usePluginsRoot(): () => string {
  let root: string | undefined;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'bge-coordinator-e2e-plugins-'));
  });

  afterAll(async () => {
    const removing = root;
    root = undefined;

    if (removing !== undefined) {
      await rm(removing, { recursive: true, force: true });
    }
  });

  return () => {
    if (root === undefined) {
      throw new Error('The plugins root is not made: usePluginsRoot() makes it in beforeAll');
    }

    return root;
  };
}

/**
 * Bundles one of the fixture's entries with esbuild into a single file and
 * places it at `<pluginsRoot>/<slug>/<sha256>/dist/index.js`, beside its
 * plugin manifest and its `package.json`.
 *
 * The file is an ES module. The plugin loader imports a plugin with
 * `import()` and takes the module's default export as the plugin's factory,
 * and that is the factory itself only for an ES module. Of a CommonJS file
 * compiled from `export default`, `import()` gives `module.exports`, which
 * holds the factory one level down, and the loader refuses it.
 *
 * It carries everything it runs, as a plugin artifact does: the plugins root
 * is outside the workspace, so nothing resolves from `node_modules` when the
 * coordinator imports it. `@nestjs/microservices` and `@jest/globals`, which
 * the workspace packages it bundles import and the plugin never calls, are
 * swapped for the stubs that `libs/scripts/src/bin/bundle-plugin.mjs` uses too
 * (#1084).
 *
 * The directory is named for a checksum of the three files, as
 * {@link writeArtifactDirectory} writes them.
 */
export async function placeFixturePlugin(pluginsRoot: string, placement: FixturePlacement): Promise<PlacedPlugin> {
  const { entry, slug, build = FIRST_BUILD, manifestFields = {} } = placement;

  const bundled = await bundle({
    entryPoints: [path.join(FIXTURE_DIR, 'src', `${entry}.ts`)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    conditions: [WORKSPACE_SOURCE_CONDITION],
    alias: {
      '@nestjs/microservices': path.join(STUBS_DIR, 'nestjs-microservices.ts'),
      '@jest/globals': path.join(STUBS_DIR, 'jest-globals.ts'),
    },
    define: { __FIXTURE_BUILD__: JSON.stringify(build) },
    write: false,
    logLevel: 'silent',
  });

  if (bundled.warnings.length > 0) {
    throw new Error(
      `Bundling the fixture plugin's '${entry}' entry warned: ${bundled.warnings.map((warning) => warning.text).join('; ')}`,
    );
  }

  const [code] = bundled.outputFiles;

  const manifest: Record<string, unknown> = {
    ...(JSON.parse(await readFile(path.join(FIXTURE_DIR, 'manifest.json'), 'utf8')) as Record<string, unknown>),
    ...manifestFields,
    slug,
    version: build.version,
  };

  // Written here and not kept beside the fixture's sources: Nx reads a
  // `package.json` anywhere under a project as a project of its own. What it
  // says follows from the build above, an ES module at `dist/index.js`.
  const descriptor = { name: slug, version: build.version, type: 'module', main: './dist/index.js' };

  const sha256 = await writeArtifactDirectory(
    pluginsRoot,
    slug,
    new Map<string, Buffer | string>([
      ['dist/index.js', Buffer.from(code.contents)],
      ['manifest.json', `${JSON.stringify(manifest, null, 2)}\n`],
      ['package.json', `${JSON.stringify(descriptor, null, 2)}\n`],
    ]),
  );

  return { slug, version: build.version, sha256, manifest };
}

/** An official plugin, by its folder under `plugins/` (#1084). */
export type BuiltPluginName = 'boardgamegeek' | 'igdb';

export interface BuiltPluginPlacement {
  /**
   * Which of its bundle's entries runs as its `dist/index.js`: `index`, the
   * plugin as it ships, or `recorded-upstream`, the same plugin answering
   * from its driver's recorded upstream fixtures instead of the network.
   */
  readonly entry: 'index' | 'recorded-upstream';

  readonly plugin: BuiltPluginName;
}

/**
 * Where each official plugin's driver keeps the recorded upstream answers its
 * test entry reads, and the folder beside `dist` the test entry reads them from.
 */
const RECORDED_UPSTREAM: Readonly<Record<BuiltPluginName, { readonly dirname: string; readonly source: string }>> = {
  boardgamegeek: {
    dirname: BGG_FIXTURES_DIRNAME,
    source: path.join(LIBS_DIR, 'gateway', 'driver', 'boardgamegeek', 'src', 'testing', 'fixtures'),
  },
  igdb: {
    dirname: IGDB_FIXTURES_DIRNAME,
    source: path.join(LIBS_DIR, 'gateway', 'driver', 'igdb', 'src', 'testing', 'fixtures'),
  },
};

/** Each entry's file, as the plugin's `bundle` target writes it. */
const BUILT_ENTRY_FILES: Readonly<Record<BuiltPluginPlacement['entry'], string>> = {
  index: path.join('dist', 'index.js'),
  'recorded-upstream': path.join('dist-test', 'recorded-upstream.js'),
};

/**
 * Places an official plugin as its `bundle` target built it (#1084): its
 * plugin manifest and `package.json` as they are in `plugins/<plugin>`, and
 * the entry's file as `dist/index.js`, under
 * `<pluginsRoot>/<slug>/<sha256>/`. For the `recorded-upstream` entry, the
 * driver's recorded upstream answers go in the folder beside `dist` that
 * entry reads them from.
 *
 * Nothing is bundled here: the e2e's Nx target depends on each plugin's
 * `bundle`, so the file is the one the plugin's own specs ran against. A
 * missing file fails naming the command that builds it.
 */
export async function placeBuiltPlugin(pluginsRoot: string, placement: BuiltPluginPlacement): Promise<PlacedPlugin> {
  const { plugin, entry } = placement;
  const pluginDir = path.join(PLUGINS_DIR, plugin);
  const entryFile = path.join(pluginDir, BUILT_ENTRY_FILES[entry]);

  if (!existsSync(entryFile)) {
    throw new Error(
      `The ${plugin} plugin's '${entry}' entry is not built: ${entryFile} is missing. ` +
        `Run 'npm run nx run plugin-data-gateway-${plugin}:bundle', or run this suite through its Nx e2e target, which builds it.`,
    );
  }

  const manifestText = await readFile(path.join(pluginDir, 'manifest.json'));
  const manifest = JSON.parse(manifestText.toString('utf8')) as Record<string, unknown>;
  const { slug, version } = manifest;

  if (typeof slug !== 'string' || typeof version !== 'string') {
    throw new Error(`The ${plugin} plugin's manifest.json names no slug or version`);
  }

  const files = new Map<string, Buffer | string>([
    ['dist/index.js', await readFile(entryFile)],
    ['manifest.json', manifestText],
    ['package.json', await readFile(path.join(pluginDir, 'package.json'))],
  ]);

  if (entry === 'recorded-upstream') {
    const { dirname, source } = RECORDED_UPSTREAM[plugin];

    for (const name of await readdir(source, { recursive: true })) {
      const file = path.join(source, name);

      if ((await stat(file)).isFile()) {
        files.set(`${dirname}/${name.split(path.sep).join('/')}`, await readFile(file));
      }
    }
  }

  const sha256 = await writeArtifactDirectory(pluginsRoot, slug, files);

  return { slug, version, sha256, manifest };
}

/**
 * Writes `files`, each by its path relative to the artifact directory, into
 * `<pluginsRoot>/<slug>/<sha256>/`, and answers the checksum. An install names
 * the directory for the checksum of the plugin artifact it received; here it
 * is a SHA-256 over every file written, each path then its contents, in path
 * order. Either way the name is what the row records, and two builds get two
 * directories.
 */
async function writeArtifactDirectory(
  pluginsRoot: string,
  slug: string,
  files: ReadonlyMap<string, Buffer | string>,
): Promise<string> {
  const paths = [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const hash = createHash('sha256');
  for (const file of paths) {
    hash
      .update(file)
      .update('\0')
      .update(files.get(file) ?? '')
      .update('\0');
  }

  const sha256 = hash.digest('hex');
  const directory = path.join(pluginsRoot, slug, sha256);

  for (const file of paths) {
    const target = path.join(directory, ...file.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, files.get(file) ?? '');
  }

  return sha256;
}

/**
 * The placed plugin manifest, validated against the running version as
 * install and an update's activation validate one before they write. So a
 * fixture manifest an install would refuse fails here, not as a quarantine
 * in the coordinator.
 */
function validatedManifest(placed: PlacedPlugin): PluginManifest {
  return validatePluginManifest(placed.manifest, { bgeVersion: BGE_VERSION, defaultLocale: FALLBACK_LOCALE }).manifest;
}

/** The plugin manifest as a plugin's row stores it, in `manifestJson`: the validated one. */
export function storedManifest(placed: PlacedPlugin): Prisma.InputJsonValue {
  // A validated manifest is plain JSON. Its settings schemas are typed as
  // records of unknown values, which Prisma's JSON input type doesn't take.
  return validatedManifest(placed) as Prisma.InputJsonValue;
}

/**
 * Writes the rows of a data-gateway plugin that was installed from `placed`
 * and then switched on: the `Plugin` row and its DataGateway row, with the
 * columns `PluginInstallerService` writes for a manual upload.
 *
 * Two columns are the switch-on's, not the install's. An install leaves a
 * plugin's server switch off, and a server admin turns it on: `enabled`.
 * Nothing has loaded the plugin at that point, so the switch-on marks it
 * `restartRequired`, which the boot that loads it clears.
 *
 * The installing server admin is a `User` row written directly: the
 * DataGateway row names its creator by a foreign key.
 *
 * `overrides.config` is the server's settings, `Plugin.config`, as a server
 * admin's settings write leaves them (#697). Left out, the row takes the
 * column's default, `{}`, as an install does.
 */
export async function seedPluginRows(
  db: PrismaClient,
  placed: PlacedPlugin,
  overrides: { readonly config?: Prisma.InputJsonValue } = {},
): Promise<SeededPlugin> {
  const manifest = validatedManifest(placed);

  const handle = randomUUID();
  const installer = await db.user.create({
    data: { username: `plugin-installer-${handle}`, email: `plugin-installer-${handle}@example.test` },
    select: { id: true },
  });

  const installedAt = new Date();
  const plugin = await db.plugin.create({
    data: {
      slug: manifest.slug,
      version: manifest.version,
      category: PluginCategory.DataGateway,
      scope: PluginScope.Server,
      manifestJson: storedManifest(placed),
      installedFromUrl: null,
      installedSha256: placed.sha256,
      registrySlug: null,
      installedById: installer.id,
      installedAt,
      enabled: true,
      restartRequired: true,
      ...(overrides.config === undefined ? {} : { config: overrides.config }),
    },
    select: { id: true },
  });

  const gateway = await db.dataGateway.create({
    data: {
      name: resolveLocalizedString(manifest.displayName, { locale: FALLBACK_LOCALE, defaultLocale: FALLBACK_LOCALE }),
      pluginId: plugin.id,
      enabled: true,
      createdById: installer.id,
    },
    select: { id: true },
  });

  return { pluginId: plugin.id, gatewayId: gateway.id, installedAt };
}

/**
 * Removes every plugin's rows, each DataGateway row and each plugin load
 * record. A coordinator loads every data-gateway plugin the database holds,
 * so a spec file clears what the file before it left before it seeds its
 * own. The DataGateway rows go first: each plugin's row is held by its
 * DataGateway's.
 */
export async function clearPluginRows(db: PrismaClient): Promise<void> {
  await db.dataGateway.deleteMany({});
  await db.plugin.deleteMany({});
  await db.pluginProcessLoad.deleteMany({});
}
