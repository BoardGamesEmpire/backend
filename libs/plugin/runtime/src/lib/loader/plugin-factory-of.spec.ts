import type { PluginContext } from '@boardgamesempire/plugin-contract';
import { PluginModuleShapeError } from './loader.errors';
import { pluginFactoryOf } from './plugin-factory-of';

describe('pluginFactoryOf (#197)', () => {
  const context = { slug: 'igdb' } as unknown as PluginContext;

  it('takes the default export', async () => {
    const factory = (ctx: PluginContext): unknown => ({ got: ctx });

    const found = pluginFactoryOf('igdb', { default: factory });

    expect(found).toBe(factory);
    expect(await found(context)).toEqual({ got: context });
  });

  it('pluginFactoryOf unwraps default.default and refuses a non-function (#197)', () => {
    const factory = (): unknown => ({});

    // A CommonJS module imported as ESM wraps its own `default` export once more.
    expect(pluginFactoryOf('igdb', { default: { default: factory } })).toBe(factory);
    expect(() => pluginFactoryOf('igdb', { default: 'nope' })).toThrow(PluginModuleShapeError);
    expect(() => pluginFactoryOf('igdb', { default: { default: 42 } })).toThrow(PluginModuleShapeError);
    expect(() => pluginFactoryOf('igdb', { default: { other: factory } })).toThrow(PluginModuleShapeError);
    expect(() => pluginFactoryOf('igdb', {})).toThrow(PluginModuleShapeError);
  });

  it('does not unwrap a default object whose own default is not a function (#197)', () => {
    expect(() => pluginFactoryOf('igdb', { default: { default: 42 } })).toThrow(/got object$/);
  });

  it('names the plugin and what the default export was', () => {
    expect(() => pluginFactoryOf('igdb', { default: 7 })).toThrow(
      "Plugin 'igdb' module shape invalid: default export must be a factory function, got number",
    );
    expect(() => pluginFactoryOf('igdb', {})).toThrow(/got undefined/);
  });

  it('refuses a null default export without a TypeError (#197)', () => {
    expect(() => pluginFactoryOf('igdb', { default: null })).toThrow(PluginModuleShapeError);
  });

  it('does not treat a module namespace with a getter-backed default as a failure of its own', () => {
    const factory = (): unknown => ({});
    const namespace = Object.defineProperty({}, 'default', { get: () => factory, enumerable: true });

    expect(pluginFactoryOf('igdb', namespace as Record<string, unknown>)).toBe(factory);
  });
});
