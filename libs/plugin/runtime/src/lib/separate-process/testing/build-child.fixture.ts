import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** The CLI that bundles the plugin's separate process, for the specs and the coordinator build alike (#197). */
const BUILD_CLI = path.join(__dirname, '..', 'child', 'build-plugin-child.mjs');

/**
 * Bundles the plugin's separate process into a new temp folder, with the
 * same CLI and checks the coordinator build runs, and returns the bundle's
 * path (#197). The caller removes the folder (`path.dirname` of the path)
 * when it's done.
 */
export function buildPluginChild(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'bge-plugin-child-')));
  // `.cjs`, the name the server ships, so no package.json above it changes how it loads.
  const outfile = path.join(dir, 'plugin-child.cjs');

  execFileSync(process.execPath, [BUILD_CLI, outfile], { stdio: 'pipe' });

  return outfile;
}
