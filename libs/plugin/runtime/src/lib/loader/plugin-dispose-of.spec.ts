import { pluginDisposeOf } from './plugin-dispose-of';

describe('pluginDisposeOf', () => {
  it('finds dispose on an object and on a function, and ignores a non-function dispose (#1686)', async () => {
    const calls: string[] = [];
    const object = {
      tag: 'object',
      dispose(this: { tag: string }): void {
        calls.push(this.tag);
      },
    };
    const driverFactory = Object.assign(() => ({}), {
      tag: 'function',
      dispose(this: { tag: string }): void {
        calls.push(this.tag);
      },
    });

    await pluginDisposeOf(object)?.();
    await pluginDisposeOf(driverFactory)?.();

    // Bound: the hook sees its own product as `this`, however it is called.
    expect(calls).toEqual(['object', 'function']);
    expect(pluginDisposeOf({ dispose: 'not a function' })).toBeNull();
    expect(pluginDisposeOf({})).toBeNull();
  });

  it('finds nothing on a product that is not an object or a function', () => {
    expect(pluginDisposeOf(null)).toBeNull();
    expect(pluginDisposeOf(undefined)).toBeNull();
    expect(pluginDisposeOf('dispose')).toBeNull();
    expect(pluginDisposeOf(5)).toBeNull();
  });
});
