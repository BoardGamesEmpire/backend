import type { PluginFactory } from '@boardgamesempire/plugin-contract';

/**
 * The imported module does not satisfy the factory contract (default-exported
 * function). Defined here, not in `loader.errors.ts`, so this module imports
 * nothing the plugin's separate process (#197) can't bundle; `loader.errors.ts`
 * re-exports it.
 */
export class PluginModuleShapeError extends Error {
  override readonly name = 'PluginModuleShapeError';

  constructor(
    public readonly slug: string,
    reason: string,
  ) {
    super(`Plugin '${slug}' module shape invalid: ${reason}`);
  }
}

/**
 * The plugin's factory: the module's default export. A CommonJS module
 * imported as ESM wraps its own `default` once more, so a `default` that is
 * an object whose own `default` is a function is unwrapped. The in-process
 * loader and the separate process's child both ask here, so a plugin loads
 * the same way in either execution mode (#197).
 *
 * The child bundle imports this module, so it imports nothing but a type.
 */
export function pluginFactoryOf(slug: string, namespace: Record<string, unknown>): PluginFactory {
  let candidate = namespace['default'];

  if (
    typeof candidate === 'object' &&
    candidate !== null &&
    'default' in candidate &&
    typeof candidate.default === 'function'
  ) {
    candidate = candidate.default;
  }

  if (typeof candidate !== 'function') {
    throw new PluginModuleShapeError(slug, `default export must be a factory function, got ${typeof candidate}`);
  }

  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- typeof narrows a plugin's default export only to Function, and no runtime check can confirm a function's parameter and return types (#1321)
  return candidate as PluginFactory;
}
