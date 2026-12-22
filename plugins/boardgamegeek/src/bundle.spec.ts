import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * What `bundle` (libs/scripts/src/bin/bundle-plugin.mjs) wrote. The `test`
 * target runs it first, so these specs judge the bundle a plugin artifact
 * would ship (#1084).
 */
const WORKSPACE_ROOT = join(__dirname, '..', '..', '..');
const PLUGIN_DIR = join(WORKSPACE_ROOT, 'plugins', 'boardgamegeek');

/** The package a `node_modules/...` path belongs to, or undefined for the project's own files. */
function packageOf(inputPath: string): string | undefined {
  const marker = 'node_modules/';
  const at = inputPath.lastIndexOf(marker);

  if (at === -1) {
    return undefined;
  }

  const [first, second] = inputPath.slice(at + marker.length).split('/');

  return first?.startsWith('@') ? `${first}/${second}` : first;
}

/** The folder of the package a `node_modules/...` path belongs to, relative to the workspace root. */
function packageRootOf(inputPath: string): string | undefined {
  const marker = 'node_modules/';
  const at = inputPath.lastIndexOf(marker);

  if (at === -1) {
    return undefined;
  }

  const [first] = inputPath.slice(at + marker.length).split('/');

  return (
    inputPath.slice(0, at + marker.length) +
    (first?.startsWith('@')
      ? inputPath
          .slice(at + marker.length)
          .split('/')
          .slice(0, 2)
          .join('/')
      : first)
  );
}

describe('the BoardGameGeek plugin bundle', () => {
  it('every third-party package in the bundle has a section in THIRD_PARTY_NOTICES.md (#1084)', () => {
    const metafile: { inputs: Record<string, unknown> } = JSON.parse(
      readFileSync(join(PLUGIN_DIR, 'dist-meta', 'metafile.json'), 'utf8'),
    );
    const notices = readFileSync(join(PLUGIN_DIR, 'dist', 'THIRD_PARTY_NOTICES.md'), 'utf8');

    const packages = new Set(Object.keys(metafile.inputs).flatMap((input) => packageOf(input) ?? []));
    const sectionless = [...packages].filter((name) => !new RegExp(`^## ${name}@`, 'm').test(notices));

    // A bundle with no third-party code at all would pass this vacuously, and this one carries several.
    expect(packages.size).toBeGreaterThan(0);
    expect(sectionless).toEqual([]);
  });

  it('a package that ships a NOTICE file has its text in the notices (#1084)', () => {
    const metafile: { inputs: Record<string, unknown> } = JSON.parse(
      readFileSync(join(PLUGIN_DIR, 'dist-meta', 'metafile.json'), 'utf8'),
    );
    const notices = readFileSync(join(PLUGIN_DIR, 'dist', 'THIRD_PARTY_NOTICES.md'), 'utf8');

    const roots = new Set(Object.keys(metafile.inputs).flatMap((input) => packageRootOf(input) ?? []));
    const missing = [...roots].flatMap((root) =>
      readdirSync(join(WORKSPACE_ROOT, root))
        .filter((file) => /^notice([-._].*)?$/i.test(file))
        .filter((file) => !notices.includes(readFileSync(join(WORKSPACE_ROOT, root, file), 'utf8').trim()))
        .map((file) => `${root}/${file}`),
    );

    expect(missing).toEqual([]);
  });

  it('the bundle imports nothing: every import is a node: built-in (#1084)', () => {
    // Comments go, as spans and not as lines: bundled packages keep JSDoc that names modules in
    // `import('./x.js')` types, and esbuild puts `/* @__PURE__ */` ahead of calls on a line of code.
    const code = readFileSync(join(PLUGIN_DIR, 'dist', 'index.js'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('//'))
      .join('\n');

    // A plugin artifact has no node_modules, and the server's plugins root is outside the workspace.
    // esbuild hoists the static imports of an ES module to lines of their own at the top; a dynamic
    // import or a require is a call. A bare `from "..."` inside a string is not matched, which a
    // looser pattern did.
    const staticImports = [...code.matchAll(/^import\b[^"'\n]*?(?:\bfrom\s*)?["']([^"']+)["'];?$/gm)];
    const calls = [...code.matchAll(/\b(?:import|require)\(\s*["']([^"']+)["']\s*\)/g)];
    const specifiers = [...staticImports, ...calls].map((match) => match[1]);

    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((specifier) => !specifier?.startsWith('node:'))).toEqual([]);

    // In an ES module esbuild's `__require` stands in for `require`, and it throws "Dynamic require
    // is not supported" when the bundle loads, even for a node: built-in (#1084).
    // `function __require()` is the name esbuild gives its CommonJS wrapper, not a call.
    expect(code.match(/(?<!function\s)\b__require\s*\((?!\s*\))/g) ?? []).toEqual([]);
  });

  it('bge-plugin validate reports no error or warning on the plugin folder (#1084)', () => {
    const cli = join(WORKSPACE_ROOT, 'libs', 'plugin', 'toolkit', 'dist', 'bin', 'bge-plugin.js');
    const run = spawnSync(process.execPath, [cli, 'validate', PLUGIN_DIR, '--json'], { encoding: 'utf8' });
    const report = JSON.parse(run.stdout);

    expect({ ok: report.ok, errors: report.errors, warnings: report.warnings }).toEqual({
      ok: true,
      errors: [],
      warnings: [],
    });
  });
});
