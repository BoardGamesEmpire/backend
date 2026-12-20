#!/usr/bin/env node
/**
 * Bundles an in-tree plugin whole, as its plugin artifact ships it (#1084):
 *
 *   node libs/scripts/src/bin/bundle-plugin.mjs plugins/boardgamegeek
 *
 * Run it from the workspace root. It reads `<pluginDir>/manifest.json` and
 * writes, all inside the plugin's folder:
 *
 * - `dist/index.js`, one ES module from `src/index.ts`, carrying everything it
 *   runs: a plugin artifact has no `node_modules`, and the server's plugins
 *   root is outside the workspace;
 * - `dist/THIRD_PARTY_NOTICES.md`, the license of every third-party package
 *   the bundle took code from, which the bundle's own license comments no
 *   longer carry;
 * - `dist-test/recorded-upstream.js`, when `src/testing/recorded-upstream.ts`
 *   exists: the same plugin over recorded upstream answers, for the e2e. It
 *   is not part of the plugin artifact;
 * - `dist-meta/metafile.json`, the shipped entry's esbuild metafile, which the
 *   plugin's own spec reads to check the notices.
 *
 * Any warning fails the run: a warning from a bundler is a bundle that may
 * not do what the source says. Imports only Node's own modules and esbuild.
 */
import { build } from 'esbuild';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The export condition that resolves a workspace package to its sources, as `tsconfig.base.json` names it. */
const WORKSPACE_SOURCE_CONDITION = '@board-games-empire/backend';

const STUBS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugin-bundle', 'stubs');

const NO_LICENSE_FILE = 'No license file in the package.';

/**
 * A license file's name: `LICENSE`, `LICENCE-MIT`, `license.md` and the like,
 * and a `NOTICE` file, which the Apache License 2.0 (section 4(d)) requires a
 * redistribution to carry on.
 */
const LICENSE_FILE_NAME = /^(license|licence|notice)([-._].*)?$/i;

async function main() {
  const [pluginArgument, ...rest] = process.argv.slice(2);

  if (pluginArgument === undefined || rest.length > 0) {
    throw new Error('name one plugin folder: node libs/scripts/src/bin/bundle-plugin.mjs plugins/<name>');
  }

  const workspaceRoot = process.cwd();
  const pluginDir = path.resolve(workspaceRoot, pluginArgument);
  const manifest = JSON.parse(await readFile(path.join(pluginDir, 'manifest.json'), 'utf8'));

  if (typeof manifest.version !== 'string' || manifest.version === '') {
    throw new Error(`${path.join(pluginArgument, 'manifest.json')} has no version`);
  }

  const entry = path.join(pluginDir, 'src', 'index.ts');
  const testEntry = path.join(pluginDir, 'src', 'testing', 'recorded-upstream.ts');

  if (!existsSync(entry)) {
    throw new Error(`${path.relative(workspaceRoot, entry)} does not exist`);
  }

  // A stale file from an earlier run must not ship, nor pass for this run's.
  await Promise.all(
    ['dist', 'dist-test', 'dist-meta'].map((name) => rm(path.join(pluginDir, name), { recursive: true, force: true })),
  );

  const shipped = await bundle({
    workspaceRoot,
    entry,
    outfile: path.join(pluginDir, 'dist', 'index.js'),
    version: manifest.version,
  });

  await writeFile(
    path.join(pluginDir, 'dist', 'THIRD_PARTY_NOTICES.md'),
    await thirdPartyNotices(workspaceRoot, shipped.metafile),
  );

  await mkdir(path.join(pluginDir, 'dist-meta'), { recursive: true });
  await writeFile(path.join(pluginDir, 'dist-meta', 'metafile.json'), `${JSON.stringify(shipped.metafile, null, 2)}\n`);

  if (existsSync(testEntry)) {
    await bundle({
      workspaceRoot,
      entry: testEntry,
      outfile: path.join(pluginDir, 'dist-test', 'recorded-upstream.js'),
      version: manifest.version,
    });
  }
}

