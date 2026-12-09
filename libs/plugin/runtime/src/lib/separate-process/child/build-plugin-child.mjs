// Bundles a plugin's separate process (#197) into one CommonJS file:
//
//   node build-plugin-child.mjs <outfile>.cjs
//
// The file is named `.cjs`, so a `"type": "module"` package.json above it
// can't change how Node loads it; any other name is refused.
//
// The specs and the coordinator build both run it, so the bundle the tests
// fork is the one the server ships. The child runs under Node's permission
// model, reading only the plugin's artifact directory, so it can't load a
// dependency from anywhere: it must be one file needing nothing but Node's
// built-ins. The build fails unless it is:
//
//  - every import the bundle keeps is a `node:` built-in;
//  - every file bundled is one the child may carry: under `separate-process/`,
//    or `config/deep-freeze.ts`, `context/fetched-response.ts`,
//    `loader/plugin-factory-of.ts`, `loader/plugin-dispose-of.ts` and
//    `loader/within-bound.ts`, each reached by a relative import, so no path
//    alias or workspace package slips in;
//  - the output is one file, with no `require` of a relative or absolute path.
//
// The plugin itself is imported with an `import()` of an expression, which
// esbuild leaves as it is and doesn't list.
import * as esbuild from 'esbuild';
import { readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** `libs/plugin/runtime/src/lib`: the bundle's working directory, which the metafile's paths are relative to. */
const LIB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const ENTRY = 'separate-process/child/main.ts';

const ALLOWED_FILES = new Set([
  'config/deep-freeze.ts',
  'context/fetched-response.ts',
  'loader/plugin-factory-of.ts',
  'loader/plugin-dispose-of.ts',
  'loader/within-bound.ts',
]);

const RELATIVE_REQUIRE = /\brequire\(\s*["'`](?:\.{1,2})?\//;

const isAllowedFile = (file) => file.startsWith('separate-process/') || ALLOWED_FILES.has(file);

const isBuiltin = (imported) => imported.external === true && imported.path.startsWith('node:');

if (process.argv.length !== 3 || !process.argv[2].endsWith('.cjs')) {
  console.error('Usage: node build-plugin-child.mjs <outfile>.cjs');
  process.exit(2);
}

const outfile = path.resolve(process.argv[2]);

const result = await esbuild.build({
  absWorkingDir: LIB_DIR,
  entryPoints: [ENTRY],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node25',
  metafile: true,
  // A package import stays an import, which the check below refuses by name.
  packages: 'external',
  // No tsconfig: its path aliases would bundle a workspace lib's source.
  tsconfigRaw: {},
  logLevel: 'warning',
});

const problems = [];

for (const [file, input] of Object.entries(result.metafile.inputs)) {
  if (!isAllowedFile(file)) {
    problems.push(`bundles ${file}, which the child may not carry`);
  }

  for (const imported of input.imports) {
    if (!isBuiltin(imported) && !(imported.original ?? imported.path).startsWith('.')) {
      problems.push(
        `${file} imports '${imported.original ?? imported.path}', which is neither a node: built-in nor relative`,
      );
    }
  }
}

const outputs = Object.entries(result.metafile.outputs);
if (outputs.length !== 1) {
  problems.push(`writes ${outputs.length} files, not one`);
}

const builtins = new Set();
for (const [, output] of outputs) {
  for (const imported of output.imports) {
    if (isBuiltin(imported)) {
      builtins.add(imported.path);
    } else {
      problems.push(`keeps an import of '${imported.path}', which is not a node: built-in`);
    }
  }
}

const code = readFileSync(outfile, 'utf8');
if (RELATIVE_REQUIRE.test(code)) {
  problems.push('requires a file by path');
}

if (problems.length > 0) {
  rmSync(outfile, { force: true });
  console.error(
    `The plugin child bundle is not self-contained:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`,
  );
  process.exit(1);
}

console.log(
  `Built ${outfile} (${statSync(outfile).size} bytes) from ${Object.keys(result.metafile.inputs).length} files; ` +
    `it imports ${[...builtins].sort().join(', ')}`,
);
