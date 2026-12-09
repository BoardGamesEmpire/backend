import { deepFreeze } from './deep-freeze';

describe('deepFreeze (#197)', () => {
  it('freezes every level of objects and arrays', () => {
    const snapshot = deepFreeze({ region: 'eu', nested: { list: [1, { deep: true }] } });

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.nested)).toBe(true);
    expect(Object.isFrozen(snapshot.nested.list)).toBe(true);
    expect(Object.isFrozen(snapshot.nested.list[1])).toBe(true);
  });

  it('returns the value it was given', () => {
    const snapshot = { a: 1 };

    expect(deepFreeze(snapshot)).toBe(snapshot);
  });

  it('survives a cycle, which a structured clone can carry', () => {
    const looped: { self?: unknown } = {};
    looped.self = looped;

    expect(() => deepFreeze(looped)).not.toThrow();
    expect(Object.isFrozen(looped)).toBe(true);
  });

  it('leaves primitives and null as they are', () => {
    expect(deepFreeze('text')).toBe('text');
    expect(deepFreeze(7)).toBe(7);
    expect(deepFreeze(null)).toBeNull();
  });

  it('skips a typed array, which cannot be frozen, and freezes the rest', () => {
    const snapshot = deepFreeze({ bytes: new Uint8Array([1, 2]), label: { text: 'x' } });

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.label)).toBe(true);
  });
});
