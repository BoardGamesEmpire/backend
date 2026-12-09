/**
 * A plugin product's `dispose` hook bound to the product, or `null` when it
 * has none (#1686). An object product carries it as a method; a data-gateway
 * plugin's product is a driver-factory function and carries it as a property
 * of that function. A `dispose` that is not a function is no hook.
 *
 * The separate process's child (#197) imports this module as well, so it
 * imports nothing.
 */
export function pluginDisposeOf(product: unknown): (() => void | Promise<void>) | null {
  if ((typeof product !== 'object' || product === null) && typeof product !== 'function') {
    return null;
  }

  const hook: unknown = Reflect.get(product, 'dispose');

  return typeof hook === 'function' ? () => hook.call(product) : null;
}
