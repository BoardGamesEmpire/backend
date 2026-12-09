import { startChild } from './child-bootstrap';

/**
 * The entry of a plugin's separate process (#197), bundled into one file
 * with no dependency but Node's built-ins by `build-plugin-child.mjs`. The
 * server forks it under Node's permission model, reading only the plugin's
 * artifact directory, and sends it `load`.
 *
 * Everything else is in `startChild`, which specs drive with a fake
 * `process`. The plugin is imported with Node's own `import()`: esbuild
 * leaves an import of an expression as it is, so the bundle reads the
 * plugin from disk at run time.
 */
startChild(process, async (url) => {
  // A module namespace object is always an object keyed by export name, so
  // `import()`'s untyped result fits this annotation without a check.
  const namespace: Record<string, unknown> = await import(url);

  return namespace;
});
