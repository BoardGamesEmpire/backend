import { build as bundle } from 'esbuild';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const FIXTURE_ENTRY = path.join(__dirname, 'in-memory-gateway-plugin.fixture.ts');
const STUBS_DIR = path.join(__dirname, 'stubs');

/** The export condition that resolves a workspace package to its sources, as `tsconfig.base.json` names it. */
const WORKSPACE_SOURCE_CONDITION = '@board-games-empire/backend';

/** The fixture plugin as it lies in an artifact directory. */
export interface PlacedFixturePlugin {
  /** Its entrypoint's real path, as the loader hands it over. */
  readonly entrypoint: string;

  /** Its artifact directory's real path, which the caller removes when it's done. */
  readonly rootDir: string;
}

/**
 * Bundles the in-memory gateway plugin (`in-memory-gateway-plugin.fixture.ts`)
 * with esbuild into one ES module, and places it in a new artifact directory
 * outside the workspace, as an install would (#197). The plugin's separate
 * process may read only that directory, so the bundle carries everything it
 * runs. `@nestjs/microservices` and `@jest/globals`, which the workspace
 * packages it bundles import and the plugin never calls, are swapped for the
 * stubs beside it.
 */
export async function placeInMemoryGatewayPlugin(): Promise<PlacedFixturePlugin> {
  const bundled = await bundle({
    entryPoints: [FIXTURE_ENTRY],
    bundle: true,
    platform: 'node',
    format: 'esm',
    conditions: [WORKSPACE_SOURCE_CONDITION],
    alias: {
      '@nestjs/microservices': path.join(STUBS_DIR, 'nestjs-microservices.fixture.ts'),
      '@jest/globals': path.join(STUBS_DIR, 'jest-globals.fixture.ts'),
    },
    write: false,
    logLevel: 'silent',
  });

  if (bundled.warnings.length > 0) {
    throw new Error(
      `Bundling the fixture plugin warned: ${bundled.warnings.map((warning) => warning.text).join('; ')}`,
    );
  }

  const [code] = bundled.outputFiles;

  if (code === undefined) {
    throw new Error('Bundling the fixture plugin wrote no file');
  }

  // A temp folder's path can run through a symlink (/var on macOS); the
  // loader hands over an artifact's real paths.
  const rootDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bge-plugin-host-plugin-')));
  mkdirSync(path.join(rootDir, 'dist'));
  writeFileSync(
    path.join(rootDir, 'package.json'),
    JSON.stringify({ name: 'in-memory-gateway-plugin', type: 'module', main: './dist/index.js' }),
  );
  const entrypoint = path.join(rootDir, 'dist', 'index.js');
  writeFileSync(entrypoint, code.contents);

  return { entrypoint, rootDir };
}
