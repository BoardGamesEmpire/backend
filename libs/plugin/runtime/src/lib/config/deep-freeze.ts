/**
 * Freezes a value and everything it holds, and returns it. `Object.freeze` is
 * shallow, so a shallow-frozen snapshot would still let a plugin change its
 * nested settings in place, and every later read would see the change. Each
 * snapshot a plugin reads is frozen at every level: the server's settings
 * and a unit's settings in-process (#581), and the settings and secrets the
 * server pushes to a plugin's separate process, which arrive as fresh
 * structured clones (#197).
 *
 * A structured clone can carry a cycle, so each object is visited once. A
 * getter is never run, and a typed array is skipped, because one with
 * elements can't be frozen; settings are JSON, which holds neither.
 *
 * The plugin child bundle imports this module, so it imports nothing (#197).
 */
export function deepFreeze<T>(value: T): T {
  freezeWithin(value, new WeakSet());

  return value;
}

function freezeWithin(value: unknown, seen: WeakSet<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value) || ArrayBuffer.isView(value)) {
    return;
  }

  seen.add(value);

  for (const key of Reflect.ownKeys(value)) {
    // The value as stored: a getter is never run.
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && 'value' in descriptor) {
      freezeWithin(descriptor.value, seen);
    }
  }

  Object.freeze(value);
}