/** Bundles one entry. Fails, naming each warning, when esbuild warns. */
async function bundle({ workspaceRoot, entry, outfile, version }) {
  let result;

  try {
    result = await build({
      absWorkingDir: workspaceRoot,
      entryPoints: [entry],
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      conditions: [WORKSPACE_SOURCE_CONDITION],
      // The workspace packages a plugin bundles import these, and the plugin
      // never calls them. The stubs throw if the shipped code ever does.
      alias: {
        '@nestjs/microservices': path.join(STUBS_DIR, 'nestjs-microservices.ts'),
        '@jest/globals': path.join(STUBS_DIR, 'jest-globals.ts'),
      },
      define: { __PLUGIN_VERSION__: JSON.stringify(version) },
      metafile: true,
      legalComments: 'none',
      logLevel: 'silent',
    });
  } catch (error) {
    const messages = Array.isArray(error?.errors)
      ? error.errors.map(describeMessage)
      : [String(error?.message ?? error)];
    throw new Error(`bundling ${path.relative(workspaceRoot, entry)} failed: ${messages.join('; ')}`, { cause: error });
  }

  if (result.warnings.length > 0) {
    throw new Error(
      `bundling ${path.relative(workspaceRoot, entry)} warned: ${result.warnings.map(describeMessage).join('; ')}`,
    );
  }

  return result;
}

function describeMessage(message) {
  const where = message.location ? ` (${message.location.file}:${message.location.line})` : '';
  return `${message.text}${where}`;
}

/**
 * The root folder of the package an input file belongs to, as a path relative
 * to the workspace root, or `undefined` for a file outside every
 * `node_modules`. A workspace package resolves to its real path under `libs/`,
 * so it is left out: it is this project's own code, not a third party's.
 */
function packageRootOf(inputPath) {
  const marker = 'node_modules/';
  const at = inputPath.lastIndexOf(marker);

  if (at === -1) {
    return undefined;
  }

  const rest = inputPath.slice(at + marker.length).split('/');
  const nameLength = rest[0].startsWith('@') ? 2 : 1;

  return inputPath.slice(0, at + marker.length) + rest.slice(0, nameLength).join('/');
}

async function thirdPartyNotices(workspaceRoot, metafile) {
  const roots = new Set();

  for (const input of Object.keys(metafile.inputs)) {
    const root = packageRootOf(input);

    if (root !== undefined) {
      roots.add(root);
    }
  }

  const sections = [];

  for (const root of roots) {
    sections.push(await noticeOf(path.join(workspaceRoot, root)));
  }

  sections.sort((a, b) => a.heading.localeCompare(b.heading));

  return [
    '# Third-party notices',
    '',
    'This plugin carries the code of the packages below, bundled into `index.js`.',
    'Each is under its own license, given here in full.',
    '',
    ...sections.flatMap(({ heading, license, text }) => [`## ${heading}`, '', `License: ${license}`, '', text, '']),
  ].join('\n');
}

async function noticeOf(root) {
  const descriptor = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const licenseFiles = (await readdir(root)).filter((name) => LICENSE_FILE_NAME.test(name)).sort();

  const texts = [];

  // A package with only a NOTICE file still has no license text of its own.
  if (!licenseFiles.some((name) => !/^notice/i.test(name))) {
    texts.push(NO_LICENSE_FILE);
  }

  for (const name of licenseFiles) {
    texts.push(`### ${name}\n\n${(await readFile(path.join(root, name), 'utf8')).trim()}`);
  }

  return {
    heading: `${descriptor.name}@${descriptor.version}`,
    license: licenseOf(descriptor),
    text: texts.join('\n\n'),
  };
}

/** The `license` field, or the older `licenses` array or `{ type }` object some packages still use. */
function licenseOf(descriptor) {
  const { license, licenses } = descriptor;

  if (typeof license === 'string') {
    return license;
  }

  if (typeof license?.type === 'string') {
    return license.type;
  }

  if (Array.isArray(licenses)) {
    return (
      licenses
        .map((entry) => (typeof entry === 'string' ? entry : entry?.type))
        .filter(Boolean)
        .join(' OR ') || 'not stated'
    );
  }

  return 'not stated';
}

try {
  await main();
} catch (error) {
  console.error(`bundle-plugin: ${error.message}`);
  process.exitCode = 1;
}
